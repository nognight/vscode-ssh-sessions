const test = require('node:test')
const assert = require('node:assert/strict')
const Module = require('node:module')
const actions = {}, inputs = [], state = new Map()
let tree, closed
const api = {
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
  assert.deepEqual(first.terminal.shellArgs,['-p','2222','alice@host'])
  assert.deepEqual(second.terminal.shellArgs,['quick'])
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
  api.workspace = {fs: {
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
  api.workspace = {fs:{writeFile: (_, data) => { bytes = data }, readFile: () => bytes}}
  ext.activate({subscriptions:[],globalState:{get:()=>saved,update:(_, list)=>{saved=list}}})
  inputs.push('bob@private','22','bob@private','2222')
  await actions.addThrough({host:jump})
  await actions.edit({host:saved[1]})
  const host = {target:'bob@private',port:'2222',jump}
  assert.deepEqual(saved[1],host)
  actions.connect({host})
  assert.deepEqual(launched,['-J','alice@[::1]:2200','-p','2222','bob@private'])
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
