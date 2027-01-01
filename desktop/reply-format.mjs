// Tokenize locally. Only these fixed elements reach the DOM, never HTML, URLs or
// attributes supplied by the conversation. The renderer also runs offline.
import { Marked } from './node_modules/marked/lib/marked.esm.js'

const markdown = new Marked({gfm:true})

export function formatReply(container, text) {
  const doc = container.ownerDocument
  function add(parent, tag) {
    const element = doc.createElement(tag)
    parent.append(element)
    return element
  }
  function table(parent, token) {
    const scroll = add(parent,'div')
    scroll.className = 'table-scroll'
    const grid = add(scroll,'table')
    const head = add(grid,'thead'), body = add(grid,'tbody')
    function row(section, cells) {
      const tr = add(section,'tr')
      for (const cell of cells) {
        const td = add(tr,cell.header ? 'th' : 'td')
        if (cell.header) td.scope = 'col'
        if (cell.align) td.className = 'align-' + cell.align
        render(td,cell.tokens)
      }
    }
    row(head,token.header)
    for (const cells of token.rows) row(body,cells)
  }
  function render(parent, tokens) {
    for (const t of tokens) {
      switch (t.type) {
        case 'space': break
        case 'table': table(parent,t); break
        case 'heading': render(add(parent,'h3'),t.tokens); break
        case 'paragraph': render(add(parent,'p'),t.tokens); break
        case 'strong':
          if (t.raw.startsWith('**/')) { parent.append(t.raw); break } // path globs
          render(add(parent,'strong'),t.tokens)
          break
        case 'blockquote': case 'em': case 'del': render(add(parent,t.type),t.tokens); break
        case 'text':
          if (t.tokens) render(parent,t.tokens)
          else parent.append(t.text)
          break
        case 'escape': parent.append(t.text); break
        case 'hr': case 'br': add(parent,t.type); break
        case 'code': add(add(parent,'pre'),'code').textContent = t.text; break
        case 'codespan': add(parent,'code').textContent = t.text; break
        case 'checkbox': parent.append(t.checked ? '☑ ' : '☐ '); break
        case 'list': {
          const list = add(parent,t.ordered ? 'ol' : 'ul')
          if (t.ordered) list.start = t.start
          for (const item of t.items) render(add(list,'li'),item.tokens)
          break
        }
        default: parent.append(t.raw)
      }
    }
  }
  container.replaceChildren()
  container.classList.add('formatted')
  try { render(container,markdown.lexer(String(text))) }
  catch { container.replaceChildren(); add(container,'p').textContent = text }
}
