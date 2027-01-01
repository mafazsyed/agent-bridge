import { $, api, agents, button, el, errorText, field, label, logo, note, project, providers, row, segments, settings, sheet, shortcut, submission } from './ui.mjs'
import { runtimeName } from './conversation-model.mjs'

function timeoutInput(defaultSeconds) {
  const input = field(defaultSeconds ? String(defaultSeconds) : 'Automatic')
  input.type='number'
  input.min='10'
  input.max=defaultSeconds ? '1800' : '86400'
  return {node:label('Time limit in seconds',input), get value() {
    if (!input.checkValidity()) throw new Error('Choose a time limit between ' + input.min + ' and ' + input.max + ' seconds.')
    return input.value ? {timeoutSeconds:Number(input.value)} : {}
  }}
}

export function compose(root, debate, done, folder = '') {
  const send = submission()
  const path = project(folder)
  const prompt = field(debate ? 'What decision should the reviewers examine?' : 'What would you like the agent to do?',true)
  prompt.classList.add('prompt-box')
  if (debate) prompt.maxLength = 4000
  let runtime = 'claude', write = false, rounds = 2
  const reviewers = ['claude','codex']
  const choices = Object.fromEntries(agents.map(r => [r,settings(r)]))
  const model = el('div','model-area',choices[runtime].node)
  const timeout = timeoutInput(debate ? 300 : undefined)
  const start = button('', async () => {
    if (!path.value || !prompt.value.trim()) throw new Error('Choose a project and enter a ' + (debate ? 'question.' : 'task.'))
    if (debate && reviewers.length < 2) throw new Error('Choose at least two reviewers.')
    const base = {cwd:path.value,...timeout.value}
    const result = await send(debate ? 'debate' : 'start', debate ?
      {...base,topic:prompt.value,rounds,synthesizer:{runtime:judge.value,...choices[judge.value].value},participants:reviewers.map(runtime => ({runtime,...choices[runtime].value}))} :
      {...base,runtime,prompt:prompt.value,mode:write?'write':'review',...(write ? {baseRef:'HEAD'} : {}),...choices[runtime].value})
    if (start.isConnected) done(result)
  },'primary','send')
  shortcut(prompt,start)
  const editor = el('div','compose')
  const runInfo = note('')
  const judge = el('select','control')
  judge.setAttribute('aria-label','Final recommendation by')
  const access = note('Review reads project files. Your configured integrations still apply.')
  if (!debate) {
    const agent = providers(runtime,r => {
      runtime = r
      model.replaceChildren(choices[r].node)
      agentHint.textContent = r === 'antigravity' ? 'Gemini uses the Antigravity CLI.' : ''
    })
    const agentHint = note('')
    const mode = segments([['review','Review'],['write','Edit in worktree']],'review',value => {
      write = value === 'write'
      access.textContent = write ? 'Edits start in a separate Git worktree at HEAD. Uncommitted changes stay in the original folder.' :
        'Review reads project files. Your configured integrations still apply.'
    })
    editor.append(agent,agentHint,model,label('Project',path.node),label('Instructions',prompt),mode,access)
    start.append('Start task')
  } else {
    const people = el('div','reviewers')
    const update = () => {
      const count = reviewers.length * rounds + 1
      const previous = judge.value
      judge.replaceChildren(...reviewers.map(r=>new Option(runtimeName(r),r)))
      if (reviewers.includes(previous)) judge.value=previous
      judge.disabled=reviewers.length<2
      runInfo.textContent = reviewers.length < 2 ? 'Choose at least two reviewers.' : count + ' runs in total'
      start.textContent = 'Start debate'
    }
    for (const r of agents) {
      const check = el('input')
      check.type = 'checkbox'
      check.checked = reviewers.includes(r)
      const entry = el('div','reviewer',el('label','agent',check,logo(r),runtimeName(r)),choices[r].node)
      choices[r].node.hidden = !check.checked
      check.onchange = () => {
        if (check.checked) reviewers.push(r)
        else reviewers.splice(reviewers.indexOf(r),1)
        choices[r].node.hidden = !check.checked
        update()
      }
      people.append(entry)
    }
    const phases = segments([['1','1 · Independent'],['2','2 · Critique'],['3','3 · Rebuttal']],'2',n => { rounds = Number(n); update() })
    update()
    editor.append(label('Project',path.node),label('Question',prompt),el('div','caption','Reviewers'),people,el('div','caption','Rounds'),phases,
      el('div','spread final-review',el('label','row','Final recommendation by',judge),runInfo),
      note('Reviewers can read this project and see each other’s answers. Each run uses your allowance.'))
  }
  const advanced = el('details','options',el('summary','','Time limit'),timeout.node,
    note(debate ? 'Each run defaults to 300 seconds, including persistent effort.' : 'Defaults to 30 minutes, or 24 hours with Codex persistent effort.'))
  editor.append(advanced,el('div','submit',start))
  root.append(editor)
}

async function pending({run,conversation,controls}, updated) {
  const panel = sheet('Review request',note('Loading request…'))
  const loading = panel.firstChild
  const items = await api.action('pending',{runId:run.id}).catch(e=>{
    if (panel.open && panel.firstChild===loading) sheet('Review request',el('div','problem',errorText(e)))
  })
  if (!items || !panel.open || panel.firstChild!==loading) return
  const p = items[0]
  if (!p) { panel.close(); updated(); return }
  const access = controls.scope === 'host' ? 'Host access' : conversation.mode === 'write' ? 'Edit access' : 'Review'
  const body = el('div','form-stack',el('strong','agent',logo(conversation.runtime),runtimeName(conversation.runtime)+' · '+access),
    note(conversation.cwd),el('strong','',p.tool),note(p.reason))
  const answers = []
  const questions = ['AskUserQuestion','codex.userInput','antigravity.userInput'].includes(p.tool) || p.tool?.endsWith('.mcpElicitation')
  if (p.tooLarge) body.append(note('Request exceeds the preview limit. Inspect it in the original host before allowing.'))
  else {
    // Show the complete request as inert JSON. Make directional overrides visible.
    const raw = JSON.stringify(p.input,null,2).replace(/[\u202a-\u202e\u2066-\u2069]/g, c => '\\u'+c.charCodeAt(0).toString(16))
    body.append(el('pre','request',raw))
    if (p.input?.mode === 'url') body.append(note('Complete sign-in in your browser first. Never paste credentials here.'))
    if (questions && Array.isArray(p.input?.questions)) for (const q of p.input.questions) {
      const input = field('Answer',true)
      answers.push([q.question,input])
      body.append(label(q.question,input))
      if (Array.isArray(q.options)) {
        const options = row()
        for (const o of q.options) options.append(button(o.label || o.name || o.id,()=>{
          input.value = p.tool === 'antigravity.userInput' ? o.id : o.label || o.id
        },'outline'))
        body.append(options)
      }
    }
  }
  let saving = false
  const decide = async decision => {
    if (saving) return
    saving = true
    try {
      const data = { runId:run.id, id:p.id, decision }
      if (decision === 'allow' && answers.length) data.answers = Object.fromEntries(answers.map(([key,field]) => [key,field.value]))
      await api.action('answer',data)
      panel.close()
      updated()
    } finally { saving = false }
  }
  const actions = row(button('Deny',()=>decide('deny'),'outline'))
  if (!p.tooLarge) actions.append(button(answers.length ? 'Send answers' : 'Allow once',()=>decide('allow'),'primary'))
  sheet(items.length > 1 ? 'Review request · 1 of '+items.length : 'Review request',body,actions)
}

// Keep input mounted while the timeline refreshes. Never redirect a draft to a different run.
export function respond(detail, disabled, open, debate, refresh) {
  const dock = $('respond')
  const {run,conversation:c,controls:x} = detail
  const key = JSON.stringify([run.id,run.status,run.cancelRequested,{...x,steeringStatus:undefined},disabled])
  if (dock.dataset.key === key) {
    const status = dock.querySelector('.guidance')
    if (status && x.steeringStatus) status.textContent='Guidance · '+x.steeringStatus
    return
  }
  dock.dataset.key = key
  const draft = dock.dataset.run === run.id ? dock.querySelector('textarea')?.value : ''
  dock.dataset.run = run.id
  dock.replaceChildren()
  dock.hidden = disabled
  if (disabled) return
  if (x.debateId) dock.append(button('View debate',()=>debate(x.debateId),'link'))
  if (run.cancelRequested) return
  if (run.status === 'needs_input') {
    dock.append(button('Review request',()=>pending(detail,refresh),'primary'))
    return
  }
  if (x.scope === 'host' || x.customPermissions || (x.folders && x.folders !== '[]')) {
    dock.append(note('Custom access · Continue in the host that started this task.'))
    return
  }
  const steering = run.status === 'running' && x.steeringOpen
  if (!steering && run.status !== 'succeeded' && run.status !== 'failed') {
    dock.hidden = !x.debateId
    return
  }
  if (x.debateId && !steering) return
  const send = submission()
  const text = field(steering ? 'Guide the running agent…' : 'Send a follow-up…',true)
  text.value = draft || ''
  const options = settings(c.runtime,'Saved settings')
  const meta = note(steering && x.steeringStatus ? 'Guidance · '+x.steeringStatus :
    steering ? 'Applies to this run' : (c.mode === 'write' ? 'Edit access' : 'Review') + ' · '+c.cwd)
  if (steering) meta.classList.add('guidance')
  let sending = false
  const deliver = async fork => {
    if (sending) return
    if (!text.value.trim()) throw new Error('Enter a message first.')
    const action = steering ? 'steer' : fork ? 'fork' : 'follow'
    const target = steering ? {runId:run.id} : fork ? {sourceConversationId:c.id} : {conversationId:c.id}
    sending = true
    text.readOnly = true
    let result
    try { result = await send(action,{...target,prompt:text.value,...(steering ? {} : options.value)}) }
    finally { sending=false; text.readOnly=false }
    if (dock.dataset.run !== run.id || !text.isConnected) return
    if (steering) { text.value=''; meta.textContent='Guidance · '+result.status; refresh() }
    else open(result.runId)
  }
  const go = button(steering?'Guide':'Send',()=>deliver(false),'primary','send')
  const controls = row()
  if (!steering && c.runtime !== 'antigravity') controls.append(button('Fork',()=>deliver(true),'outline'))
  controls.append(go)
  shortcut(text,go)
  dock.append(meta,text)
  if (!steering) dock.append(options.node)
  dock.append(controls)
}
