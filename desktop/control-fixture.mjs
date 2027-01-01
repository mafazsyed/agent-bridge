import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { join, dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { mkdirSync, mkdtempSync, writeFileSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { createFixture } from './fixtures.mjs'

export function controlFixture() {
  const here = dirname(fileURLToPath(import.meta.url))
  const tmp = realpathSync(mkdtempSync(join(tmpdir(),'agentbridge-controls-')))
  const stateDir = join(tmp,'state'), cwd = join(tmp,'projects','design-system'), profile = join(tmp,'claude')
  const fixture = createFixture(stateDir)
  fixture.store.openSteering(fixture.first.id,fixture.first.token)
  mkdirSync(cwd,{recursive:true})

  const dir = join(profile,'projects',cwd.replace(/[^a-z0-9]/gi,'-'))
  mkdirSync(dir,{recursive:true})
  const sessionId = randomUUID()
  let parentUuid = null
  writeFileSync(join(dir,sessionId+'.jsonl'), ['user','assistant'].map((type,i)=>{
    const uuid = randomUUID()
    const line = {cwd,type,sessionId,uuid,parentUuid,timestamp:new Date().toISOString(),message:{
      role:type,content:[{type:'text',text:i?'Use a single sidebar.':'Navigation options'}],stop_reason:'end_turn'}}
    parentUuid = uuid
    return JSON.stringify(line)
  }).join('\n')+'\n')
  const codex = join(tmp,process.platform==='win32'?'fake-codex.exe':'fake-codex')
  const fixtures = resolve(here,'../tests/fixtures')
  if (process.platform==='win32') {
    // The Windows runtime requires a native executable, not a shell shim.
    const src = join(tmp,'fake.rs')
    writeFileSync(src,`fn main() {
      let status = std::process::Command::new(r#"${process.execPath}"#)
        .args([r#"${join(fixtures,'codex-app-server.mjs')}"#, "debate", r#"${join(tmp,'requests')}"#])
        .status().unwrap();
      std::process::exit(status.code().unwrap_or(1));
    }`)
    execFileSync('rustc',[src,'-o',codex])
  } else writeFileSync(codex,'#!/bin/sh\nexec "' + process.execPath + '" "' + join(fixtures,'codex-app-server.mjs') + '" debate "' + join(tmp,'requests') + '"\n',{mode:0o700})
  // A successful fork must preserve the source transcript and append a turn.
  const claude = join(tmp,'fake-claude.mjs')
  writeFileSync(claude,`
import { readFileSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
if (process.argv.includes('--fork-session')) {
    const dir = ${JSON.stringify(dir)}
    const id = process.argv.find(v=>v.startsWith('--session-id='))?.split('=')[1] ?? process.argv[process.argv.indexOf('--session-id')+1]
    const lines = readFileSync(dir+'/${sessionId}.jsonl','utf8').trim().split('\\n').map(line=>({...JSON.parse(line),sessionId:id}))
    for (const role of ['user','assistant']) lines.push({...lines.at(-1),type:role,uuid:randomUUID(),parentUuid:lines.at(-1).uuid,
      message:{role,content:[{type:'text',text:'New turn'}],stop_reason:'end_turn'}})
    writeFileSync(dir+'/'+id+'.jsonl',lines.map(l=>JSON.stringify(l)).join('\\n')+'\\n')
  }
await import(${JSON.stringify(pathToFileURL(join(fixtures,'fake-claude.js')).href)})
`)
  const env = {...process.env,AGENT_BRIDGE_HOME:stateDir, AGENT_BRIDGE_VIEWER_PROFILE:join(tmp,'profile'),
    AGENT_BRIDGE_MAX_ACTIVE:'unlimited', AGENT_BRIDGE_TEST_ISOLATE_NATIVE_CONFIG:'0',
    AGENT_BRIDGE_CLAUDE_PATH:claude, CLAUDE_CONFIG_DIR:profile, CODEX_HOME:join(tmp,'codex'),
    AGENT_BRIDGE_CODEX_PATH:codex, AGENT_BRIDGE_AGY_PATH:join(tmp,'unavailable')}
  delete env.ELECTRON_RUN_AS_NODE
  delete env.AGENT_BRIDGE_NODE_PATH
  return {tmp,cwd,fixture,env}
}
