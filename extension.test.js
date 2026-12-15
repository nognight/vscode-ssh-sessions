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
