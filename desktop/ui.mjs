import { safeDisplay } from './window-policy.mjs'
import { modelName, runtimeName } from './conversation-model.mjs'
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
export function segments(options, initial, onChange) {
  const group = el('div','segments')
  for (const [value,text,brand] of options) {
    const b = button(text, () => {
      for (const child of group.children) child.setAttribute('aria-pressed', String(child === b))
      onChange(value)
    },'segment',value === 'review' ? 'review' : value === 'write' ? 'fork' : null)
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

function namedButton(title, cls, ...parts) {
  const b = el('button',cls,...parts)
  b.type = 'button'
  b.title = title
  b.setAttribute('aria-label',title)
  return b
}

// Native popovers handle focus return, outside clicks and Escape. Each picker
// keeps its own choices and fetches the catalogue only when opened.
export function settings(runtime, saved) {
  const provider = runtimeName(runtime)
  const base = saved ?? (runtime === 'claude' ? {model:'claude-opus-5-5',effort:'high'} : {})
  const modelLabel = base.model && base.model !== 'default' ? modelName(base.model) : saved ? 'Saved model' : 'Default model'
  const effortLabel = level => level === 'xhigh' ? 'Extra high' : level[0].toUpperCase()+level.slice(1)
  const baseEffort = base.effort && base.effort !== 'default' ? base.effort : ''
  const inherited = baseEffort ? effortLabel(baseEffort) : saved && !base.effort ? 'Saved effort' : 'Default'
  let models, loading = false, problem = '', model = '', effort = ''
  const wrap = el('div','picker')
  const modelText = el('span','',modelLabel), effortText = el('span','',inherited)
  const search = field('Search models')
  const refresh = namedButton('Refresh models','icon',icon('refresh'))
  const modelMenu = menu('model',logo(runtime),modelText,el('div','menu-search',icon('search'),search,refresh))
  const effortMenu = menu('reasoning effort',icon('effort'),effortText,el('div','menu-heading','Reasoning effort'))
  refresh.onclick = load
  search.oninput = render

  function menu(name, glyph, text, header) {
    const title = provider+' '+name
    const trigger = namedButton(title,'picker-button',glyph,text,icon('down'))
    const items = el('div','menu-items')
    const panel = el('div','choice-menu',header,items)
    panel.popover = 'auto'
    panel.role = 'dialog'
    panel.setAttribute('aria-label',title)
    trigger.popoverTargetElement = panel
    panel.onbeforetoggle = e => {
      if (e.newState !== 'open') return
      search.value = ''
      if (!models && !loading) load()
      render()
    }
    panel.ontoggle = e => {
      if (e.newState === 'open') {
        const active = items.querySelector('[aria-pressed=true]')
        active?.scrollIntoView({block:'nearest'})
        if (header.contains(search)) search.focus()
        else active?.focus()
      }
    }
    panel.onkeydown = e => {
      const choices = [...items.querySelectorAll('button')]
      if (!choices.length) return
      if (e.key === 'Enter' && e.target === search) choices[0].click()
      if (!['ArrowDown','ArrowUp'].includes(e.key)) return
      e.preventDefault()
      const index = choices.indexOf(document.activeElement)
      const next = e.key === 'ArrowDown' ? index+1 : index <= 0 ? choices.length-1 : index-1
      choices[next % choices.length].focus()
    }
    wrap.append(trigger,panel)
    return {trigger,items,panel}
  }
  function option(menu, label, active, choose, hint, tag) {
    const badge = tag ? el('small','choice-tag',tag) : null
    if (badge) badge.setAttribute('aria-hidden','true')
    const b = el('button','choice',el('span','',label),badge,active ? icon('check') : null)
    b.setAttribute('aria-pressed',String(active))
    if (hint) b.title = safeDisplay(hint)
    b.onclick = () => {
      choose()
      menu.panel.hidePopover()
      menu.trigger.focus()
      render()
    }
    menu.items.append(b)
  }
  function render() {
    const selected = models?.find(m=>m.value === model)
    const original = base.model && base.model !== 'default'
      ? models?.find(m=>m.value === base.model || m.resolvedModel === base.model) : null
    const entry = selected ?? original ?? (!saved || base.model === 'default' ? models?.find(m=>m.isDefault) : null)
    modelText.textContent = selected ? safeDisplay(selected.displayName || selected.value) : modelLabel
    effortText.textContent = effort ? effortLabel(effort) : inherited
    for (const [menu, text] of [[modelMenu,modelText],[effortMenu,effortText]]) {
      menu.trigger.title = menu.panel.getAttribute('aria-label')+' · '+text.textContent
      menu.items.replaceChildren()
      if (problem || loading) menu.items.append(note(problem || 'Loading models…'))
    }
    refresh.disabled = loading
    const query = search.value.trim().toLowerCase()
    const reset = saved ? 'Saved model' : 'Default model'
    const tag = saved ? 'Saved' : 'Default'
    if (!original && reset.toLowerCase().includes(query)) option(modelMenu,reset,!model,()=>{ model = ''; effort = '' },modelLabel)
    for (const m of models ?? []) {
      if (![m.displayName,m.value,m.resolvedModel].join(' ').toLowerCase().includes(query)) continue
      const value = m === original ? '' : m.value
      option(modelMenu,m.displayName || m.value,model === value,()=>{
        if (model !== value) effort = ''
        model = value
      },m.resolvedModel || m.value,m === original ? tag : null)
    }
    if (!modelMenu.items.childElementCount) modelMenu.items.append(note('No matching models'))
    const levels = entry?.supportsEffort === false ? [] : entry?.supportedEffortLevels ?? []
    if (!levels.includes(baseEffort)) option(effortMenu,inherited,!effort,()=>{ effort = '' })
    for (const level of new Set(levels)) {
      const value = level === baseEffort ? '' : level
      option(effortMenu,effortLabel(level),effort === value,()=>{ effort = value },null,!value ? tag : null)
    }
    if (!loading && !problem && !levels.length) effortMenu.items.append(note(entry ? 'This model has no effort options.' : 'Select a model to see effort options.'))
  }
  async function load() {
    if (loading) return
    loading = true
    problem = ''
    render()
    try {
      const list = await api.action('models',{runtime})
      if (!list.length) throw new Error('No models listed. Check your sign-in.')
      const current = list.find(m=>m.value === model)
      if (model && (!current || (effort && !current.supportedEffortLevels?.includes(effort))))
        throw new Error('Selection unavailable. Reset to defaults and refresh.')
      models = list
    } catch (e) { problem = errorText(e) }
    finally {
      const focused = effortMenu.items.contains(document.activeElement)
      loading = false
      render()
      if (focused) effortMenu.items.querySelector('[aria-pressed=true]')?.focus()
    }
  }
  return {node:wrap,get value() {return {...(model ? {model} : {}),...(effort ? {effort} : {})}}}
}

export function composer(input, options, send, title, fork) {
  const toolbar = el('div','composer-tools',options,el('div','spacer'))
  if (fork) {
    const branch = button('',fork,'branch','fork')
    branch.setAttribute('aria-label','Fork')
    branch.title = 'Fork into a new conversation'
    toolbar.append(branch)
  }
  send.replaceChildren(icon('send'))
  send.className = 'send'
  send.setAttribute('aria-label',title)
  send.title = title + ($('keys').textContent.includes('⌃') ? ' (⌘ Enter)' : ' (Ctrl Enter)')
  toolbar.append(send)
  shortcut(input,send)
  return el('div','composer',input,toolbar)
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
