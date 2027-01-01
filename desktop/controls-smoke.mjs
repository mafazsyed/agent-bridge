// Exercise real desktop IPC and worker processes with local protocol fixtures only.
import { _electron as electron } from 'playwright-core'
import { createRequire } from 'node:module'
import { randomUUID } from 'node:crypto'
import { join, dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { mkdirSync, mkdtempSync, writeFileSync, rmSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import assert from 'node:assert/strict'
import { createFixture } from './fixtures.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const tmp = realpathSync(mkdtempSync(join(tmpdir(),'agentbridge-controls-')))
const output = resolve(process.env.AGENT_BRIDGE_SCREENSHOT_DIR ?? join(here,'../output/playwright',process.platform))
const stateDir = join(tmp,'state'), cwd = join(tmp,'projects','design-system'), profile = join(tmp,'claude')
const fixture = createFixture(stateDir)
fixture.store.openSteering(fixture.first.id,fixture.first.token)
mkdirSync(cwd,{recursive:true})
mkdirSync(output,{recursive:true})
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
const codex = join(tmp,'fake-codex')
const fixtures = resolve(here,'../tests/fixtures')
writeFileSync(codex,'#!/bin/sh\nexec "' + process.execPath + '" "' + join(fixtures,'codex-app-server.mjs') + '" debate "' + join(tmp,'requests') + '"\n',{mode:0o700})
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
const packaged = process.env.AGENT_BRIDGE_TEST_ELECTRON
const errors = []
let app, page
try {
  app = await electron.launch({executablePath:packaged || createRequire(import.meta.url)('electron'),
    args:packaged?['--window']:[here,'--window'],env})
  page = await app.firstWindow()
  page.setDefaultTimeout(10000)
  page.on('pageerror',e=>errors.push(e.message))
  const find = s=>page.locator(s)
  const click = name=>page.getByRole('button',{name,exact:true}).click()
  const fill = async (prompt,path=cwd)=>{
    await page.getByPlaceholder('Absolute project path').fill(path)
    await find('.prompt-box').fill(prompt)
  }
  const shot = async name=>page.screenshot({path:join(output,'centre-'+name+'.png')})
  const select = id=>find('.task[data-run-id="'+id+'"]').click()
  const resize = (w,h)=>app.evaluate(({BrowserWindow},[w,h])=>BrowserWindow.getAllWindows().find(b=>b.isVisible()).setSize(w,h),[w,h])
  await find('.task').first().waitFor()
  await resize(1100,860)
  await select(fixture.first.id)
  await find('#respond textarea').fill('Focus on keyboard navigation.')
  await click('Guide')
  await page.waitForFunction(()=>document.querySelector('#respond textarea')?.value==='')
  assert.equal(fixture.store.recentSteering(fixture.first.id).length,1)
  await select(fixture.second.id)
  await click('Review request')
  await find('#sheet pre').filter({hasText:'npm test'}).waitFor()
  await click('Deny')
  await find('#sheet').waitFor({state:'hidden'})
  assert.equal(fixture.store.pendingPermissions(fixture.second.id).length,0)
  console.log('Guidance and permissions passed')
  await find('#new-task').click()
  await fill('Review the new sidebar for keyboard accessibility. Flag any issues with focus order.','/workspace/design-system')
  await click('Codex')
  await page.mouse.move(50,40)
  await page.waitForTimeout(180)
  await shot('task')
  await find('.model-area summary').click()
  await find('.model-area select').first().selectOption('native-model')
  await find('.model-area select').last().selectOption('low')
  await click('Claude')
  await page.getByPlaceholder('Absolute project path').fill(cwd)
  await click('Start task')
  await find('#timeline .result').filter({hasText:'fixture done'}).waitFor()
  await find('#respond textarea').fill('Summarize your findings')
  await click('Send')
  await find('#turns').waitFor()
  await find('#timeline .result').filter({hasText:'fixture done'}).waitFor()
  console.log('Task and follow-up passed')
  await find('#chats').click()
  await page.getByPlaceholder('Search chat titles').fill('Navigation')
  await click('Search')
  await find('.result-item').filter({hasText:'Navigation options'}).click()
  await page.getByText('Use a single sidebar.',{exact:true}).waitFor()
  await find('.native-detail textarea').fill('Explore another approach')
  await click('Fork')
  await find('#timeline .result').filter({hasText:'fixture done'}).waitFor()
  assert.equal(fixture.store.listRuns().find(r=>r.prompt==='Explore another approach').status,'succeeded')
  console.log('Native search, transcript and fork passed')
  await find('#debates').click()
  await click('New debate')
  const topic = 'Should we keep the project list in the sidebar or move it to a project switcher?'
  await fill(topic,'/workspace/design-system')
  await find('.reviewer input').last().check()
  await page.mouse.move(50,40)
  await shot('debate')
  await resize(520,660)
  await page.waitForFunction(()=>window.innerWidth<=550)
  assert.equal(await find('#workbench').evaluate(e=>e.scrollWidth<=e.clientWidth),true)
  await shot('compact')
  await resize(1100,820)
  await find('.reviewer input').last().uncheck()
  await fill(topic)
  await find('.reviewer summary').nth(1).click()
  await find('.reviewer').nth(1).locator('select').first().selectOption('native-model')
  await find('.reviewer').nth(1).locator('select').last().selectOption('low')
  await page.getByLabel('Final recommendation by').selectOption('codex')
  await click('Start debate')
  await page.getByText('Copy recommendation',{exact:true}).waitFor({timeout:30000})
  assert.match(await find('.discussion').innerText(),/native result/)
  await click('Critique')
  await find('.discussion .answer').filter({hasText:'native result'}).waitFor()
  assert.match(await find('.discussion').innerText(),/low/)
  await click('Decision')
  assert.deepEqual(errors,[])
  console.log('Debate selection, rounds and recommendation passed')
} catch (e) {
  if (page && !page.isClosed()) {
    console.error(errors, (await page.locator('body').innerText()).slice(-1200))
    await page.screenshot({path:join(output,'controls-error.png')})
  }
  throw e
} finally {
  await app?.close()
  fixture.store.close()
  rmSync(tmp,{recursive:true,force:true,maxRetries:5})
}
