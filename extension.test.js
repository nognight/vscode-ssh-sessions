const test = require('node:test')
const assert = require('node:assert/strict')
const Module = require('node:module')
const actions = {}, inputs = [], state = new Map()
let tree, closed
const keepalive = ['-o','ServerAliveInterval=30','-o','ServerAliveCountMax=3']
const getConfiguration = () => ({get: (_, fallback) => fallback})
const api = {
  env: {},
  Uri: {file: fsPath => ({scheme:"file", fsPath})},
  workspace: {getConfiguration}, ViewColumn: {Active:-1}, TerminalExitReason: {Process:2, User:3},
  TreeItem: class { constructor(label) { this.label = label } },
  ThemeIcon: class {},
  EventEmitter: class { fire() {} },
  commands: { registerCommand(id, fn) { actions[id.split('.')[1]] = fn } },
  window: {
    registerTreeDataProvider(id, provider) { tree = provider },
    onDidCloseTerminal(fn) { closed = fn },
    showInputBox: () => inputs.shift(),
    showWarningMessage: (_, opts, choice) => choice,
    createTerminal: opts => ({...opts, show() { this.visible = true }, dispose() { closed(this) }})
  }
}
const original = Module.prototype.require
Module.prototype.require = function(id) {
  return id === 'vscode' ? api : original.call(this,id)
}
const ext = require('./extension')
Module.prototype.require = original

test('destination and port validation', () => {
  for (const name of ['dev','user@host.example','::1','alice@2001:db8::1'])
    assert.equal(ext.validate(name), undefined)
  for (const name of ['', '-V','host;echo','host name','a@-o','a:b'])
    assert.ok(ext.validate(name))
  for (const port of ['0','65536','22 -v']) assert.ok(ext.validatePort(port))
  for (const port of ['','22','65535']) assert.equal(ext.validatePort(port), undefined)
})

test('manage saved destinations and independent terminals', async () => {
  ext.activate({subscriptions:[],globalState:{
    get:(key,fallback)=>state.get(key) || fallback, update:(key,value)=>state.set(key,value)
  }})
  inputs.push('alias','','alice@host','2222','quick','')
  await actions.add()
  await actions.edit(tree.getChildren()[0])
  const saved = tree.getChildren()[0]
  actions.connect(saved)
  await actions.quick()
  const [first, second] = tree.getChildren()
  assert.deepEqual(first.terminal.shellArgs,[...keepalive,'-p','2222','alice@host'])
  assert.deepEqual(second.terminal.shellArgs,[...keepalive,'quick'])
  await actions.remove(saved)
  assert.equal(tree.getChildren().length,2)
  await actions.close(first)
  assert.equal(tree.getChildren()[0].terminal,second.terminal)
  closed(second.terminal)
  assert.equal(tree.getChildren().length,0)
})

test('SCP endpoints, custom ports and unsafe remote paths', () => {
  assert.deepEqual(ext.scpArgs({target:'u@::1',port:'2222'}, '/a b', 'a b', true),
    ['-P','2222','--','/a b','u@[::1]:a b'])
  for (const path of ['','-v','*','abc;echo','dir/','../..','$(date)'])
    assert.ok(ext.validatePath(path))
})

test('SCP actions respect cancellation and preserve spaces', async () => {
  ext.activate({subscriptions:[],globalState:{get:()=>[]}})
  api.env = {}
  api.Uri = {file: fsPath => ({scheme:'file',fsPath})}
  const local = api.Uri.file('/tmp/file name')
  api.window.showOpenDialog = () => [local]
  api.window.showSaveDialog = () => local
  const launched = []
  api.window.createTerminal = opts => ({show: () => launched.push(opts)})
  const item = {host:{target:'alias',port:''}}
  inputs.push(undefined,'remote file','remote file')
  await actions.upload(item)
  assert.equal(launched.length,0)
  await actions.upload(item)
  await actions.download(item)
  assert.equal(launched[0].shellPath,'scp')
  assert.deepEqual(launched[0].shellArgs,['--',local.fsPath,'alias:remote file'])
  assert.deepEqual(launched[1].shellArgs,['--','alias:remote file',local.fsPath])
})

const fs = require('node:fs')
const server = '/usr/lib/openssh/sftp-server'
test('OpenSSH local round trip', {skip:!fs.existsSync(server)}, t => {
  const dir = fs.mkdtempSync('/tmp/scp-test-')
  t.after(() => fs.rmSync(dir,{recursive:true,force:true}))
  fs.writeFileSync(dir+'/in file','test content')
  for (const upload of [true,false]) {
    const args = ext.scpArgs({target:'test',port:''},dir+(upload?'/in file':'/out file'),dir+'/remote file',upload)
    require('node:child_process').execFileSync('scp',['-D',server,...args])
  }
  assert.equal(fs.readFileSync(dir+'/out file','utf8'),'test content')
})

test('JSON commands round trip saved fields, merge duplicates and reject invalid files atomically', async () => {
  const file = {fsPath:'/tmp/ssh-sessions.json'}
  let bytes, error, message
  api.Uri = {file: () => file}
  api.window.showOpenDialog = () => [file]
  api.window.showSaveDialog = () => file
  api.window.showInformationMessage = text => { message = text }
  api.window.showErrorMessage = text => { error = text }
  api.workspace = {getConfiguration, fs: {
    writeFile: (uri, data) => { bytes = data },
    readFile: () => bytes
  }}
  const saved = [{target:'work',port:''},{target:'alice@::1',port:'2222'}]
  const db = new Map([['hosts',saved.map(h => ({...h, extra:'private'}))]])
  ext.activate({subscriptions:[],globalState:{
    get:key=>db.get(key), update:(key,value)=>db.set(key,value)
  }})
  await actions.export()
  assert.deepEqual(JSON.parse(bytes.toString()),{version:1,hosts:saved})
  db.set('hosts',[])
  await actions.import()
  assert.deepEqual(db.get('hosts'),saved)
  bytes = Buffer.from(JSON.stringify({version:1,hosts:[
    ...saved,{target:'work',port:22},{target:'work',port:'022'}
  ]}))
  await actions.import()
  assert.match(message,/Imported 1 .*Skipped 3/)
  const merged = [...saved,{target:'work',port:'22'}]
  assert.deepEqual(db.get('hosts'),merged)
  for (const bad of ['{','null','{"version":2,"hosts":[]}', ...[
    null,{target:'-o'},{target:'test',port:65536},{target:'test',port:false},
    {target:'test',password:'secret'}
  ].map(entry=>JSON.stringify({version:1,hosts:[{target:'new'},entry]}))]) {
    error = undefined
    bytes = Buffer.from(bad)
    await actions.import()
    assert.match(error,/import failed/)
    assert.deepEqual(db.get('hosts'),merged)
  }
  api.window.showOpenDialog = api.window.showSaveDialog = () => undefined
  error = undefined
  const previous = bytes
  await actions.import()
  await actions.export()
  assert.equal(bytes,previous)
  assert.equal(error,undefined)
})

test('find, save, duplicate and switch SSH sessions without reconnecting', async () => {
  let saved = []
  let info
  const createTerminal = api.window.createTerminal
  api.window.createTerminal = opts => ({...opts, shows: 0, show() { this.shows++ }})
  api.window.showInformationMessage = message => { info = message }
  api.commands.executeCommand = name => actions[name.split('.')[1]]()
  ext.activate({subscriptions:[], globalState:{
    get: () => saved, update: (_, value) => { saved = value }
  }})
  inputs.push('dev','22')
  api.window.showQuickPick = items => items.at(-1)
  await actions.find()
  const first = tree.getChildren()[0]
  assert.equal(saved.length, 0)
  await actions.saveHost(first)
  await actions.saveHost(first)
  inputs.push('dev','022')
  await actions.add()
  assert.deepEqual(saved, [{target:'dev',port:'22'}])
  api.window.showQuickPick = items => items.find(item => item.host)
  await actions.find()
  const second = tree.getChildren()[1]
  assert.notEqual(first.terminal.name, second.terminal.name)
  assert.notEqual(first.description, second.description)
  api.window.showQuickPick = items => items[1]
  await actions.find()
  assert.equal(second.terminal.shows, 2)
  assert.equal(first.terminal.shows, 1)
  api.window.showQuickPick = () => undefined
  await actions.find()
  assert.equal(tree.getChildren().length, 3)
  api.window.showQuickPick = items => {
    closed(first.terminal)
    return items[0]
  }
  await actions.find()
  assert.match(info, /closed/)
  assert.equal(first.terminal.shows, 1)
  api.window.createTerminal = createTerminal
})

test('SCP folder transfers repeat per host and always require confirmation', async () => {
  const launched = []
  const item = {host:{target:'user@::1', port:'2222'}}
  ext.activate({subscriptions:[],globalState:{get:()=>[]}})
  api.window.showInformationMessage = () => {}
  let allow = true
  api.window.showOpenDialog = opts => {
    assert.ok(opts.canSelectFolders && !opts.canSelectFiles)
    return [{scheme:'file',fsPath:'/tmp/my folder'}]
  }
  api.window.showWarningMessage = (_, opts, action) => {
    assert.match(opts.detail,/hidden files/)
    return allow ? action : undefined
  }
  api.window.createTerminal = opts => ({show: () => launched.push(opts.shellArgs)})
  inputs.push('/srv/data/')
  await actions.uploadFolder(item)
  assert.deepEqual(launched[0],['-P','2222','-r','--','/tmp/my folder','user@[::1]:/srv/data/.'])
  await actions.repeatTransfer(item)
  assert.deepEqual(launched[1],launched[0])
  await actions.repeatTransfer({host:{target:'user@::1',port:'22'}})
  allow = false
  await actions.repeatTransfer(item)
  assert.equal(launched.length,2)
  for (const bad of ['/', '.', '../config','dir/*','dir/.'])
    assert.throws(()=>ext.scpArgs(item.host,'/tmp',bad,false,true))
})

test('recursive SCP merges changes twice without nesting or deleting extras', {skip:!fs.existsSync(server)}, t => {
  const dir = fs.mkdtempSync('/tmp/scp-folders-')
  t.after(() => fs.rmSync(dir,{recursive:true,force:true}))
  const source = dir+'/source folder'
  const remote = dir+'/remote'
  const local = dir+'/download'
  fs.mkdirSync(source+'/nested',{recursive:true})
  fs.mkdirSync(remote)
  fs.mkdirSync(local)
  for (const data of ['first','second revision']) {
    fs.writeFileSync(source+'/nested/file name',data)
    for (const upload of [true,false]) {
      const args = ext.scpArgs({target:'test',port:''},upload?source:local,
        upload?remote:remote+'/source folder/',upload,true)
      require('node:child_process').execFileSync('scp',['-D',server,...args])
    }
    assert.equal(fs.readFileSync(local+'/source folder/nested/file name','utf8'),data)
    if (data==='first') fs.writeFileSync(local+'/source folder/extra','keep')
  }
  assert.equal(fs.readFileSync(local+'/source folder/extra','utf8'),'keep')
  assert.ok(!fs.existsSync(remote+'/source folder/source folder'))
})

test('jump host routing survives edits, JSON and SCP, and can be removed', async () => {
  const jump = {target:'alice@::1',port:'2200'}
  let saved = [jump]
  let bytes, error, launched
  api.window.showErrorMessage = message => { error = message }
  api.window.showInformationMessage = () => {}
  api.window.createTerminal = opts => ({show: () => { launched = opts.shellArgs }})
  api.window.showSaveDialog = () => ({})
  api.window.showOpenDialog = () => [{}]
  api.workspace = {getConfiguration, fs:{writeFile: (_, data) => { bytes = data }, readFile: () => bytes}}
  ext.activate({subscriptions:[],globalState:{get:()=>saved,update:(_, list)=>{saved=list}}})
  inputs.push('bob@private','22','bob@private','2222')
  await actions.addThrough({host:jump})
  await actions.edit({host:saved[1]})
  const host = {target:'bob@private',port:'2222',jump}
  assert.deepEqual(saved[1],host)
  actions.connect({host})
  assert.deepEqual(launched,[...keepalive,'-J','alice@[::1]:2200','-p','2222','bob@private'])
  assert.deepEqual(ext.scpArgs(host,'/tmp/file','file',false),
    ['-J','alice@[::1]:2200','-P','2222','--','bob@private:file','/tmp/file'])
  await actions.export()
  saved = []
  await actions.import()
  assert.deepEqual(saved,[jump,host])
  for (const bad of [null, {target:'none'}, {target:'-o'}, {target:'b',jump}, {target:'b',port:99999}]) {
    error = undefined
    bytes = JSON.stringify({version:1,hosts:[{target:'private',jump:bad}]})
    await actions.import()
    assert.match(error,/import failed/)
    assert.deepEqual(saved,[jump,host])
  }
  api.window.showQuickPick = items => items.find(item => item.remove)
  await actions.changeJump({host})
  assert.deepEqual(saved[1],{target:'bob@private',port:'2222'})
  api.window.showQuickPick = items => items[0]
  inputs.push('bob@private','2222')
  await actions.addVia()
  assert.deepEqual(saved[2],host)
  api.window.showQuickPick = () => undefined
  await actions.changeJump({host})
  assert.equal(saved.length,3)
})

test('multiple servers open separate editor terminals and retain jump routing', async () => {
  const saved = [{target:'one',port:''},{target:'two',port:'2222',jump:{target:'gateway',port:''}}]
  const terminals = []
  api.workspace.getConfiguration = () => ({get: () => 45})
  api.window.createTerminal = opts => {
    const terminal = {...opts, show() { this.focused = true }}
    terminals.push(terminal)
    return terminal
  }
  ext.activate({subscriptions:[],globalState:{get:()=>saved}})
  api.window.showQuickPick = () => undefined
  await actions.connectMany()
  assert.equal(terminals.length,0)
  api.window.showQuickPick = (items, options) => {
    assert.ok(options.canPickMany)
    return items
  }
  await actions.connectMany()
  assert.equal(terminals.length,2)
  assert.ok(terminals[0].focused)
  assert.ok(!terminals[1].focused)
  for (const terminal of terminals) {
    assert.equal(terminal.location.viewColumn,api.ViewColumn.Active)
    assert.equal(terminal.shellArgs[1],'ServerAliveInterval=45')
  }
  assert.deepEqual(terminals[1].shellArgs.slice(4),['-J','gateway','-p','2222','two'])
  closed(terminals[0])
  assert.equal(tree.getChildren()[0].terminal,terminals[1])
})

test('reconnect is delayed, cancellable and bounded to one retry', t => {
  t.mock.timers.enable({apis:['Date','setTimeout']})
  const config = {keepAliveInterval:0,autoReconnect:true}
  api.workspace.getConfiguration = () => ({get:key=>config[key]})
  const terminals = []
  api.window.createTerminal = opts => {
    const terminal = {...opts,show(){},exitStatus:{code:255,reason:2}}
    terminals.push(terminal)
    return terminal
  }
  const subscriptions = []
  ext.activate({subscriptions,globalState:{get:()=>[]}})
  const start = () => {
    actions.connect({host:{target:'dev',port:''}})
    return terminals.at(-1)
  }
  const tick = ms => t.mock.timers.tick(ms)
  const short = start()
  assert.deepEqual(short.shellArgs,['dev'])
  closed(short)
  assert.equal(tree.getChildren().length,0)
  const first = start()
  tick(60000)
  closed(first)
  const pending = tree.getChildren()[0]
  assert.equal(pending.contextValue,'reconnecting')
  actions.cancelRetry(pending)
  tick(10000)
  assert.equal(terminals.length,2)
  const active = start()
  tick(60000)
  closed(active)
  tick(9999)
  assert.equal(terminals.length,3)
  tick(1)
  assert.equal(terminals.length,4)
  assert.equal(terminals[3].name,active.name)
  tick(60000)
  closed(terminals[3])
  tick(10000)
  assert.equal(terminals.length,4)
  for (const [code,reason,enabled] of [[0,2,true],[255,3,true],[255,2,false]]) {
    config.autoReconnect = enabled
    const terminal = start()
    terminal.exitStatus = {code,reason}
    tick(61000)
    closed(terminal)
    assert.equal(tree.getChildren().length,0)
  }
  config.autoReconnect = true
  const last = start()
  tick(60000)
  closed(last)
  subscriptions.forEach(item => item?.dispose?.())
  tick(10000)
  assert.equal(terminals.at(-1),last)
})

test('opening 50 tabs triggers one tree refresh', async t => {
  let updates = 0
  t.mock.method(api.EventEmitter.prototype, 'fire', () => { updates++ })
  const hosts = Array.from({length:50}, (_,i) => ({target:'dev'+i,port:''}))
  api.workspace.getConfiguration = getConfiguration
  api.window.showQuickPick = items => items
  api.window.createTerminal = opts => ({...opts,show(){}})
  ext.activate({subscriptions:[],globalState:{get:()=>hosts}})
  await actions.connectMany()
  assert.equal(tree.getChildren().length,100)
  assert.equal(updates,1)
})

test('connection reuse is opt-in and isolated by window, jump and port', {skip:process.platform==='win32'}, t => {
  const subscriptions = []
  t.after(() => subscriptions.forEach(s => s.dispose()))
  const options = ext.connectionOptions({subscriptions})
  const host = {target:'private',port:''}
  assert.deepEqual(options(host),[])
  t.mock.method(api.workspace,'getConfiguration',()=>({get:()=>true}))
  const master = options(host,true)
  const socket = master[1]
  assert.equal(master[3],'ControlMaster=auto')
  assert.equal(options(host)[3],'ControlMaster=no')
  assert.equal(options(host)[1],socket)
  assert.notEqual(options({...host,port:'22'})[1],socket)
  assert.notEqual(options({...host,jump:{target:'gateway',port:''}})[1],socket)
  assert.notEqual(ext.connectionOptions({subscriptions})(host)[1],socket)
  assert.equal(fs.statSync(require('path').dirname(socket.slice('ControlPath='.length))).mode & 0o077,0)
  api.env.remoteName = 'ssh-remote'
  assert.deepEqual(options(host),[])
  delete api.env.remoteName
})

test('rsync uses protected paths and the selected SSH route in both directions', () => {
  const host = {target:'alice@::1',port:'2222',jump:{target:'proxy',port:'2200'}}
  const plan = {local:'/tmp/test data',remote:'/srv/my files/',folder:true,upload:true}
  const args = ext.rsyncArgs(host,plan)
  assert.equal(args[args.indexOf('-e')+1],'ssh -J proxy:2200 -p 2222')
  assert.ok(args.includes('--protect-args'))
  assert.ok(!args.some(arg=>arg.startsWith('--delete')))
  assert.deepEqual(args.slice(-2),[plan.local,'alice@[::1]:/srv/my files/.'])
  assert.deepEqual(ext.rsyncArgs(host,{...plan,upload:false}).slice(-2),
    ['alice@[::1]:/srv/my files',plan.local+'/.'])
  for (const remote of ['../unsafe','dir;cmd','*.txt']) {
    assert.throws(()=>ext.rsyncArgs(host,{...plan,remote}))
  }
})

test('incremental folder mode keeps single files on SCP and repeats the folder route',async t=>{
  const calls = []
  t.mock.method(api.workspace,'getConfiguration',()=>({get:key=>key==='folderSync'?'rsync':false}))
  api.window.showWarningMessage = (_,opts,action)=>action
  api.window.showOpenDialog = ()=>[{scheme:'file',fsPath:'/tmp/reports'}]
  api.window.createTerminal = opts => ({show:()=>calls.push(opts)})
  ext.activate({subscriptions:[],globalState:{get:()=>[]}})
  const item = {host:{target:'office',port:''}}
  inputs.push('/srv','/srv/file')
  await actions.uploadFolder(item)
  await actions.repeatTransfer(item)
  await actions.upload(item)
  assert.deepEqual(calls.map(c=>c.shellPath),['rsync','rsync','scp'])
  assert.deepEqual(calls[0].shellArgs,calls[1].shellArgs)
})

test('rsync skips unchanged data and preserves destination-only files', t => {
  const {spawnSync,execFileSync} = require('node:child_process')
  if (spawnSync('rsync',['--version']).status !== 0) return t.skip('rsync unavailable')
  const dir = fs.mkdtempSync('/tmp/sync-test-')
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
  // Replace the network hop with a local transport that runs the real rsync server.
  fs.writeFileSync(dir+'/ssh','#!/bin/sh\nshift\nexec "$@"\n',{mode:0o700})
  const local = dir+'/local files'
  const remote = dir+'/remote files'
  fs.mkdirSync(local)
  fs.mkdirSync(remote)
  fs.writeFileSync(local+'/a','first')
  fs.writeFileSync(local+'/b','stable')
  const sync = plan => execFileSync('rsync',ext.rsyncArgs({target:'test',port:''},plan),{
    encoding:'utf8',env:{...process.env,PATH:dir+':'+process.env.PATH,LC_ALL:'C'}
  })
  const plan = {local,remote,folder:true,upload:true}
  sync(plan)
  const copy = remote+'/local files'
  fs.writeFileSync(copy+'/extra','keep')
  assert.match(sync(plan),/Number of regular files transferred: 0/)
  fs.writeFileSync(local+'/a','updated content')
  assert.match(sync(plan),/Number of regular files transferred: 1/)
  assert.equal(fs.readFileSync(copy+'/extra','utf8'),'keep')
  fs.mkdirSync(dir+'/out')
  sync({...plan,remote:copy,local:dir+'/out',upload:false})
  assert.equal(fs.readFileSync(dir+'/out/local files/a','utf8'),'updated content')
})

test('manual reconnect replaces only one pending retry on the same route', t => {
  t.mock.timers.enable({apis:['Date','setTimeout']})
  const terminals = []
  api.workspace.getConfiguration = getConfiguration
  api.window.createTerminal = opts => {
    const terminal = {...opts,show(){},exitStatus:{code:255,reason:2}}
    terminals.push(terminal)
    return terminal
  }
  ext.activate({subscriptions:[],globalState:{get:()=>[]}})
  const host = {target:'dev',port:'22'}
  const routed = {...host,jump:{target:'gateway',port:''}}
  actions.connect({host})
  actions.connect({host:routed})
  t.mock.timers.tick(61000)
  terminals.forEach(terminal => closed(terminal))
  actions.connect({host:{...host,port:'022'}})
  t.mock.timers.tick(10000)
  assert.equal(terminals.length,4)
  assert.ok(terminals.at(-1).shellArgs.includes('gateway'))
  assert.equal(tree.getChildren().length,2)
})

test('a stale edit cannot restore a removed host', async () => {
  const original = {target:'dev',port:''}
  let saved = [original]
  api.window.showInformationMessage = () => {}
  ext.activate({subscriptions:[],globalState:{
    get:()=>saved, update:(_,list)=>{saved=list}
  }})
  const item = tree.getChildren()[0]
  saved = []
  inputs.push('changed','22')
  await actions.edit(item)
  assert.deepEqual(saved,[])
})

test('closing a session while the confirmation is open cancels its pending retry', async t => {
  t.mock.timers.enable({apis:['Date','setTimeout']})
  api.workspace.getConfiguration = getConfiguration
  api.window.createTerminal = opts => ({...opts,show(){},dispose(){},exitStatus:{code:255,reason:2}})
  ext.activate({subscriptions:[],globalState:{get:()=>[]}})
  actions.connect({host:{target:'dev',port:''}})
  t.mock.timers.tick(61000)
  const item = tree.getChildren()[0]
  api.window.showWarningMessage = () => {
    closed(item.terminal)
    return 'Close Session'
  }
  await actions.close(item)
  t.mock.timers.tick(10000)
  assert.equal(tree.getChildren().length,0)
})
