import test from 'node:test'
import assert from 'node:assert/strict'
import { formatReply } from '../reply-format.mjs'

// Minimal DOM surface to verify the nodes, text and attributes the renderer emits.
function format(text) {
  const doc = {createElement(tag) {
    return {
      tag, ownerDocument:doc, children:[], classList:{add(){}},
      append(child) { this.children.push(child) },
      replaceChildren() { this.children = [] },
      set textContent(s) { this.children = [s] },
      get textContent() { return this.children.map(c=>c.textContent ?? c).join('') },
      get tags() { return this.children.flatMap(c=>c.tag ? [c.tag,...c.tags] : []) }
    }
  }}
  const root = doc.createElement('div')
  formatReply(root,text)
  return root
}

test('lists, headings and code preserve text and ordered starts', () => {
  const root = format('# Findings\n\n**Ready** in `main.ts`.\n\n- First\n- Second\n\n3. Third\n4. Fourth\n\n```js\n<img onerror="bad()">\n```')
  assert.deepEqual(root.tags,['h3','p','strong','code','ul','li','li','ol','li','li','pre','code'])
  assert.equal(root.children[3].start,3)
  assert.equal(root.children[4].textContent,'<img onerror="bad()">')
})
test('unclosed fences, CRLF, inline backticks and globs', () => {
  assert.equal(format('````\ncode\n```\n~~~\nend').textContent,'code\n```\n~~~\nend')
  assert.deepEqual(format('~~~\r\ncode\r\n~~~\r\nplain').tags,['pre','code','p'])
  assert.deepEqual(format('```x``` text\nThe next line').tags,['p','code'])
  assert.equal(format('a/**/b c/**/d').textContent,'a/**/b c/**/d')
})
test('images, links, HTML and malformed emphasis stay inert', () => {
  const text = '<script>bad()</script> ![x](https://x) [x](javascript:bad()) **open'
  assert.equal(format(text).textContent,text)
  assert.deepEqual(format('See ![x](https://x) [x](javascript:bad()) <img src=x>').tags,['p'])
})
test('tables preserve inline formatting, escaped pipes and column alignment', () => {
  const root = format('| ID | Opening title | Transition |\n|---|:---:|---:|\n| **S05** | The tunnel | *Cut* \\| `frame` |\n\nScreen first')
  assert.deepEqual(root.tags,['div','table','thead','tr','th','th','th','tbody','tr','td','strong','td','td','em','code','p'])
  const [head,body] = root.children[0].children[0].children
  assert.equal(head.children[0].children[0].scope,'col')
  assert.equal(body.children[0].children[2].textContent,'Cut | frame')
  assert.equal(body.children[0].children[2].className,'align-right')
})
test('quotes and nested task lists', () => {
  assert.deepEqual(format('> A **quote**\n\n- [x] done\n  - nested').tags,['blockquote','p','strong','ul','li','ul','li'])
})
