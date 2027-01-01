// Exercise both themes, compact view, model menus and rich replies without provider calls.
import { _electron as electron } from 'playwright-core'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import assert from 'node:assert/strict'
import { createFixture } from './fixtures.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const tmp = mkdtempSync(join(tmpdir(),'agentbridge-appearance-'))
const output = resolve(process.env.AGENT_BRIDGE_SCREENSHOT_DIR ?? join(here,'../output/playwright',process.platform))
const profile = join(tmp,'profile')
mkdirSync(output,{recursive:true})
mkdirSync(profile)
writeFileSync(join(profile,'viewer.json'),JSON.stringify({shortcut:false,notifications:true}))
const state = join(tmp,'state')
const fixture = createFixture(state)
const review = fixture.add('codex','Review the keyboard navigation changes for the design system.','succeeded',
`## Navigation checks

| ID | Component | Expected behaviour |
|---|---|---|
| **S05** | Sidebar | **Keyboard** navigation follows the visible order of the sections, including any expanded items. |
| **I086** | Search | Press **Escape** to dismiss the suggestions and keep focus on the search field. |
| **I025** | Settings | **Focus** returns to the preferences button when the menu closes. |
| **I032** | Task list | Announce the active task when the selection changes, even when the sidebar is collapsed. |

**Next check**

Repeat the steps with a screen reader.`)
const packaged = process.env.AGENT_BRIDGE_TEST_ELECTRON
const env = {...process.env,AGENT_BRIDGE_HOME:state,AGENT_BRIDGE_VIEWER_PROFILE:profile}
delete env.ELECTRON_RUN_AS_NODE
const errors = []
let app
try {
  app = await electron.launch({executablePath:packaged || createRequire(import.meta.url)('electron'),
    args:packaged ? ['--window'] : [here,'--window'],env})
  const page = await app.firstWindow()
  page.setDefaultTimeout(6000)
  page.on('pageerror',e=>errors.push(e.message))
  await app.evaluate(({ipcMain})=>{
    ipcMain.removeHandler('viewer:action')
    ipcMain.handle('viewer:action',(_,action)=>{
      if (action !== 'models') throw new Error('Unexpected action')
      return ['GPT 6.1 Sol','GPT 6','GPT 5.5','GPT 5.4 Mini','GPT 5.4'].map((displayName,i)=>({
        displayName,value:displayName.toLowerCase().replaceAll(' ','-'),isDefault:i===0,
        supportedEffortLevels:['low','medium','high','xhigh','persistent']
      }))
    })
  })
  const shot = async name=>{
    await page.mouse.move(45,30)
    await page.screenshot({path:join(output,'refresh-'+name+'.png'),animations:'disabled'})
  }
  const resize = (w,h)=>app.evaluate(({BrowserWindow},[w,h])=>{
    const viewer = BrowserWindow.getAllWindows()[0]
    viewer.setMinimumSize(320,360)
    viewer.setSize(w,h)
  },[w,h])
  const find = s=>page.locator(s)
  const click = name=>page.getByRole('button',{name,exact:true}).click()
  await find('.task').first().waitFor()
  await resize(1080,860)
  await page.emulateMedia({colorScheme:'dark'})
  await click('Codex')
  await page.getByPlaceholder('Absolute project path').fill('/workspace/design-system')
  await find('.prompt-box').fill('Check the navigation for keyboard accessibility and suggest fixes.')
  await click('Codex model')
  await click('GPT 6.1 Sol')
  await click('Codex reasoning effort')
  await click('High')
  await shot('compose')
  await click('Edit in worktree')
  assert.equal(await find('.compose .segment[aria-pressed=true]').last().innerText(),'Edit in worktree')
  const task = find('.task[data-run-id="'+review.id+'"]')
  if (!await task.isVisible()) await find('.conversation-group').filter({has:task}).locator('summary').first().click()
  await task.click()
  await find('#timeline table').waitFor()
  assert.equal(await find('#timeline tbody tr').count(),4)
  assert.equal(await find('#timeline tbody td strong').first().innerText(),'S05')
  await shot('chat-dark')
  await click('Codex model')
  await find('.choice-menu:popover-open .choice').last().waitFor()
  await shot('menu')
  await page.keyboard.press('Escape')
  await click('Codex reasoning effort')
  assert.match(await find('.choice-menu:popover-open .choice[aria-pressed=true]').innerText(),/High/)
  await shot('effort')
  await click('Persistent')
  await click('Viewer preferences')
  await shot('settings')
  await page.keyboard.press('Escape')
  await page.emulateMedia({colorScheme:'light'})
  await shot('chat-light')
  await resize(380,510)
  await page.waitForFunction(()=>innerWidth===380)
  await find('#timeline table').evaluate(t=>t.scrollIntoView({block:'start'}))
  await shot('compact')
  await click('Codex model')
  const bounds = await find('.choice-menu:popover-open').boundingBox()
  assert(bounds && bounds.y>=0 && bounds.y+bounds.height<=510 && bounds.x>=0 && bounds.x+bounds.width<=380)
  await shot('compact-menu')
  await page.keyboard.type('mini')
  await page.keyboard.press('Enter')
  assert.equal(await find('#respond .picker-button').first().innerText(),'GPT 5.4 Mini')
  for (const selector of ['#timeline','#respond','.composer-tools']) {
    assert(await find(selector).evaluate(n=>n.scrollWidth<=n.clientWidth),selector)
  }
  assert.deepEqual(errors,[])
  console.log('Table, themes, model search, persistent effort, preferences and compact layout passed')
} finally {
  await app?.close()
  fixture.store.close()
  rmSync(tmp,{recursive:true,force:true,maxRetries:5})
}
