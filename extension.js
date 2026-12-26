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

async function prompt(initial = {}) {
  const target = await window.showInputBox({
    title: 'SSH destination', placeHolder: 'user@example.com or SSH config alias',
    value: initial.target, validateInput: validate
  })
  if (!target) return
  const port = await window.showInputBox({
    title: 'SSH port', placeHolder: 'Leave blank to use SSH defaults',
    value: initial.port, validateInput: validatePort
  })
  if (port !== undefined) return { target, port }
}

function label({target, port}) {
  return port ? target + ' (port ' + port + ')' : target
}

function hostKey({target, port}) {
  return target + ':' + (port ? Number(port) : '')
}

function validatePath(path) {
  if (!path || !/^[a-zA-Z0-9_./][a-zA-Z0-9_./ @+-]*$/.test(path) ||
      path.endsWith('/') || ['.', '..'].includes(path.split('/').pop()))
    return 'Enter a single file path like /tmp/report.txt or reports/my file.txt'
}

function scpArgs({target, port}, local, remote, upload) {
  if (validate(target) || validatePort(port) || validatePath(remote))
    throw Error('Invalid SCP destination or path')
  // SCP needs brackets around IPv6 addresses to distinguish the path separator.
  const address = target.replace(/[^@]+$/, host => host.includes(':') ? '[' + host + ']' : host)
  const endpoint = address + ':' + remote
  return [...(port ? ['-P', port] : []), '--', ...(upload ? [local, endpoint] : [endpoint, local])]
}

async function transfer(host, upload) {
  if (vscode.env.remoteName)
    return window.showErrorMessage('Open a local VS Code window to transfer files with SCP.')
  const action = upload ? 'Upload' : 'Download'
  const title = action + ' via SCP · ' + label(host)
  let local
  if (upload) {
    const files = await window.showOpenDialog({title, canSelectMany:false, canSelectFolders:false})
    if (!files?.length) return
    local = files[0]
  }
  const remote = await window.showInputBox({
    title, prompt: upload ? 'Remote destination including filename' : 'Remote file to download',
    value: upload ? require('path').basename(local.fsPath) : undefined,
    placeHolder: '/tmp/report.txt', validateInput: validatePath
  })
  if (!remote) return
  if (!upload) {
    const path = require('path')
    const defaultUri = vscode.Uri.file(path.join(require('os').homedir(), remote.split('/').pop()))
    local = await window.showSaveDialog({title, defaultUri})
  }
  if (!local) return
  if (local.scheme !== 'file') return window.showErrorMessage('Choose a local filesystem path.')
  const shellArgs = scpArgs(host, local.fsPath, remote, upload)
  const message = upload ? 'Upload ' + local.fsPath + ' to ' + label(host) + '?' :
    'Download from ' + label(host) + ' to ' + local.fsPath + '?'
  const detail = 'Remote path: ' + remote + '\nAn existing destination file may be overwritten.'
  if (await window.showWarningMessage(message, {modal:true, detail}, action) !== action) return
  window.createTerminal({
    name: title, shellPath: 'scp', shellArgs, isTransient: true,
    waitOnExit: code => code === 0 ? action + ' complete. Press any key to close.' :
      action + ' did not complete. Check the output above. Press any key to close.'
  }).show()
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
  return data.hosts.map((entry, index) => {
    const invalid = reason => Error('Host ' + (index + 1) + ' — ' + reason)
    if (!entry || typeof entry.target !== 'string' ||
        Object.keys(entry).some(key => key !== 'target' && key !== 'port'))
      throw invalid('Expected a target and optional port only.')
    const {target, port = ''} = entry
    if (typeof port !== 'string' && !Number.isInteger(port))
      throw invalid('Invalid port type.')
    const error = validate(target) || validatePort(String(port))
    if (error) throw invalid(error)
    return {target, port: String(port)}
  })
}

function activate(context) {
  const changed = new vscode.EventEmitter()
  const sessions = new Map()
  let nextSession = 1
  const hosts = () => context.globalState.get('hosts', [])
  const refresh = () => changed.fire(undefined)
  const register = (id, action) => context.subscriptions.push(
    commands.registerCommand('sshSessions.' + id, action)
  )

  function row(host, terminal, id) {
    const item = new TreeItem(label(host))
    item.contextValue = terminal ? 'session' : 'host'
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
        ...hosts().map(host => row(host))
      ]
    }),
    window.onDidCloseTerminal(terminal => {
      if (sessions.delete(terminal)) refresh()
    })
  )

  async function save(previous) {
    const host = await prompt(previous)
    if (!host) return
    return storeHost(host, previous)
  }

  async function storeHost(host, previous) {
    const list = hosts().slice()
    const index = previous ? list.findIndex(h => label(h) === label(previous)) : -1
    if (list.some((h, i) => i !== index && hostKey(h) === hostKey(host)))
      return window.showInformationMessage('This SSH host is already saved.')
    list[index < 0 ? list.length : index] = host
    await context.globalState.update('hosts', list)
    refresh()
  }

  function connect(host) {
    const {target, port} = host
    if (validate(target) || validatePort(port)) throw Error('Invalid SSH destination')
    const id = nextSession++
    const terminal = window.createTerminal({
      name: 'SSH #' + id + ' · ' + label(host), shellPath: 'ssh',
      shellArgs: port ? ['-p', port, target] : [target],
      isTransient: true
    })
    sessions.set(terminal, {host, id})
    refresh()
    terminal.show()
  }

  const filters = {JSON: ['json']}
  register('export', async () => {
    try {
      const defaultUri = vscode.Uri.file(require('path').join(require('os').homedir(), 'ssh-sessions.json'))
      const file = await window.showSaveDialog({title: 'Export Hosts to JSON', defaultUri, filters})
      if (!file) return
      const saved = hosts().map(({target, port}) => ({target, port}))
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
  register('upload', ({host}) => transfer(host, true))
  register('download', ({host}) => transfer(host, false))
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
  register('connect', item => connect(item.host))
  register('focus', item => item.terminal.show())
  register('close', async ({terminal}) => {
    if (await window.showWarningMessage('Close ' + terminal.name + '? Running jobs may stop.',
      {modal:true}, 'Close Session') === 'Close Session') terminal.dispose()
  })
}

module.exports = { activate, scpArgs, validatePath, validate, validatePort }
