import { safeDisplay } from './window-policy.mjs'
import { runtimeName } from './conversation-model.mjs'
import { icon } from './icons.mjs'
export const api = window.bridgeViewer
export const $ = id => document.getElementById(id)
export const agents = ['claude', 'codex', 'antigravity']
export function el(tag, cls = '', ...parts) {
  const n = document.createElement(tag)
  if (cls) n.className = cls
  n.append(...parts.filter(p => p != null).map(p => p instanceof Node ? p : safeDisplay(p)))
  return n
}
export const row = (...parts) => el('div','row',...parts)
export const note = text => el('div','note',text)
export const label = (title, input) => el('label','field',el('span','caption',title),input)
export function logo(runtime) {
  const img = el('img','logo')
  img.alt = ''
  img.src = 'assets/' + (runtime === 'antigravity' ? 'gemini' : runtime === 'codex' ? 'codex' : 'claude') + '.svg'
  return img
}
export function errorText(error) {
  return safeDisplay(error.message || error).replace(/^Error invoking remote method .*?: Error: /,'')
}
export function button(title, action, cls = 'subtle', glyph) {
  const b = el('button',cls,glyph ? icon(glyph) : null,title)
  b.type = 'button'
  b.onclick = async () => {
    if (b.disabled) return
    b.disabled = true
    try { await action(b) }
    catch (e) {
      if (!b.isConnected) return
      let n = b.parentElement.querySelector(':scope > .problem')
      if (!n) { n = el('div','problem'); n.role='alert'; b.after(n) }
      n.textContent = errorText(e)
    } finally { b.disabled = false }
  }
  return b
}
export function field(placeholder, multi = false) {
  const t = el(multi ? 'textarea' : 'input','control')
  t.placeholder = placeholder
  t.setAttribute('aria-label',placeholder)
  t.maxLength = multi ? 100000 : 4096
  t.autocomplete = 'off'
  return t
}
export function select(values, name, change) {
  const s = el('select','control')
  s.setAttribute('aria-label',name)
  for (const [value, text] of values) s.add(new Option(safeDisplay(text),value))
  s.onchange = () => change?.(s.value)
  return s
}
export function segments(options, initial, onChange) {
  const group = el('div','segments')
  for (const [value,text,brand] of options) {
    const b = button(text, () => {
      for (const child of group.children) child.setAttribute('aria-pressed', String(child === b))
      onChange(value)
    },'segment')
    if (brand) b.prepend(logo(brand))
    b.setAttribute('aria-pressed',String(value === initial))
    group.append(b)
  }
  return group
}
export const providers = (first, change) => segments(agents.map(r => [r,runtimeName(r),r]),first,change)
export function project(value = '') {
  const box = field('Absolute project path')
  box.setAttribute('list','projects')
  box.value = value
  const browse = button('Browse', async () => {
    const folder = await api.folder()
    if (folder) { box.value = folder; box.dispatchEvent(new Event('input',{bubbles:true})) }
  },'outline','folder')
  return { node:row(box,browse), get value() {return box.value} }
}

// One independent catalogue per reviewer. Loading or refreshing a list never submits a prompt.
export function picker(runtime, defaults = 'Default model') {
  let models, pending
  const wrap = el('div','picker')
  const selectRow = row()
  const model = select([['',defaults]],runtimeName(runtime)+' model',() => renderEffort())
  const trace = note('')
  const effort = select([['','Default effort']],runtimeName(runtime)+' reasoning effort')
  effort.disabled = true
  function renderEffort() {
    const entry = models?.find(m => m.value === model.value)
    const levels = entry?.supportsEffort === false ? [] : entry?.supportedEffortLevels ?? []
    const fallback = !entry ? 'Default effort' : !levels.length ? 'No effort options' :
      'Default' + (entry.defaultEffort ? ' · '+entry.defaultEffort : runtime === 'claude' ? ' · high' : '')
    effort.replaceChildren(new Option(fallback,''))
    for (const level of new Set(levels)) effort.add(new Option(safeDisplay(level),level))
    effort.disabled = !levels.length
    trace.textContent = entry?.resolvedModel && entry.resolvedModel !== entry.value ? entry.resolvedModel : ''
  }
  async function load(force = false) {
    if (pending || (models && !force)) return
    pending = true
    trace.textContent = 'Checking available models…'
    try {
      const list = await api.action('models',{runtime})
      if (!list.length) throw new Error('No models listed. Check your sign-in.')
      const current = model.value, level = effort.value
      if (current && !list.some(m => m.value === current && (!level || m.supportedEffortLevels?.includes(level))))
        throw new Error('Saved selection unavailable. Choose the default and retry.')
      models = list
      model.replaceChildren(new Option(defaults,''))
      for (const entry of models) model.add(new Option(safeDisplay(entry.displayName || entry.value),entry.value))
      model.value = current
      renderEffort()
      effort.value = level
    } catch (e) { trace.textContent = errorText(e) + ' You can still use defaults.' }
    finally { pending = false }
  }
  const refresh = button('Refresh',() => load(true),'link')
  refresh.title = 'Refresh ' + runtimeName(runtime) + ' models'
  selectRow.append(model,effort,refresh)
  wrap.append(selectRow,trace)
  return {node:wrap,load, get value() {
    return {...(model.value ? {model:model.value} : {}), ...(effort.value ? {effort:effort.value} : {})}
  }}
}
export function settings(runtime, defaults) {
  const p = picker(runtime,defaults)
  const box = el('details','options',el('summary','', 'Model & reasoning effort'),p.node)
  box.ontoggle = () => { if (box.open) p.load() }
  return {node:box, get value() {return p.value}}
}
export function submission() {
  let last, requestKey
  return (action, data) => {
    const next = JSON.stringify([action,data])
    if (next !== last) { last = next; requestKey = crypto.randomUUID() }
    return api.action(action,{...data,requestKey})
  }
}
export function shortcut(input,send) {
  input.onkeydown = e => {
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {e.preventDefault(); send.click()}
  }
}
export function sheet(title,...content) {
  const panel = $('sheet')
  const close = button('',() => panel.close(),'icon','close')
  close.setAttribute('aria-label','Close')
  const heading = el('h2','',title)
  heading.id = 'sheet-title'
  panel.replaceChildren(el('header','spread',heading,close), ...content)
  panel.onclose = () => { if (!panel.open) panel.replaceChildren() }
  if (!panel.open) panel.showModal()
  return panel
}
