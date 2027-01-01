import { el, note, logo, button } from './ui.mjs'
import { debateState, isStale } from './window-policy.mjs'
import { runtimeName, runLabel } from './conversation-model.mjs'

export function renderDebates(list, snapshot, scope, filter, expanded, select, open) {
  const hidden = snapshot.settings.presentation
  const runs = new Map(snapshot.runs.map(r=>[r.id,r]))
  let active = 0, shown = 0
  const live = [], recent = []
  for (const debate of snapshot.debates ?? []) {
    const state = debateState(debate)
    if (state.active) active++
    const attention = ['needs_input','failed'].includes(state.status) ||
      debate.turns.some(t=>runs.has(t.id) && isStale(runs.get(t.id)))
    if ((scope==='active' && !state.active) || (scope==='attention' && !attention)) continue
    const title = hidden ? 'Debate hidden' : debate.topic
    if (filter && ![title,...debate.participants.map(runtimeName)].join(' ').toLowerCase().includes(filter)) continue
    const key = 'debate-'+debate.id
    const group = el('details','debate-group')
    group.open = expanded.get(key) ?? false
    const brands = el('span','brands',...debate.participants.map(logo))
    const header = el('summary','',el('span','debate-title',title),
      el('span','debate-meta',brands,'Debate · '+state.label,el('span','task-time',state.done+' / '+state.total)))
    header.dataset.groupKey = key
    header.onclick = ()=>expanded.set(key,!group.open)
    if (attention) header.classList.add('attention')
    group.append(header)
    if (!hidden) {
      const turns = state.active ? debate.turns.filter(t=>t.round===state.round || t.status==='needs_input') : []
      const callbacks = el('div','review-links')
      for (const turn of turns) {
        const status = turn.status === 'needs_input' ? 'Review request' : snapshot.activity?.[turn.id] || runLabel(turn)
        const item = button(runtimeName(turn.runtime)+' · '+status,()=>select(turn.id),'link')
        item.prepend(logo(turn.runtime))
        callbacks.append(item)
      }
      callbacks.append(button(state.status==='succeeded' ? 'View decision' : 'View debate',()=>open(debate.id),'link','debate'))
      group.append(callbacks)
    }
    shown++
    if (state.active) live.push(group)
    else recent.push(group)
  }
  list.prepend(...live)
  list.append(...recent)
  return {active, shown}
}

// A clean Git snapshot is independent of test outcomes. Never infer either from an agent reply.
export function outcome(info) {
  if (!info) return null
  const {files,truncated,checks,tests,pending,limited} = info
  const labels = [], lines = []
  if (files) {
    const count = files.length + (truncated ? '+' : '')
    labels.push(count + (files.length===1 && !truncated ? ' file' : ' files') + ' changed')
    lines.push(note('Uncommitted workspace changes at capture time, including any earlier edits.'))
    if (files.length) lines.push(el('pre','request',files.join('\n')+(truncated?'\n…':'')))
  }
  if (tests.passed) labels.push(tests.passed+' test command'+(tests.passed===1?'':'s')+' passed')
  if (tests.failed) labels.push(tests.failed+' test command'+(tests.failed===1?'':'s')+' failed')
  if (tests.unknown) labels.push(tests.unknown+' unverified')
  if (tests.passed || tests.failed || tests.unknown)
    lines.push(note('Test command counts use recorded exit codes. Missing exit codes are unverified.'))
  if (limited) lines.push(note('Only the latest 500 tool events were checked.'))
  if (checks.length) {
    labels.push(checks.length+' reported check'+(checks.length===1?'':'s'))
    lines.push(el('strong','','Host-reported checks'), ...checks.map(c=>note(c.status.replaceAll('_',' ')+' · '+c.description)))
  }
  if (pending.length) {
    labels.push(pending.length+' open')
    lines.push(el('strong','','Remaining work'),...pending.map(note))
  }
  if (!labels.length) return null
  const summary = el('details','outcome',el('summary','',labels.join(' · ')),...lines)
  summary.dataset.seq='outcome'
  return summary
}
