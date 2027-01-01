import { api, button, el, field, logo, note, project, providers, row, segments, settings, shortcut, submission, errorText } from './ui.mjs'
import { runtimeName, dateLabel, basename } from './conversation-model.mjs'
import { formatReply } from './reply-format.mjs'
import { safeDisplay } from './window-policy.mjs'

function result(title, meta, open, runtime) {
  const item = button('',open,'result-item')
  item.append(runtime ? logo(runtime) : el('span','debate-dot','⇄'),el('div','truncate',el('strong','',title),note(meta)),el('span','arrow','›'))
  return item
}
function reply(name, text, runtime) {
  const article = el('article','answer')
  const heading = el('strong','agent',runtime ? logo(runtime) : null,name)
  const formatted = el('div','formatted')
  formatReply(formatted,safeDisplay(text))
  article.append(heading,formatted)
  return article
}

export function chats(root, openRun, readOnly) {
  let runtime = 'claude', epoch = 0
  const input = field('Search chat titles')
  input.maxLength = 300
  const folder = project()
  const list = el('div','result-list')
  function reset() {
    ++epoch
    list.replaceChildren(note('Search by title or choose an exact project folder. Gemini uses Antigravity.'))
  }
  reset()
  const selector = providers(runtime,v=>{ runtime=v; reset() })
  const native = el('div','form-stack',selector,row(input,button('Search',()=>search(),'primary','search')),
    el('details','options',el('summary','','Filter by project'),folder.node),list)
  const view = el('div','native-detail')
  view.hidden = true
  root.append(native,view)
  folder.node.addEventListener('input',reset)
  input.oninput = reset
  input.onkeydown = e => { if (e.key === 'Enter') native.querySelector('.primary').click() }
  async function search(offset=0) {
    const token = ++epoch
    const query = input.value.trim()
    if (!offset) list.replaceChildren()
    if (!query && !folder.value) { reset(); return }
    const loading = note('Searching '+runtimeName(runtime)+'…')
    list.append(loading)
    const data = await api.action('search',{runtime,offset,...(query?{query}:{}),...(folder.value?{cwd:folder.value}:{})})
      .catch(e=>{ if (epoch===token) loading.textContent=errorText(e) })
    if (epoch !== token || !data) return
    loading.remove()
    list.querySelector('.more')?.remove()
    for (const item of data.conversations) {
      const meta = [item.reasoningEffort && item.reasoningEffort+' effort',item.cwd,dateLabel(item.updatedAt)].filter(Boolean).join(' · ')
      const b = result(item.title || 'Untitled chat',meta,()=>inspect(item),runtime)
      b.title=meta
      list.append(b)
    }
    if (!list.children.length) list.append(note('No matching chats on this page.'))
    if (data.nextOffset != null) list.append(button('Load more',()=>search(data.nextOffset),'link more'))
  }
  async function inspect(item) {
    const token = ++epoch
    native.hidden = true
    view.hidden = false
    const { nativeId,cwd,title,conversationId,runId,mode,busy } = item
    const target = {runtime,nativeId,cwd}
    const history = el('div','history')
    const info = note(cwd)
    const footer = el('div','native-actions')
    view.replaceChildren(button('Search results',()=>{ ++epoch; native.hidden=false; view.hidden=true; view.replaceChildren() },'link','back'),
      el('h2','agent',logo(runtime),title || 'Untitled chat'),info,history,footer)
    async function load(cursor) {
      const waiting = note('Loading messages…')
      history.prepend(waiting)
      const page = await api.action('read',{...target,...(cursor?{cursor}:{})}).catch(e=>{waiting.textContent=errorText(e)})
      if (token !== epoch || !page) return false
      waiting.remove()
      history.querySelector('.more')?.remove()
      const effort = page.reasoningEffort || item.reasoningEffort
      info.textContent = safeDisplay(cwd + (effort ? ' · '+effort+' effort' : ''))
      const nodes = page.messages.map(m=>reply(m.role === 'user' ? 'You' : runtimeName(runtime),
        m.text + (m.truncated ? '\n[truncated]' : ''),m.role === 'user' ? null : runtime))
      if (page.nextCursor) nodes.unshift(button('Earlier messages',()=>load(page.nextCursor),'link more'))
      if (!nodes.length && !cursor) nodes.push(note('No saved messages.'))
      history.prepend(...nodes)
      if (!cursor) history.scrollTop = history.scrollHeight
      return true
    }
    if (runId) footer.append(button('Open linked task',()=>openRun(runId),'outline'))
    if (busy) footer.append(note('A linked task is running. Wait for it to finish.'))
    if (!await load() || busy) return
    if (readOnly) { footer.append(note('This history is read-only. Use a separate window for new work.')); return }
    const text = field('Continue this conversation…',true)
    const choice = settings(runtime,conversationId?'Saved settings':'Default model')
    const submit = submission()
    let working = false
    async function start(fork) {
      if (working) return
      if (!text.value.trim()) throw new Error('Enter a message first.')
      working = true
      try {
        const action = conversationId ? fork ? 'fork' : 'follow' : 'native'
        const args = conversationId ? fork ? {sourceConversationId:conversationId} : {conversationId} :
          {...target,action:fork?'fork':'resume'}
        const result = await submit(action,{...args,prompt:text.value,...choice.value})
        if (token === epoch && view.isConnected) openRun(result.runId)
      } finally { working=false }
    }
    const resume = button('Resume',()=>start(false),'primary')
    const actions = row()
    if (runtime !== 'antigravity') actions.append(button('Fork',()=>start(true),'outline'))
    actions.append(resume)
    shortcut(text,resume)
    footer.append(note((mode === 'write' ? 'Linked chat has edit access.' : 'Review access.')+' Keep the native app idle. Resume adds to the original chat.'),
      text,choice.node,actions)
    history.scrollTop = history.scrollHeight
  }
}

export async function debates(root, create, open) {
  root.append(el('div','spread',note('Independent reviews and a final recommendation.'),button('New debate',create,'primary','plus')))
  const list = el('div','result-list',note('Loading debates…'))
  root.append(list)
  const data = await api.action('debates')
  list.replaceChildren()
  if (!data.length) list.append(note('No debates yet. Choose two or three reviewers to compare their answers.'))
  for (const d of data) list.append(result(d.topic,[basename(d.cwd),status(d.status),d.completedRuns+' / '+d.totalRuns+' runs',dateLabel(d.createdAt)].join(' · '),()=>open(d.debateId)))
}

const status = s => ({succeeded:'Complete',running:'Running',needs_input:'Needs input',failed:'Failed',stopping:'Stopping',cancelled:'Cancelled',queued:'Queued',unknown:'Unverified'})[s] || s
export function discussion(root, id, back, openRun) {
  let current, selected, timer, last, serial = 0
  const nav = row(button('All debates',back,'link','back'))
  const title = el('h2','')
  const summary = note('Loading debate…')
  const tabs = el('div','segments')
  const body = el('div','discussion')
  const error = el('div','problem')
  const refresh = button('Refresh',()=>load(false),'link')
  const stop = button('Stop debate',()=>load(true),'outline danger')
  stop.hidden = true
  nav.append(refresh,stop)
  root.append(nav,title,summary,error,tabs,body)
  function paint() {
    const d = current
    const latest = d.turns.at(-1)?.round ?? 1
    const round = selected || latest
    const key = JSON.stringify([d,round])
    if (key === last) return
    last = key
    title.textContent = safeDisplay(d.topic)
    summary.textContent = status(d.status)+' · '+d.completedRuns+' of '+d.totalRuns+' runs · '+safeDisplay(d.cwd)
    stop.hidden = !['running','needs_input'].includes(d.status)
    error.textContent = d.errorCode && d.status !== 'cancelled' ? safeDisplay(d.errorCode.replaceAll('_',' ')) : ''
    const labels = ['Independent','Critique','Rebuttal'].slice(0,d.rounds).concat('Decision')
    tabs.replaceChildren(...labels.slice(0,latest).map((name,i)=>{
      const b = button(name,()=>{selected = i+1 === latest ? 0 : i+1; paint()},'segment')
      b.setAttribute('aria-pressed',String(round===i+1))
      return b
    }))
    const turns = d.turns.filter(t => t.round === round)
    body.replaceChildren()
    if (!turns.length) body.append(note(d.errorCode || 'Preparing reviewers…'))
    for (const t of turns) {
      const item = reply(runtimeName(t.runtime),t.answer || t.errorCode || t.activity || status(t.status),t.runtime)
      item.firstChild.append(note([t.model,t.effort,status(t.status)].join(' · ')))
      const actions = row(button(t.status === 'needs_input' ? 'Review request' : t.steeringOpen ? 'Guide reviewer' : 'Open run',()=>openRun(t.runId),'link'))
      if (t.answer) actions.append(button(t.role === 'synthesis' ? 'Copy recommendation' : 'Copy answer',async b=>{
        await api.copy(t.answer); b.textContent='Copied'
      },'link'))
      item.append(actions)
      body.append(item)
    }
  }
  async function load(cancel) {
    clearTimeout(timer)
    const ticket = ++serial
    try {
      const d = await api.action(cancel?'stopDebate':'showDebate',{debateId:id})
      if (ticket !== serial || !root.isConnected) return
      if (d) current=d
      if (current) {error.textContent=''; paint()}
    } catch (e) { if (ticket === serial) error.textContent=errorText(e) }
    if (ticket === serial && root.isConnected && ['running','stopping','needs_input'].includes(current?.status))
      timer = setTimeout(()=>{ if (root.isConnected) load(false) },2200)
  }
  load(false)
}
