// Runs from Resources/app/desktop with the bundled Node. Only the trusted Rust
// host speaks this protocol over pipes. The local socket accepts launch targets only.
import { createInterface } from 'node:readline'
import { homedir } from 'node:os'
import { createHash } from 'node:crypto'
import { join, resolve, delimiter } from 'node:path'
import { lstatSync, mkdirSync, readFileSync, writeFileSync, unlinkSync } from 'node:fs'
import { createConnection, createServer } from 'node:net'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { actions, openHistory, operations } from './backend.mjs'
import { pinSupported, ACTIVE, dashboardItems, hostTarget, pollDelay, shouldOpenPopup, isStale, TransitionTracker } from './window-policy.mjs'
import { LedgerReadError } from '../dist/viewer-reader.js'

const home = homedir()
const stateDir = resolve(process.env.AGENT_BRIDGE_HOME ?? join(home,'.agent-bridge'))
const key = createHash('sha256').update(stateDir).digest('hex').slice(0,16)
const win = process.platform==='win32'
const appData = win ? process.env.LOCALAPPDATA || join(home,'AppData/Local')
  : process.platform==='darwin' ? join(home,'Library/Application Support')
  : process.env.XDG_CONFIG_HOME || join(home,'.config')
const profile = resolve(process.env.AGENT_BRIDGE_VIEWER_PROFILE ?? join(appData,'agent-bridge-tauri',key))
mkdirSync(profile,{recursive:true,mode:0o700})
const file = join(profile,'viewer.json')
let prefs = {}
try { prefs = JSON.parse(readFileSync(file,'utf8')) ?? {} } catch {}
const history = openHistory(stateDir)
const {control,cancelViaCli} = operations(import.meta.dirname,process.execPath,()=>({
  ...process.env, AGENT_BRIDGE_HOME:stateDir,
  PATH:win ? process.env.PATH : [process.env.PATH,join(home,'.local/bin'),join(home,'.local/node24/bin'),'/opt/homebrew/bin','/usr/local/bin'].join(delimiter)
}))
const tracker = new TransitionTracker()
const valid = id => typeof id === 'string' && /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id)
const send = msg => process.stdout.write(JSON.stringify(msg)+'\n')
const pending = new Map()
const visible = new Set(), dialogs = new Set(), targets = new Map(), retiring = new Map()
let serial = 0, lastBlur = 0, selected, timer, shortcut = false, error = null
let overview = {runs:[],conversations:[]}, staleRunIds = []
const settings = () => ({shortcut,shortcutConflict:prefs.shortcut !== false && !shortcut,
  separate:process.env.AGENT_BRIDGE_DESKTOP_SEPARATE === '1', notifications:!!prefs.notifications,
  presentation:!!prefs.presentation,pinned:!!prefs.pinned && pinSupported(),canPin:pinSupported(),canNotify:true,platform:process.platform})
const state = () => ({...overview,settings:settings(),error,staleRunIds})
function save() {
  try { writeFileSync(file,JSON.stringify(prefs),{mode:0o600}) }
  catch { console.warn('Viewer preferences could not be saved.') }
}
function native(op,data={}) {
  const seq = ++serial
  return new Promise((resolve,reject)=>{
    pending.set(seq,{resolve,reject})
    send({op,seq,...data})
  })
}
function publish() { send({op:'update',data:state()}) }
function poll() {
  clearTimeout(timer)
  try {
    const next = history.read()
    if (next) {
      overview = next
      error = null
      const items = dashboardItems(next.runs,next.debates,next.debateRuns)
      const active = new Set(items.filter(r=>ACTIVE.has(r.status)||r.active).map(r=>r.conversationId ?? r.id)).size
      send({op:'tray',attention:items.some(r=>r.status==='needs_input'),active})
      for (const run of tracker.update(items)) {
        if (!prefs.notifications || prefs.presentation) continue
        const message = run.status === 'needs_input' ? 'An agent needs your input' : run.status === 'failed' ? 'An agent task failed' : 'An agent task needs checking'
        native('notify',{message}).then(clicked=>{
          if (clicked && !prefs.presentation) view(run.debateId ? {selectDebateId:run.debateId} : {selectRunId:run.id})
        }).catch(()=>{})
      }
    }
    const stale = overview.runs.filter(r=>isStale(r)).map(r=>r.id)
    if (next || stale.join() !== staleRunIds.join()) { staleRunIds=stale; publish() }
  } catch (e) {
    history.close()
    const message = e.code === 'ENOENT' ? 'Start a task or open a native chat to begin.' :
      e instanceof LedgerReadError ? e.message : 'Saved activity is temporarily unavailable.'
    if (message !== error) {
      error = message
      overview = {runs:[],conversations:[]}
      staleRunIds = []
      send({op:'tray',active:0,attention:false})
      publish()
    }
  }
  timer = setTimeout(poll,pollDelay({visible:visible.size>0,active:overview.runs.some(r=>ACTIVE.has(r.status))}))
}
function hide(label) {
  if (dialogs.has(label) || !visible.delete(label)) return
  send({op:'hide',label})
  retiring.set(label,setTimeout(()=>{
    retiring.delete(label)
    targets.delete(label)
    send({op:'destroy',label})
  },3000))
  poll()
}
function show(label,target) {
  clearTimeout(retiring.get(label))
  retiring.delete(label)
  visible.add(label)
  if (target) targets.set(label,target)
  poll()
  send({op:'show',label,pinned:settings().pinned,bounds:prefs.bounds})
}
function view(target) {
  if (dialogs.has('popup')) return
  hide('popup')
  show('viewer',target)
}
function launch(target) {
  if (dialogs.size) return
  if (target==='window' || (!target && prefs.pinned)) return view()
  const [kind,id] = String(target).split(':')
  if (kind==='debate' && valid(id)) return view({selectDebateId:id})
  const destination = kind==='run' && valid(id) ? {selectRunId:id} : {dashboardScope:['active','attention'].includes(kind)?kind:'all'}
  if (process.platform==='linux' && target!=='quick') return view(destination)
  show('popup',destination)
}
function snapshot(label) {
  const target = targets.get(label)
  targets.delete(label)
  return {...state(),...target}
}
async function dialog(label,op,data) {
  if (dialogs.has(label)) throw new Error('A dialog is already open.')
  dialogs.add(label)
  try { return await native(op,{label,...data}) }
  finally { dialogs.delete(label) }
}
async function request(label,method,[id,arg]) {
  switch (method) {
    case 'overview': {
      if (label==='viewer' && selected && !targets.has(label)) targets.set(label,{selectRunId:selected})
      return snapshot(label)
    }
    case 'detail':
      arg ??= 80
      if (!valid(id) || !Number.isInteger(arg) || arg<1 || arg>500) throw new Error('Invalid task or page size')
      if (!history.reader) throw new Error(error ?? 'Waiting for AgentBridge')
      selected = id
      return {...history.reader.detail(id,0,arg,true,false),controls:history.reader.controls(id),completion:history.reader.completion(id)}
    case 'action': {
      if (prefs.presentation || !actions.has(id)) throw new Error('Controls unavailable')
      if (id==='upgrade' || id==='stopDebate') {
        const upgrade = id==='upgrade'
        if (upgrade && (!overview.legacy || overview.runs.some(r=>ACTIVE.has(r.status)))) throw new Error('Finish active runs before upgrading.')
        if (!await dialog(label,'confirm',{title:upgrade?'Upgrade shared history?':'Stop all remaining debate runs?',
          detail:upgrade?'Older clients will stop working. Back up and update all clients before continuing.\n'+stateDir:'Completed answers will remain available.',
          accept:upgrade?'Upgrade history':'Stop debate'})) return null
        if (prefs.presentation) throw new Error('Controls unavailable')
      }
      const data = await control(id,arg ?? {})
      if (id==='upgrade') history.close()
      poll()
      return data
    }
    case 'cancel': {
      if (!valid(id) || prefs.presentation || overview.legacy || !history.reader) throw new Error('Controls unavailable')
      if (!ACTIVE.has(history.reader.detail(id,0,1,false,false).run.status)) return {alreadyFinished:true}
      if (dialogs.has(label)) return {busy:true}
      if (!await dialog(label,'confirm',{title:'Stop this task?',detail:'Completed edits and commands will remain. Other tasks will keep running.',accept:'Stop task'}) || prefs.presentation) return {dismissed:true}
      const result = await cancelViaCli(id)
      poll()
      return result
    }
    case 'preferences':
      for (const name of ['notifications','shortcut','presentation']) if (typeof id?.[name]==='boolean') prefs[name]=id[name]
      if (typeof id?.shortcut==='boolean') shortcut = await native('shortcut',{enable:id.shortcut})
      save(); publish(); return settings()
    case 'pin':
      if (!pinSupported()) return settings()
      prefs.pinned = !prefs.pinned
      send({op:'pin',pinned:prefs.pinned})
      save(); publish(); return settings()
    case 'folder': return dialog(label,'folder')
    case 'host': {
      if (prefs.presentation || !valid(id) || !history.reader) throw new Error('Host link unavailable')
      const target = hostTarget(history.reader.detail(id,0,1,false,false).conversation.origin)
      if (!target) throw new Error('No supported host link')
      if (target.url) {
        try { await promisify(execFile)(win?'explorer.exe':process.platform==='linux'?'xdg-open':'/usr/bin/open',[target.url],{windowsHide:true}); return 'Opened' } catch {}
      }
      await copy(target.copy)
      return target.url ? 'Resume command copied' : 'Copied'
    }
    case 'copy': return copy(id)
    case 'hide': return hide(label)
    case 'quit': send({op:'quit'}); return
    case 'separate': if (overview.legacy) send({op:'separate',stateDir:stateDir+'-desktop'}); return
    case 'debate':
      if (!valid(id) || prefs.presentation || !overview.debates?.some(d=>d.id===id)) throw new Error('Debate unavailable')
      return view({selectDebateId:id})
    case 'popOut':
      if (id!=null && !valid(id)) throw new Error('Invalid task')
      view(id ? {selectRunId:id} : undefined)
      return settings()
    default: throw new Error('Unknown request')
  }
}
function copy(text) {
  if (typeof text!=='string' || text.length>100000) throw new Error('Invalid reply')
  if (process.platform!=='darwin') return native('copy',{text})
  return new Promise((resolve,reject)=>{
    const child = execFile('/usr/bin/pbcopy',[],e=>e?reject(e):resolve())
    child.stdin.on('error',reject)
    child.stdin.end(text)
  })
}
const input = createInterface({input:process.stdin})
input.on('close',()=>{ history.close(); server.close(); process.exit(0) })
input.on('line',line=>{
  const m = JSON.parse(line)
  if (m.reply) {
    const job = pending.get(m.reply)
    pending.delete(m.reply)
    if (job) m.error ? job.reject(new Error(m.error)) : job.resolve(m.result)
  } else if (m.id) {
    request(m.label,m.method,m.args).then(result=>send({id:m.id,result}),e=>send({id:m.id,error:e.message}))
  } else switch (m.event) {
    case 'ready': send({op:'update',label:m.label,data:snapshot(m.label)}); break
    case 'close': hide(m.label); break
    case 'blur': if (visible.has('popup')) { lastBlur=Date.now(); hide('popup') }; break
    case 'toggle': {
      const label=process.platform==='linux'?'viewer':'popup'
      if (visible.has(label)) hide(label)
      else if (m.keyboard || shouldOpenPopup(false,lastBlur)) launch('overview')
      break
    }
    case 'window': view(); break
    case 'popup': launch('quick'); break
    case 'bounds': prefs.bounds=m.bounds; save(); break
  }
})

// Private per-profile rendezvous. Repeated MCP calls only focus a view.
const destination = process.argv[2] || ''
function socketName() {
  const hash=createHash('sha256').update(profile).digest('hex').slice(0,24)
  if (win) return '\\\\.\\pipe\\agentbridge-'+hash
  const socketDir = join('/tmp','ab-'+process.getuid()+'-'+hash)
  mkdirSync(socketDir,{mode:0o700,recursive:true})
  const info=lstatSync(socketDir)
  if (!info.isDirectory() || info.uid!==process.getuid() || (info.mode & 0o077)) throw new Error('Unsafe dashboard socket directory')
  return join(socketDir,'viewer.sock')
}
const endpoint=socketName()
const server = createServer(client=>{
  client.setTimeout(2000,()=>client.destroy())
  client.on('error',()=>{})
  let data = ''
  client.on('data',chunk=>{
    data += chunk
    if (data.length>128) client.destroy()
    else if (data.endsWith('\n')) { launch(data.trim()); client.end('ok') }
  })
})
server.once('listening',async()=>{
  send({op:'primary'})
  shortcut = await native('shortcut',{enable:prefs.shortcut!==false})
  launch(destination)
})
function listen(retry=true) {
  server.once('error',err=>{
    if (err.code!=='EADDRINUSE') throw err
    const previous=!win && lstatSync(endpoint,{throwIfNoEntry:false})
    const client = createConnection(endpoint,()=>client.write(destination+'\n'))
    client.setTimeout(4000,()=>client.destroy(new Error('Dashboard is not responding')))
    client.once('data',()=>{client.destroy(); send({op:'quit'})})
    client.on('error',err=>{
      if (err.code!=='ECONNREFUSED' && err.code!=='ENOENT') throw err
      if (!retry) throw err
      if (previous?.isSocket() && lstatSync(endpoint,{throwIfNoEntry:false})?.ino===previous.ino) unlinkSync(endpoint)
      listen(false)
    })
  })
  server.listen(endpoint)
}
listen()
