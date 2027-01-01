// Exercise an actual MCP client and the Electron single-instance handoff.
import { _electron as electron } from 'playwright-core'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import assert from 'node:assert/strict'
import { createFixture } from './fixtures.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const home = mkdtempSync(join(tmpdir(),'agentbridge-dashboard-'))
const state = join(home,'state')
const fixture = createFixture(state)
const topic = 'Should we simplify the project switcher?'
const debate = fixture.store.createDebate('example','example',{topic,cwd:home,rounds:1,
  participants:[{runtime:'claude'},{runtime:'codex'}]})
const a = fixture.add('claude','Review A','running')
const b = fixture.add('codex','Review B','running')
const attach = fixture.store.db.prepare('INSERT INTO debate_turns (debate_id,round,seat,run_id) VALUES (?,1,?,?)')
attach.run(debate.id,0,a.id)
attach.run(debate.id,1,b.id)
fixture.store.appendEvent(b.id,'activity',{tool:'commandExecution',kind:'test'})
const packaged = process.env.AGENT_BRIDGE_TEST_ELECTRON
const env = {...process.env, AGENT_BRIDGE_HOME:state, AGENT_BRIDGE_VIEWER_PROFILE:join(home,'profile')}
delete env.ELECTRON_RUN_AS_NODE
delete env.AGENT_BRIDGE_DESKTOP_PATH
if (packaged) env.AGENT_BRIDGE_DESKTOP_PATH=packaged
const client = new Client({name:'dashboard-test',version:'1'})
let app
try {
  app = await electron.launch({executablePath:packaged || createRequire(import.meta.url)('electron'),
    args:packaged?[]:[here], env})
  const popup = await app.firstWindow()
  popup.setDefaultTimeout(7000)
  await popup.locator('.task').first().waitFor()
  const compact = process.platform !== 'linux'
  if (compact) assert.equal(await popup.locator('#nav').isVisible(),false)
  const group = popup.locator('.debate-group')
  assert.equal(await group.count(),1)
  await group.locator('summary').click()
  await group.getByText('Codex · Running tests',{exact:true}).waitFor()
  assert.equal(await popup.locator('.task').count(),4)
  if (process.env.AGENT_BRIDGE_SCREENSHOT_DIR)
    await popup.screenshot({path:join(process.env.AGENT_BRIDGE_SCREENSHOT_DIR,'grouped.png'),animations:'disabled'})
  fixture.store.requestPermission(b.id,b.token,'Bash',{command:'npm test'},'Run unit tests.')
  await group.getByText('Codex · Review request',{exact:true}).waitFor()
  assert.equal(await group.getAttribute('open'),'')
  await client.connect(new StdioClientTransport({command:process.execPath,args:[join(here,'../dist/cli.js'),'mcp'],env}))
  const open = async args=>{
    const result = await client.callTool({name:'open_dashboard',arguments:args})
    assert.equal(result.structuredContent?.result?.requested,true,JSON.stringify(result.content))
  }
  const scope = name=>popup.locator('[data-scope="'+name+'"][aria-pressed="true"]').waitFor()
  await open({view:'attention'})
  await scope('attention')
  assert.equal(await group.count(),1)
  assert.equal(await popup.locator('.task').count(),1)
  await open({view:'active'})
  await scope('active')
  assert.equal(await group.count(),1)
  assert.equal(await popup.locator('.task').count(),2)
  await open({runId:fixture.second.id})
  await popup.locator('#respond').getByText('Review request').waitFor()
  await open({})
  await scope('all')
  assert.equal(await popup.locator('.task').count(),4)
  assert.equal(fixture.store.pendingPermissions(fixture.second.id).length,1)
  const next = compact ? app.waitForEvent('window',{timeout:8000}) : Promise.resolve(popup)
  await open({view:'window'})
  const full = await next
  await full.locator('#nav').waitFor({timeout:8000})
  await full.locator('#preferences-toggle').click()
  const enabled = await full.locator('#shortcut').isChecked()
  if (enabled) {
    await full.locator('#shortcut').uncheck()
    await full.waitForFunction(async()=>!(await window.bridgeViewer.overview()).settings.shortcut)
    assert.equal(await app.evaluate(({globalShortcut})=>globalShortcut.isRegistered('Control+Alt+B')),false)
    await full.locator('#shortcut').check()
    await full.waitForFunction(async()=>(await window.bridgeViewer.overview()).settings.shortcut)
    assert.equal(await app.evaluate(({globalShortcut})=>globalShortcut.isRegistered('Control+Alt+B')),true)
    console.log('Global shortcut released and registered.')
  } else console.log('Shortcut unavailable on this host.')
  await full.locator('#preferences-toggle').click()
  await open({debateId:debate.id})
  await full.locator('#workbench h2').filter({hasText:topic}).waitFor({timeout:9000})
  assert.equal(fixture.store.listRuns().length,7)
  console.log('MCP opened overview, attention, active, run, full window and debate without starting work or approving requests.')
} finally {
  await client.close()
  await app?.close()
  fixture.store.close()
  rmSync(home,{recursive:true,force:true,maxRetries:5})
}
