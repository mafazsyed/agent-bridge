import { expect, mock, test } from 'claude-code/testing'

const plugin = 'agent-bridge-debate'
const command = { command: 'debate', args: 'Where do retries belong?', origin: {kind:'composer'}, presentation:{ isFullscreen:true, columns:140 } } as const
const target = { plugin, requestId: plugin, component:'Pane', props: { title:'Debate', isFocused:true, bodyColumns:46, placement:'dock', scroll:{offset:0, bodyRows:35}, view:{} } } as const
const row = { debateId:'test-id', topic:command.args, status:'running', completedRuns:0, totalRuns:5, rounds:2, turns:[] }
const response = (value: unknown) => ({ value:{ content:[{ type:'text' as const, text:JSON.stringify({result:value}) }], isError:false } })

for (const surface of ['terminal', 'desktop', 'vscode'] as const) {
  test('preview, submit, refresh and cancel on ' + surface, async ($, on) => {
    const clock = mock.clock(on)
    const calls: string[] = []
    on('session.cwd', () => ({value:'/project'}))
    on('ui.open', () => ({value:{isPlaced:true}}))
    on('mcp.call', (_, e) => {
      expect(e.server).toBe('agent-bridge')
      calls.push(e.tool)
      if (e.tool === 'start_debate') {
        expect(e.args).toMatchObject({cwd:'/project', topic:command.args, participants:[{runtime:'claude'},{runtime:'codex'}],rounds:2})
        return response(row)
      }
      if (e.tool === 'get_debate') return response({...row, turns:[
        {role:'A',round:1,runId:'a',runtime:'codex',model:'test',effort:'low',status:'succeeded',answer:'Evidence'},
        {role:'B',round:1,runId:'b',runtime:'claude',model:'test',effort:'low',status:'running',steeringOpen:true}
      ]})
      if (e.tool === 'steer_run') {
        expect(e.args).toMatchObject({runId:'b',prompt:'Inspect retry caps'})
        return response({status:'pending'})
      }
      expect(e.tool).toBe('cancel_debate')
      return response({...row,status:'cancelled'})
    })
    await $.command.run(command)
    const ui = await $.ui.mount({...target,surface})
    expect(calls).toHaveLength(0)
    await ui.press({key:'antigravity'})
    expect(await ui.find({key:'start',text:/7 runs/})).toBeDefined()
    await ui.press({key:'antigravity'})
    await ui.press({key:'start'})
    await clock.advance(2100)
    expect(await ui.find({type:'Text',text:'Evidence'})).toBeDefined()
    await ui.input({key:'steer-b',text:'Inspect retry caps'})
    await ui.press({key:'stop'})
    await clock.advance(3000)
    expect(calls).toEqual(['start_debate','get_debate','steer_run','get_debate','cancel_debate'])
    expect(await ui.find({key:'stop'})).toBeUndefined()
  })
}

test('reopen a completed debate and read prior rounds without a new run', async ($, on) => {
  on('session.cwd', () => ({value:'/project'}))
  on('ui.open', () => ({value:{isPlaced:true}}))
  on('mcp.call', (_, e) => {
    if (e.tool === 'list_debates') return response([row])
    expect(e.tool).toBe('get_debate')
    return response({...row, status:'succeeded', turns:[1,2,3].map(round => ({
      round,role:round === 3 ? 'synthesis' : 'A',runId:String(round),runtime:'claude',model:'test',effort:'high',status:'succeeded',answer:'Answer '+round
    }))})
  })
  await $.command.run({...command,args:''})
  const ui = await $.ui.mount({...target,surface:'terminal'})
  await ui.press({key:row.debateId})
  expect(await ui.find({type:'Text',text:'Answer 3'})).toBeDefined()
  expect(await ui.find({key:'copy-answer'})).toBeDefined()
  await ui.press({key:'stage-2'})
  expect(await ui.find({type:'Text',text:'Answer 2'})).toBeDefined()
  await ui.press({key:'stage-1'})
  expect(await ui.find({type:'Text',text:'Answer 1'})).toBeDefined()
  await ui.press({key:'stage-3'})
  expect(await ui.find({type:'Text',text:'Answer 3'})).toBeDefined()
})

test('an uncertain start retries the identical submission and accepts structured MCP results', async ($, on) => {
  on('session.cwd', () => ({value:'/project'}))
  on('ui.open', () => ({value:{isPlaced:true}}))
  const submissions: unknown[] = []
  on('mcp.call', (_, e) => {
    expect(e.tool).toBe('start_debate')
    submissions.push(e.args)
    if (submissions.length === 1) return {value:{content:[{type:'text' as const, text:'{"message":"Connection lost"}'}], isError:true}}
    return {value:{content:[], structuredContent:{result:{...row, status:'succeeded'}}, isError:false}}
  })
  await $.command.run(command)
  const ui = await $.ui.mount({...target,surface:'terminal'})
  await ui.press({key:'start'})
  expect(await ui.find({key:'start',text:'Retry same request'})).toBeDefined()
  await ui.press({key:'antigravity'})
  await ui.press({key:'start'})
  expect(submissions).toHaveLength(2)
  expect(submissions[1]).toEqual(submissions[0])
  expect(await ui.find({key:'start'})).toBeUndefined()
})

for (const surface of ['terminal', 'desktop', 'vscode'] as const) {
  test('customize three reviewers independently on ' + surface, async ($, on) => {
    on('session.cwd', () => ({value:'/project'}))
    on('ui.open', () => ({value:{isPlaced:true}}))
    const queried: string[] = []
    let participants: unknown
    on('mcp.call', (_, e) => {
      if (e.tool === 'list_models') {
        const runtime = String(e.args?.runtime)
        queried.push(runtime)
        return response({models:[
          {value:runtime, displayName:'Model A', resolvedModel:'version-1',
            supportedEffortLevels: runtime === 'codex' ? ['low','persistent'] : ['low','high']},
          {value:'fixed', displayName:'Fixed', supportsEffort:false, supportedEffortLevels:['high']}
        ]})
      }
      expect(e.tool).toBe('start_debate')
      participants = e.args?.participants
      return response({...row, status:'succeeded'})
    })
    await $.command.run(command)
    const ui = await $.ui.mount({...target,surface})
    await ui.press({key:'antigravity'})
    for (const runtime of ['claude','codex','antigravity']) {
      await ui.press({key:'edit-' + runtime})
      expect(await ui.find({key:'start'})).toBeUndefined()
      await ui.select({key:'model',value:runtime})
      await ui.select({key:'effort-' + runtime, value: runtime === 'codex' ? 'persistent' : 'high'})
      if (runtime === 'codex') expect(await ui.find({type:'Text',text:/five-minute/})).toBeDefined()
      if (runtime === 'antigravity') {
        await ui.select({key:'model',value:'fixed'})
        expect(await ui.find({key:'effort-fixed'})).toBeUndefined()
        expect(await ui.find({type:'Text',text:/no effort control/})).toBeDefined()
      }
      await ui.press({key:'save'})
    }
    await ui.press({key:'start'})
    expect(queried).toEqual(['claude','codex','antigravity'])
    expect(participants).toEqual([
      {runtime:'claude',model:'claude',effort:'high'},
      {runtime:'codex',model:'codex',effort:'persistent'},
      {runtime:'antigravity',model:'fixed'}
    ])
  })
}

test('refresh handles lost access, cancelled edits preserve choices, and reset restores defaults', async ($, on) => {
  on('session.cwd', () => ({value:'/project'}))
  on('ui.open', () => ({value:{isPlaced:true}}))
  let probe = 0
  let participants: unknown
  on('mcp.call', (_, e) => {
    if (e.tool === 'list_models') {
      probe++
      if (probe === 1) return {value:{content:[{type:'text' as const,text:'{"message":"Sign in first"}'}],isError:true}}
      return response({models:[{value:'alias',displayName:'Special',supportedEffortLevels:probe >= 4 ? ['low'] : ['high']}]})
    }
    participants = e.args?.participants
    return response({...row,status:'succeeded'})
  })
  await $.command.run(command)
  const ui = await $.ui.mount({...target,surface:'terminal'})
  await ui.press({key:'edit-claude'})
  expect(await ui.find({key:'save'})).toBeUndefined()
  expect(await ui.find({type:'Text',text:/Sign in first/})).toBeDefined()
  await ui.press({key:'refresh-models'})
  await ui.select({key:'model',value:'alias'})
  await ui.select({key:'effort-alias',value:'high'})
  await ui.press({key:'save'})
  await ui.press({key:'edit-claude'})
  await ui.press({key:'reset-model'})
  await ui.press({key:'cancel-edit'})
  expect(await ui.find({key:'edit-claude',text:/Special · high/})).toBeDefined()
  await ui.press({key:'edit-claude'})
  expect(await ui.find({key:'save'})).toBeUndefined()
  await ui.press({key:'reset-model'})
  await ui.press({key:'save'})
  await ui.press({key:'start'})
  expect(participants).toEqual([{runtime:'claude'},{runtime:'codex'}])
})

test('a narrow terminal opens the full pane and a deselected reviewer is omitted', async ($, on) => {
  let placement: unknown
  let participants: unknown
  on('session.cwd', () => ({value:'/project'}))
  on('ui.open', (_, e) => { placement = e.placement; return {value:{isPlaced:true}} })
  on('mcp.call', (_, e) => {
    if (e.tool === 'list_models') return response({models:[{value:'small',displayName:'Small',supportedEffortLevels:null}]})
    participants = e.args?.participants
    return response({...row,status:'succeeded'})
  })
  await $.command.run({...command,presentation:{isFullscreen:true,columns:97}})
  expect(placement).toBe('full')
  const ui = await $.ui.mount({...target,surface:'terminal',props:{...target.props,bodyColumns:36}})
  await ui.press({key:'edit-codex'})
  await ui.select({key:'model',value:'small'})
  expect(await ui.find({key:'effort-small'})).toBeUndefined()
  await ui.press({key:'save'})
  await ui.press({key:'codex'})
  expect(await ui.find({key:'start'})).toBeUndefined()
  await ui.press({key:'antigravity'})
  await ui.press({key:'start'})
  expect(participants).toEqual([{runtime:'claude'},{runtime:'antigravity'}])
})
