// Exercise real desktop IPC and worker processes with local protocol fixtures only.
import { _electron as electron } from 'playwright-core'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { mkdirSync, rmSync } from 'node:fs'
import assert from 'node:assert/strict'
import { controlFixture } from './control-fixture.mjs'

const here=import.meta.dirname
const {tmp,cwd,fixture,env}=controlFixture()
const output = resolve(process.env.AGENT_BRIDGE_SCREENSHOT_DIR ?? join(here,'../output/playwright',process.platform))
mkdirSync(output,{recursive:true})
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
  await click('Codex model')
  await page.getByPlaceholder('Search models').filter({visible:true}).fill('fixt')
  await click('Fixture')
  await click('Codex reasoning effort')
  await click('Low')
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
  await find('.reviewer input[type=checkbox]').last().check()
  await page.mouse.move(50,40)
  await shot('debate')
  await resize(520,660)
  await page.waitForFunction(()=>window.innerWidth<=550)
  assert.equal(await find('#workbench').evaluate(e=>e.scrollWidth<=e.clientWidth),true)
  await shot('compact')
  await resize(1100,820)
  await find('.reviewer input[type=checkbox]').last().uncheck()
  await fill(topic)
  await click('Codex model')
  await click('Fixture')
  await click('Codex reasoning effort')
  await click('Low')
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
