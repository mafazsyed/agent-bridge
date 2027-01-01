import {spawn} from 'node:child_process'
import {join,resolve} from 'node:path'
import {readFileSync,writeFileSync,mkdirSync} from 'node:fs'
import {rm} from 'node:fs/promises'
import {controlFixture} from '../control-fixture.mjs'
import assert from 'node:assert/strict'

const {tmp,fixture,env,cwd}=controlFixture()
const exe=resolve(process.argv[2],process.platform==='darwin'?'Contents/MacOS/agentbridge-tauri':process.platform==='win32'?'agentbridge-tauri.exe':'agentbridge-tauri')
env.AGENT_BRIDGE_PROBE=join(tmp,'events')
env.AGENT_BRIDGE_SMOKE_CWD=cwd
mkdirSync(env.AGENT_BRIDGE_VIEWER_PROFILE)
writeFileSync(join(env.AGENT_BRIDGE_VIEWER_PROFILE,'viewer.json'),'{"shortcut":false}')
const app=spawn(exe,['--dashboard=quick'],{env,stdio:'inherit'})
const timeout=setTimeout(()=>app.kill(),process.platform==='win32'?360000:120000)
try {
  const status=await new Promise((resolve,reject)=>{app.once('exit',resolve);app.once('error',reject)})
  const stages=readFileSync(env.AGENT_BRIDGE_PROBE,'utf8').trim().split('\n').map(s=>JSON.parse(s).stage)
  console.log(stages)
  assert.equal(status,0)
  assert(stages.includes('popup') && stages.includes('passed'))
  assert.equal(fixture.store.recentSteering(fixture.first.id).length,1)
  assert.equal(fixture.store.pendingPermissions(fixture.second.id).length,0)
  assert.equal(fixture.store.listRuns().find(r=>r.prompt==='Explore another approach').status,'succeeded')
} finally {
  clearTimeout(timeout)
  fixture.store.close()
  // WebView2 can keep files open briefly after the last window exits.
  await rm(tmp,{recursive:true,force:true,maxRetries:16,retryDelay:200})
}
