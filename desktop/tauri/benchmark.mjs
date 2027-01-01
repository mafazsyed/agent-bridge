// node benchmark.mjs electron.app "AgentBridge Benchmark.app" output.json [pairs]
import { execFileSync,spawn } from 'node:child_process'
import { tmpdir,cpus,totalmem,release } from 'node:os'
import { basename,join,resolve } from 'node:path'
import { symlinkSync,readlinkSync,cpSync,readdirSync,openSync,closeSync,mkdtempSync,readFileSync,writeFileSync,mkdirSync,existsSync,rmSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { createFixture } from '../fixtures.mjs'
import assert from 'node:assert/strict'

const [electron,tauri,output]=process.argv.slice(2,5).map(p=>resolve(p))
const pairs=Number(process.argv[5] || 5)
const longIdle=process.argv.includes('--idle')
const temp=mkdtempSync(join(tmpdir(),'ab-bench-'))
const mac=process.platform==='darwin', win=process.platform==='win32'
const measure=join(temp,win?'measure.exe':'measure')
const children=new Set()
const run=(exe,args)=>execFileSync(exe,args,{encoding:'utf8'}).trim()
const read=file=>readFileSync(file,'utf8')
const state=join(temp,'history')
const fixture=createFixture(state)
const rows=Array.from({length:8},(_,i)=>'| **S0'+i+'** | Focus moves to search | **Check** that the first match stays visible as the user types. Clear the search to reset the list. |').join('\n')
fixture.add('codex','Compare the opening transitions','succeeded','## Transitions\n\n| ID | Opening title | Transition |\n|---|---|---|\n'+rows)
const results={machine:cpus()[0].model,memory:totalmem(),os:mac?run('sw_vers',['-productVersion']):release(),platform:process.platform,trials:[]}
const copy=join(temp,mac?'Electron.app':'Electron')
const ticks=process.platform==='linux'?Number(run('getconf',['CLK_TCK'])):0

function linuxTree(root){
  const procs=[]
  for (const pid of readdirSync('/proc').filter(v=>/^\d+$/.test(v)).map(Number)){
    try {
      const stat=read('/proc/'+pid+'/stat')
      const fields=stat.slice(stat.lastIndexOf(')')+2).split(' ')
      procs.push({pid,parent:+fields[1],name:stat.slice(stat.indexOf('(')+1,stat.lastIndexOf(')')),cpu:(+fields[11]+ +fields[12])*1000/ticks})
    } catch {} // Process exited between enumeration and stat.
  }
  const tree=new Set([root])
  for (const parent of tree) for (const p of procs) if(p.parent===parent) tree.add(p.pid)
  return procs.filter(p=>tree.has(p.pid)).map(p=>{
    const base='/proc/'+p.pid
    let pss
    try { pss=Number(read(base+'/smaps_rollup').match(/^Pss:\s+(\d+)/m)[1])*1024 } catch {}
    let name=p.name
    try {name=basename(readlinkSync(base+'/exe'))} catch {} // Sandbox can restrict access.
    const status=read(base+'/status')
    const anon=Number(status.match(/^RssAnon:\s+(\d+)/m)?.[1] || 0)*1024
    const rss=Number(status.match(/^VmRSS:\s+(\d+)/m)?.[1] || 0)*1024
    return {...p,name,bytes:rss,rss,anon,pss}
  })
}
function sample(pid){
  const data=process.platform==='linux'?linuxTree(pid):run(measure,[String(pid)]).split(/\r?\n/).map(line=>{
    if(win){
      const [p,bytes,rss,cpu,name]=line.split('\t')
      return {pid:+p,rss:+rss,bytes:+bytes,cpu:+cpu,name}
    }
    const [p,owner,bytes,cpu,name]=line.split('\t')
    return {pid:+p,owner:+owner,bytes:+bytes,cpu:+cpu,name}
  })
  assert(data.some(p=>p.pid===pid && (!mac || p.owner===pid)),'Missing responsibility attribution')
  assert(data.length>0 && data.some(p=>p.bytes>0),'Missing memory counters')
  return {at:Date.now(),rss:data.reduce((a,p)=>a+(p.rss||0),0),bytes:data.reduce((a,p)=>a+p.bytes,0),data}
}
async function phase(pid,engine,visible){
  const samples=[sample(pid)]
  for(let i=0;i<4;i++){await delay(550);samples.push(sample(pid))}
  for(const s of samples) {
    const names=s.data.map(p=>p.name)
    if(engine==='tauri') assert(names.includes(win?'node.exe':'node'),'Missing bundled Node '+names)
    if(!mac){
      if(visible && engine==='tauri') assert(names.some(n=>/WebKitWeb|msedgewebview2/i.test(n)),'Missing WebView processes '+names)
      if(visible && engine==='electron') assert(names.length>=3,'Missing Electron children')
      continue
    }
    const tab=names.some(n=>n.includes(engine==='tauri'?'WebContent':'Renderer'))
    assert.equal(tab,visible,'Unexpected renderer state '+names)
  }
  const a=samples[0],b=samples.at(-1)
  const cpuMs=b.data.reduce((total,p)=>total+p.cpu-(a.data.find(m=>m.pid===p.pid)?.cpu ?? p.cpu),0)
  const rssMib=samples.map(s=>s.rss/1048576).sort((a,b)=>a-b)[2]
  const missingPss=!!ticks && samples.some(s=>s.data.some(p=>p.rss && !p.pss))
  const anonMib=ticks ? samples.map(s=>s.data.reduce((a,p)=>a+p.anon,0)/1048576).sort((a,b)=>a-b)[2] : undefined
  return {rssMib,anonMib,missingPss,mib:samples.map(s=>s.bytes/1048576).sort((a,b)=>a-b)[2],cpuPercent:100*cpuMs/(b.at-a.at),samples}
}
async function one(engine,n){
  const bundle=engine==='tauri'?tauri:copy
  const profile=join(temp,engine+n),log=join(profile,'events'),stderr=join(profile,'log')
  mkdirSync(profile)
  writeFileSync(join(profile,'viewer.json'),'{"shortcut":false,"notifications":false}')
  const vars={AGENT_BRIDGE_HOME:state,AGENT_BRIDGE_VIEWER_PROFILE:profile,AGENT_BRIDGE_PROBE:log}
  const env=Object.entries(vars).flatMap(([k,v])=>['--env',k+'='+v])
  const exe=join(bundle,mac?'Contents/MacOS':'',(engine==='tauri'?'agentbridge-tauri':'AgentBridge')+(win?'.exe':''))
  const start=Date.now()
  if(mac) run('/usr/bin/open',['-n',bundle,...env,'--stderr',stderr,'--args','--window'])
  else {
    const fd=openSync(stderr,'a')
    const app=spawn(exe,['--window'],{env:{...process.env,...vars},stdio:['ignore',fd,fd],windowsHide:false})
    closeSync(fd)
    children.add(app)
    app.once('exit',()=>children.delete(app))
  }
  async function until(stage){
    for(let i=0;i<(win?4000:1000);i++){
      if(existsSync(log)){
        const events=read(log).trim().split('\n').map(l=>JSON.parse(l))
        const fail=events.find(e=>e.stage.startsWith('failed'))
        if(fail) throw new Error(fail.stage)
        const e=events.find(e=>e.stage===stage)
        if(e) return e
      }
      await delay(30)
    }
    throw new Error('Timeout '+stage+' '+profile+' '+(existsSync(stderr)?read(stderr).slice(-600):''))
  }
  const ready=await until('ready'),pid=ready.pid
  const chat=await until('chat')
  await delay(1050)
  const visible=await phase(pid,engine,true)
  await until('hiding')
  await delay(4200)
  const tray=await phase(pid,engine,false)
  let idle
  if(longIdle){
    await delay(54000)
    idle=await phase(pid,engine,false)
    console.log(engine,'one minute in tray',idle.mib.toFixed(1))
  }
  const reopen=Date.now()
  const child=spawn(exe,['--dashboard=window'],{env:{...process.env,...vars},stdio:'ignore'})
  children.add(child)
  const result=new Promise(resolve=>child.on('exit',code=>{children.delete(child);resolve(code)}))
  const restored=await until('restored')
  assert.equal(restored.pid,pid)
  assert.equal(await Promise.race([result,delay(10000,-1,{ref:false})]),0)
  const record={engine,n,startup:ready.time-start,chat:chat.time-start,reopen:restored.time-reopen,visible,tray,idle}
  console.log(engine,n,'ready',record.startup,'chat',record.chat,'reopen',record.reopen,'visible',visible.mib.toFixed(1),'tray',tray.mib.toFixed(1))
  results.trials.push(record)
  writeFileSync(output,JSON.stringify(results,null,2))
  await delay(800)
}
try{
  if(mac) run('clang',['-O2',join(import.meta.dirname,'footprint.c'),'-o',measure])
  if(win)run('rustc',['-O',join(import.meta.dirname,'footprint-windows.rs'),'-o',measure])
  if(mac)run('ditto',[electron,copy])
  else {
    // Avoid recopying thousands of unchanged packages for each Windows run.
    const deps=join('resources','app','node_modules')
    cpSync(electron,copy,{recursive:true,verbatimSymlinks:true,filter:path=>!win || path!==join(electron,deps)})
    if(win) symlinkSync(join(electron,deps),join(copy,deps),'junction')
  }
  const desktop=join(copy,mac?'Contents/Resources/app/desktop':'resources/app/desktop')
  const main=join(desktop,'main.mjs'),renderer=join(desktop,'renderer.mjs')
  writeFileSync(main,read(main).replace('new BrowserWindow({',m=>win?m+' useContentSize:true,':m).replace("ipc('viewer:preferences', (_w, value) => {","$& if(value?.__probe) return reportBench(value.__probe);")+'\n'+read(join(import.meta.dirname,'report.mjs')))
  writeFileSync(renderer,read(renderer)+'\n'+read(join(import.meta.dirname,'probe.mjs')))
  if(mac)run('codesign',['--force','--deep','--sign','-',copy])
  if(longIdle) {
    // Only use this pair for the 60-second sample. Stagger the foreground
    // windows and let both apps stay in the tray during the idle period.
    await Promise.all([one('electron',1), delay(11000).then(()=>one('tauri',1))])
  } else for(let i=0;i<pairs;i++)for(const engine of i%2?['tauri','electron']:['electron','tauri'])await one(engine,i+1)
  for(let i=0;i<(win?300:50) && children.size;i++) await delay(100)
  assert.equal(children.size,0,'App did not exit')
  fixture.store.close()
  await rm(temp,{recursive:true,force:true,maxRetries:16,retryDelay:200})
}catch(e){ for(const child of children)child.kill(); console.error('Benchmark retained in',temp);throw e }
