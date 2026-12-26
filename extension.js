const vscode = require('vscode')
const { window, commands, TreeItem, ThemeIcon } = vscode

function validate(target) {
  const match = /^(?:[\w.][\w.-]*@)?([\w][\w.-]*|[a-fA-F0-9:]*:[a-fA-F0-9:.]+)$/.exec(target)
  if (!match || match[1].includes(':') && require('net').isIP(match[1]) !== 6)
    return 'Enter a host, SSH alias or user@host. Enter the port separately.'
}

function validatePort(port) {
  if (port && (!/^\d{1,5}$/.test(port) || +port < 1 || +port > 65535))
    return 'Enter a port from 1 to 65535 or leave blank.'
}

async function prompt(initial = {}, title = 'SSH destination') {
  const target = await window.showInputBox({
    title, placeHolder: 'user@example.com or SSH config alias',
    value: initial.target, validateInput: validate
  })
  if (!target) return
  const port = await window.showInputBox({
    title: 'SSH port', placeHolder: 'Leave blank to use SSH defaults',
    value: initial.port, validateInput: validatePort
  })
  if (port !== undefined) return { target, port }
}

function label({target, port, jump}) {
  return target + (port ? ' (port ' + port + ')' : '') + (jump ? ' via ' + label(jump) : '')
}

function hostKey({target, port, jump}) {
  return JSON.stringify([target, port ? Number(port) : null, jump && hostKey(jump)])
}

function addressOf(target) {
  return target.replace(/[^@]+$/, host => host.includes(':') ? '[' + host + ']' : host)
}

function jumpArgs({target, port, jump}) {
  if (jump === undefined) return []
  if (!jump || typeof jump.target !== 'string' || validate(jump.target) ||
      jump.target.toLowerCase() === 'none' || jump.jump !== undefined ||
      typeof jump.port !== 'string' || validatePort(jump.port))
    throw Error('Invalid jump host. Choose a single SSH server or alias.')
  if (hostKey({target, port}) === hostKey(jump))
    throw Error('The jump host and destination must be different.')
  return ['-J', addressOf(jump.target) + (jump.port ? ':' + jump.port : '')]
}

function validatePath(path) {
  if (!path || !/^[a-zA-Z0-9_./][a-zA-Z0-9_./ @+-]*$/.test(path) ||
      path.endsWith('/') || ['.', '..'].includes(path.split('/').pop()))
    return 'Enter a single file path like /tmp/report.txt or reports/my file.txt'
}

function validateFolder(remote, upload) {
  if (typeof remote !== 'string' || !/^[\w./][\w./ @+-]*$/.test(remote) ||
      remote.split('/').includes('..') || (!upload && ['', '.'].includes(require('path').posix.basename(remote))))
    return upload ? 'Enter an existing remote parent folder, such as /srv or .' :
      'Enter a named remote folder, such as /srv/reports'
}

function scpArgs({target, port, jump}, local, remote, upload, folder = false) {
  if (validate(target) || validatePort(port) ||
      (folder ? validateFolder(remote, upload) : validatePath(remote)))
    throw Error('Invalid SCP destination or path')
  const address = addressOf(target)
  // A trailing /. requires an existing destination directory, even on the first copy.
  if (folder) {
    remote = remote.replace(/\/+$/, '')
    if (upload) remote += '/.'
    else local += require('path').sep + '.'
  }
  const endpoint = address + ':' + remote
  return [...jumpArgs({target, port, jump}), ...(port ? ['-P', port] : []), ...(folder ? ['-r'] : []),
    '--', ...(upload ? [local, endpoint] : [endpoint, local])]
}

async function chooseTransfer(host, upload, folder) {
  const path = require('path')
  const title = (upload ? 'Upload' : 'Download') + (folder ? ' folder' : ' file') + ' · ' + label(host)
  const browse = async () => (await window.showOpenDialog({
    title, canSelectMany:false, canSelectFolders:folder, canSelectFiles:!folder
  }))?.[0]
  let local
  if (upload) {
    local = await browse()
    if (!local) return
    if (folder && !path.basename(local.fsPath)) {
      window.showErrorMessage('Choose a named folder instead of the filesystem root.')
      return
    }
  }
  const remote = await window.showInputBox({
    title,
    prompt: folder ? (upload ? 'Existing remote parent folder' : 'Remote folder to download') :
      (upload ? 'Remote destination including filename' : 'Remote file to download'),
    value: upload ? (folder ? '.' : path.basename(local.fsPath)) : undefined,
    placeHolder: folder ? '/srv/reports' : '/tmp/report.txt',
    validateInput: folder ? value => validateFolder(value, upload) : validatePath
  })
  if (!remote) return
  if (!upload) {
    if (folder) local = await browse()
    else {
      const defaultUri = vscode.Uri.file(path.join(require('os').homedir(), path.posix.basename(remote)))
      local = await window.showSaveDialog({title, defaultUri})
    }
  }
  if (!local) return
  if (local.scheme !== 'file') {
    window.showErrorMessage('Choose a local filesystem path.')
    return
  }
  return {local:local.fsPath, remote, upload, folder}
}

// Only SSH terminals create masters. Transfers may join an existing connection.
function connectionOptions(context) {
  const fs = require('node:fs')
  const routes = new Map()
  let dir
  return (host, master = false) => {
    if (process.platform === 'win32' || vscode.env?.remoteName ||
        vscode.workspace.getConfiguration('sshSessions').get('reuseConnections', false) !== true) return []
    if (!dir) {
      try {
        dir = fs.mkdtempSync('/tmp/vsc-ssh-')
      } catch {
        return []
      }
      context.subscriptions.push({dispose() {
        // Never remove a live socket. OpenSSH owns its lifetime.
        try { fs.rmdirSync(dir) } catch {}
      }})
    }
    const key = hostKey(host)
    if (!routes.has(key)) routes.set(key, routes.size)
    return ['-o', 'ControlPath=' + dir + '/' + routes.get(key) + '-%C',
      '-o', 'ControlMaster=' + (master ? 'auto' : 'no'), '-o', 'ControlPersist=no']
  }
}

function rsyncArgs(host, plan, options = []) {
  const {local, remote, upload} = plan
  if (!plan.folder || validate(host.target) || validatePort(host.port) || validateFolder(remote, upload))
    throw Error('Invalid folder sync destination')
  const ssh = ['ssh', ...options, ...jumpArgs(host), ...(host.port ? ['-p', host.port] : [])]
  // Keep the source basename. Both directions use an existing parent as the destination.
  const endpoint = addressOf(host.target) + ':' + remote.replace(/\/+$/, '')
  return ['-rt', '--protect-args', '--progress', '--stats', '-e', ssh.join(' '), '--',
    ...(upload ? [local, endpoint + '/.'] : [endpoint, local + '/.'])]
}

async function transfer(host, history, options, upload, folder = false) {
  if (vscode.env.remoteName)
    return window.showErrorMessage('Open a local VS Code window to transfer files.')
  const key = hostKey(host)
  const repeat = upload === undefined
  const plan = repeat ? history.get(key) : await chooseTransfer(host, upload, folder)
  if (!plan) {
    if (repeat) window.showInformationMessage('No previous transfer for this host in this window.')
    return
  }
  const path = require('path')
  const action = plan.upload ? 'Upload' : 'Download'
  const incremental = plan.folder && vscode.workspace.getConfiguration('sshSessions').get('folderSync') === 'rsync'
  const tool = incremental ? 'rsync' : 'scp'
  const shellArgs = incremental ? rsyncArgs(host, plan, options(host)) :
    [...options(host), ...scpArgs(host, plan.local, plan.remote, plan.upload, plan.folder)]
  let {local, remote} = plan
  if (plan.folder) {
    if (plan.upload) remote = path.posix.join(remote, path.basename(local))
    else local = path.join(local, path.posix.basename(remote))
  }
  const detail = [
    'Local: ' + local, 'Remote: ' + remote,
    incremental ? 'Syncs changed files by size and modification time, including hidden files. Symlinks are skipped. Matching files may be overwritten. Extra files are kept.' :
    plan.folder ? 'Copies the entire folder each time, including hidden files. SCP can follow symbolic links. Matching files may be overwritten. Extra files are kept.' :
      'An existing destination file may be overwritten.'
  ].join('\n')
  const title = tool + ' · ' + action + (plan.folder ? ' folder' : ' file') + ' · ' + label(host)
  if (await window.showWarningMessage(title + '?', {modal:true, detail}, action) !== action) return
  const terminal = window.createTerminal({
    name: title, shellPath: tool, shellArgs, isTransient: true,
    waitOnExit: code => code === 0 ? action + ' complete. Press any key to close.' :
      action + ' did not complete. Check the output above. Press any key to close.'
  })
  history.set(key, plan)
  terminal.show()
}

function parseHosts(bytes) {
  let data
  try {
    data = JSON.parse(Buffer.from(bytes).toString('utf8').replace(/^\uFEFF/, ''))
  } catch {
    throw Error('Invalid JSON. Choose a UTF-8 SSH Sessions export.')
  }
  if (data?.version !== 1 || !Array.isArray(data.hosts))
    throw Error('Expected version 1 and a hosts array.')
  function endpoint(entry, index, allowJump) {
    const invalid = reason => Error('Host ' + (index + 1) + ' — ' + reason)
    if (!entry || typeof entry.target !== 'string' ||
        Object.keys(entry).some(key => key !== 'target' && key !== 'port' && !(allowJump && key === 'jump')))
      throw invalid('Invalid host fields. Check the target, port and jump host.')
    const {target, port = ''} = entry
    if (typeof port !== 'string' && !Number.isInteger(port))
      throw invalid('Invalid port type.')
    const error = validate(target) || validatePort(String(port))
    if (error) throw invalid(error)
    const host = {target, port: String(port)}
    if (entry.jump !== undefined) {
      host.jump = endpoint(entry.jump, index, false)
      try { jumpArgs(host) } catch (error) { throw invalid(error.message) }
    }
    return host
  }
  return data.hosts.map((entry, index) => endpoint(entry, index, true))
}

function activate(context) {
  const changed = new vscode.EventEmitter()
  const sessions = new Map()
  let nextSession = 1
  const hosts = () => context.globalState.get('hosts', [])
  const options = connectionOptions(context)
  let refreshQueued = false
  function refresh() {
    if (refreshQueued) return
    refreshQueued = true
    queueMicrotask(() => {
      refreshQueued = false
      changed.fire(undefined)
    })
  }
  const register = (id, action) => context.subscriptions.push(
    commands.registerCommand('sshSessions.' + id, action)
  )

  const pending = new Map()
  const settings = () => vscode.workspace.getConfiguration('sshSessions')

  function pendingRow({host, id}) {
    const item = new TreeItem(label(host))
    item.contextValue = 'reconnecting'
    item.description = 'Reconnecting #' + id + '…'
    item.iconPath = new ThemeIcon('sync~spin')
    item.id = 'retry-' + id
    item.sessionId = id
    return item
  }

  function cancelRetry(id) {
    const retry = pending.get(id)
    if (!retry) return
    clearTimeout(retry.timer)
    pending.delete(id)
    refresh()
  }

  function terminalClosed(terminal) {
    const session = sessions.get(terminal)
    if (!session) return
    sessions.delete(terminal)
    const exit = terminal.exitStatus
    // OpenSSH also reports authentication failures as 255. Avoid retrying short sessions.
    if (!session.closing && !session.retried && exit?.code === 255 &&
        exit.reason === vscode.TerminalExitReason.Process &&
        Date.now() - session.started >= 60000 && settings().get('autoReconnect', true)) {
      const timer = setTimeout(() => {
        pending.delete(session.id)
        refresh()
        if (!settings().get('autoReconnect', true)) return
        try {
          connect(session.host, {editor: session.editor, retryId: session.id, background: true})
        } catch (error) {
          window.showErrorMessage('SSH reconnect failed. ' + error.message)
        }
      }, 10000)
      pending.set(session.id, {...session, timer})
    }
    refresh()
  }

  register('cancelRetry', item => cancelRetry(item.sessionId))
  context.subscriptions.push({dispose() {
    for (const retry of pending.values()) clearTimeout(retry.timer)
    pending.clear()
  }})

  function row(host, terminal, id) {
    const item = new TreeItem(label(host))
    item.contextValue = terminal ? 'session' : host.jump ? 'routedHost' : 'host'
    item.description = terminal ? 'Terminal #' + id : 'Saved'
    item.iconPath = new ThemeIcon(terminal ? 'terminal' : 'server')
    item.host = host
    item.terminal = terminal
    if (terminal) item.command = {
      command: 'sshSessions.focus', title: 'Show Terminal', arguments: [{terminal}]
    }
    return item
  }

  context.subscriptions.push(changed,
    window.registerTreeDataProvider('sshSessions', {
      onDidChangeTreeData: changed.event,
      getTreeItem: item => item,
      getChildren: () => [
        ...Array.from(sessions, ([terminal, {host, id}]) => row(host, terminal, id)),
        ...Array.from(pending.values(), pendingRow),
        ...hosts().map(host => row(host))
      ]
    }),
    window.onDidCloseTerminal(terminalClosed)
  )

  async function save(previous) {
    const host = await prompt(previous)
    if (!host) return
    if (previous?.jump) host.jump = previous.jump
    return storeHost(host, previous)
  }

  async function storeHost(host, previous) {
    try { jumpArgs(host) } catch (error) { return window.showErrorMessage(error.message) }
    const list = hosts().slice()
    const index = previous ? list.findIndex(h => label(h) === label(previous)) : -1
    if (previous && index < 0)
      return window.showInformationMessage('This host changed or was removed. Reopen it to edit the current entry.')
    if (list.some((h, i) => i !== index && hostKey(h) === hostKey(host)))
      return window.showInformationMessage('This SSH host is already saved.')
    list[index < 0 ? list.length : index] = host
    await context.globalState.update('hosts', list)
    refresh()
  }

  function connect(host, {editor = false, background = false, retryId} = {}) {
    const {target, port} = host
    if (validate(target) || validatePort(port)) throw Error('Invalid SSH destination')
    const id = retryId ?? nextSession++
    const interval = settings().get('keepAliveInterval', 30)
    const keepalive = Number.isInteger(interval) && interval > 0 && interval <= 3600
      ? ['-o', 'ServerAliveInterval=' + interval, '-o', 'ServerAliveCountMax=3'] : []
    const terminal = window.createTerminal({
      name: 'SSH #' + id + ' · ' + label(host), shellPath: 'ssh',
      location: editor ? {viewColumn: vscode.ViewColumn.Active, preserveFocus: true} : undefined,
      shellArgs: [...keepalive, ...options(host, true), ...jumpArgs(host), ...(port ? ['-p', port] : []), target],
      isTransient: true
    })
    // A manual replacement satisfies one pending retry for this exact route.
    // Wait until terminal creation succeeds so a failed launch keeps the retry.
    if (retryId === undefined && pending.size) {
      const route = hostKey(host)
      for (const retry of pending.values()) {
        if (hostKey(retry.host) === route) {
          cancelRetry(retry.id)
          break
        }
      }
    }
    sessions.set(terminal, {host, id, editor, retried: retryId !== undefined, started: Date.now()})
    refresh()
    if (!background) terminal.show()
    return terminal
  }

  register('connectMany', async () => {
    const choices = hosts().map(host => ({label: label(host), host}))
    if (!choices.length) {
      const answer = await window.showInformationMessage('Save a host before connecting to multiple servers.', 'Add Host')
      if (answer === 'Add Host') return save()
      return
    }
    const selected = await window.showQuickPick(choices, {
      title: 'Connect to Multiple Servers', canPickMany: true,
      placeHolder: 'Select servers and press Enter to open separate editor tabs'
    })
    if (!selected?.length) return
    const errors = []
    let first
    for (const {host} of selected) {
      try {
        const terminal = connect(host, {editor: true, background: true})
        if (!first) first = terminal
      } catch (error) {
        errors.push(label(host) + ' — ' + error.message)
      }
    }
    first?.show()
    if (errors.length) window.showErrorMessage(errors.join('\n'))
  })

  const filters = {JSON: ['json']}
  register('export', async () => {
    try {
      const defaultUri = vscode.Uri.file(require('path').join(require('os').homedir(), 'ssh-sessions.json'))
      const file = await window.showSaveDialog({title: 'Export Hosts to JSON', defaultUri, filters})
      if (!file) return
      const saved = hosts().map(({target, port, jump}) => ({target, port,
        jump: jump && {target: jump.target, port: jump.port}}))
      const json = JSON.stringify({version: 1, hosts: saved}, null, 2)
      await vscode.workspace.fs.writeFile(file, Buffer.from(json + '\n'))
      window.showInformationMessage('Exported ' + saved.length + ' saved SSH hosts.')
    } catch (error) {
      window.showErrorMessage('SSH export failed. ' + error.message)
    }
  })

  register('import', async () => {
    try {
      const files = await window.showOpenDialog({
        title: 'Import Hosts from JSON', filters, canSelectMany: false, canSelectFolders: false
      })
      if (!files?.length) return
      const incoming = parseHosts(await vscode.workspace.fs.readFile(files[0]))
      const saved = hosts()
      const seen = new Set(saved.map(hostKey))
      const additions = []
      for (const host of incoming) {
        if (seen.has(hostKey(host))) continue
        seen.add(hostKey(host))
        additions.push(host)
      }
      if (additions.length) {
        await context.globalState.update('hosts', [...saved, ...additions])
        refresh()
      }
      window.showInformationMessage('Imported ' + additions.length + ' SSH hosts. Skipped ' +
        (incoming.length - additions.length) + ' duplicates.')
    } catch (error) {
      window.showErrorMessage('SSH import failed. ' + error.message)
    }
  })

  register('find', async () => {
    const items = [
      ...Array.from(sessions, ([terminal, {host, id}]) => ({
        label: label(host), description: 'Switch to terminal #' + id, terminal
      })),
      ...hosts().map(host => ({label: label(host), description: 'New session', host})),
      {label: '$(plug) Quick Connect', alwaysShow: true}
    ]
    const choice = await window.showQuickPick(items, {
      title: 'SSH Sessions', placeHolder: 'Search by user, host, port or terminal number',
      matchOnDescription: true
    })
    if (!choice) return
    if (choice.terminal) {
      if (sessions.has(choice.terminal)) return choice.terminal.show()
      return window.showInformationMessage('That SSH terminal has closed.')
    }
    if (choice.host) return connect(choice.host)
    return commands.executeCommand('sshSessions.quick')
  })
  register('saveHost', ({terminal}) => {
    const session = sessions.get(terminal)
    if (session) return storeHost(session.host)
  })
  const transfers = new Map()
  register('upload', ({host}) => transfer(host, transfers, options, true))
  register('download', ({host}) => transfer(host, transfers, options, false))
  register('uploadFolder', ({host}) => transfer(host, transfers, options, true, true))
  register('downloadFolder', ({host}) => transfer(host, transfers, options, false, true))
  register('repeatTransfer', ({host}) => transfer(host, transfers, options))
  async function chooseJump(previous) {
    const options = hosts().filter(h => !h.jump && (!previous || label(h) !== label(previous)))
      .map(host => ({label: label(host), host}))
    options.push({label: '$(add) Enter jump host…'})
    if (previous?.jump) options.push({label: 'Remove jump host', remove: true})
    const choice = await window.showQuickPick(options, {
      title: 'Choose a jump host', placeHolder: 'Select a saved host or enter a new server'
    })
    if (!choice) return
    if (choice.remove) return null
    return choice.host || prompt({}, 'Jump host')
  }

  async function configureJump(previous, gateway) {
    const jump = gateway || await chooseJump(previous)
    if (jump === undefined) return
    const destination = previous || await prompt({}, 'Destination via ' + label(jump))
    if (!destination) return
    const {target, port} = destination
    return storeHost(jump ? {target, port, jump} : {target, port}, previous)
  }

  register('addVia', () => configureJump())
  register('addThrough', ({host}) => configureJump(undefined, host))
  register('changeJump', ({host}) => configureJump(host))
  register('add', () => save())
  register('edit', item => save(item.host))
  register('remove', async ({host}) => {
    const answer = await window.showWarningMessage(
      'Remove ' + label(host) + ' from saved hosts?', {modal:true}, 'Remove')
    if (answer !== 'Remove') return
    await context.globalState.update('hosts', hosts().filter(h => label(h) !== label(host)))
    refresh()
  })
  register('quick', async () => {
    const host = await prompt()
    if (host) connect(host)
  })
  register('connect', item => { connect(item.host) })
  register('focus', item => item.terminal.show())
  register('close', async ({terminal}) => {
    const session = sessions.get(terminal)
    if (!session) return
    const answer = await window.showWarningMessage('Close ' + terminal.name + '? Running jobs may stop.',
      {modal:true}, 'Close Session')
    if (answer !== 'Close Session') return
    // The old process may have exited or already reconnected during the dialog.
    cancelRetry(session.id)
    for (const [current, active] of sessions) {
      if (active.id !== session.id) continue
      active.closing = true
      current.dispose()
      break
    }
  })
}

module.exports = { activate, connectionOptions, rsyncArgs, scpArgs, validatePath, validate, validatePort }
