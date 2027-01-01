import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { execute } from '../control.mjs'
import { createFixture } from '../fixtures.mjs'
import { LedgerReader } from '../../dist/viewer-reader.js'

function setup(t) {
  const stateDir = mkdtempSync(join(tmpdir(),'control-tests-'))
  const settings = {stateDir,executable:'',maxActive:1,staleMs:120000}
  const run = (name, args={})=>execute(name,args,settings)
  t.after(()=>rmSync(stateDir,{recursive:true,force:true,maxRetries:5}))
  return {stateDir,run}
}
test('opening an empty debate list leaves the history uninitialized',async t=>{
  const {stateDir,run}=setup(t)
  assert.deepEqual(await run('debates'),[])
  assert.equal(existsSync(join(stateDir,'bridge.sqlite')),false)
})
test('v13 stays readable with controls disabled and no automatic migration',async t=>{
  const {stateDir,run}=setup(t)
  const {store,first}=createFixture(stateDir)
  try {
    store.db.exec('DROP TABLE debate_turns; DROP TABLE debates; PRAGMA user_version=13')
    const reader=new LedgerReader(stateDir)
    try {
      assert.equal(reader.schemaVersion(),13)
      assert.ok(reader.overview().runs.some(r=>r.id===first.id))
      assert.equal(reader.link('claude',first.conversation.id).busy,true)
      assert.deepEqual(reader.debateRuns([first.id]),[])
      assert.deepEqual(reader.controls(first.id),{})
    } finally { reader.close() }
    await assert.rejects(run('start'),/read-only/)
    await assert.rejects(run('pending',{runId:first.id}),/read-only/)
    assert.equal(store.db.prepare('PRAGMA user_version').get().user_version,13)
  } finally { store.close() }
})
test('permissions are tied to a single run and a single unanswered request',async t=>{
  const {stateDir,run}=setup(t)
  const {store,first,second}=createFixture(stateDir)
  try {
    const [p]=await run('pending',{runId:second.id})
    const args={id:p.id,runId:second.id,decision:'allow'}
    await assert.rejects(run('answer',{...args,runId:first.id}),/no longer open/)
    assert.equal(store.pendingPermissions(second.id).length,1)
    assert.deepEqual(await run('answer',args),{decision:'allow'})
    await assert.rejects(run('answer',args),/no longer open/)
  } finally {store.close()}
})
test('desktop requests cannot add host scope or resume a custom-access task',async t=>{
  const {stateDir,run}=setup(t)
  const {store,completed}=createFixture(stateDir)
  const input={requestKey:randomUUID(),prompt:'Continue'}
  try {
    await assert.rejects(run('start',{...input,runtime:'claude',cwd:stateDir,scope:'host'}),/scope/)
    await assert.rejects(run('native',{...input,runtime:'claude',cwd:stateDir,nativeId:randomUUID(),action:'resume',mode:'write',allowInPlace:true}),/allowInPlace/)
    store.db.prepare("UPDATE conversations SET scope='host' WHERE id=?").run(completed.conversation.id)
    await assert.rejects(run('follow',{...input,conversationId:completed.conversation.id}),/custom access/)
    await assert.rejects(run('fork',{...input,sourceConversationId:completed.conversation.id}),/custom access/)
    await assert.rejects(run('steer',{...input,runId:completed.id}),/custom access/)
  } finally {store.close()}
})

test('activity is bounded, completion uses checkpoints and real command exit codes only',t=>{
  const {stateDir}=setup(t)
  const {store,first}=createFixture(stateDir)
  const reader=new LedgerReader(stateDir)
  const id=first.id
  try {
    // Start a fresh sequence independent of the preview fixture's prior activity.
    store.appendEvent(id,'text',{text:'Checking the entry points.'})
    for (const summary of ['index.ts','main.ts','index.ts'])
      store.appendEvent(id,'tool',{tool:'Read',summary})
    assert.equal(reader.activity([id])[id],'Reading 2 files')
    store.appendEvent(id,'activity',{tool:'commandExecution',kind:'test'})
    assert.equal(reader.activity([id])[id],'Running tests')
    store.appendEvent(id,'command_result',{command:'npm test',exitCode:null})
    store.appendEvent(id,'tool',{tool:'commandExecution',command:'pytest',exitCode:1})
    store.appendEvent(id,'command_result',{command:'npm test || true',exitCode:0})
    store.appendEvent(id,'command_result',{command:'node --test',exitCode:0})
    assert.equal(reader.completion(id),null)
    store.finishRun(id,first.token,'succeeded','All tests passed')
    store.recordCheckpoint(id,{status:'observed',dirtyFiles:[{path:'one.ts'}],truncated:true})
    store.recordHandoff(id,{checks:[{status:'not_run',description:'Manual QA'}],unfinishedWork:['Review diff']})
    const info=reader.completion(id)
    assert.deepEqual(info.files,['one.ts'])
    assert.equal(info.truncated,true)
    assert.deepEqual(info.pending,['Review diff'])
    assert.equal(info.checks[0].status,'not_run')
    assert.deepEqual(info.tests,{passed:1,failed:1,unknown:1})
  } finally { reader.close(); store.close() }
})
