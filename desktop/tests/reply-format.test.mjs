import test from 'node:test';
import assert from 'node:assert/strict';
import { replyBlocks, inlineParts } from '../reply-format.mjs';

test('plain replies, lists, headings and code retain their text without treating HTML as markup', () => {
  const text = '# Findings\n\n**Ready** in `main.ts`.\n\n- First\n- Second\n\n3. Third\n4. Fourth\n\n```js\n<img onerror="bad()">\n```';
  const blocks = replyBlocks(text);
  assert.deepEqual(blocks.map(x => x.type), ['heading', 'p', 'ul', 'ol', 'pre']);
  assert.deepEqual(blocks[2].items, ['First', 'Second']);
  assert.equal(blocks[3].start, 3);
  assert.equal(blocks[4].text, '<img onerror="bad()">');
  assert.deepEqual(inlineParts(blocks[1].text), [{ type: 'strong', text: 'Ready' }, { text: ' in ' }, { type: 'code', text: 'main.ts' }, { text: '.' }]);
});
test('unterminated fences preserve content, and mismatched markers do not end them', () => {
  assert.deepEqual(replyBlocks('````\ncode\n```\n~~~\nend'), [{ type: 'pre', text: 'code\n```\n~~~\nend' }]);
  assert.deepEqual(replyBlocks('~~~\ncode\n~~~\nplain'), [{ type: 'pre', text: 'code' }, { type: 'p', text: 'plain' }]);
});
test('images, links, HTML and malformed emphasis remain inert text', () => {
  const text = '<script>bad()</script> ![x](https://x) [x](javascript:bad()) **open';
  assert.deepEqual(inlineParts(text), [{ text }]);
  assert.deepEqual(replyBlocks(text), [{ type: 'p', text }]);
});

test('CRLF, inline triple backticks and path globs are not mistaken for blocks or emphasis', () => {
  assert.deepEqual(replyBlocks('```js\r\nconst x = 1;\r\n```\r\n\r\n- One\r\n- Two'), [{ type: 'pre', text: 'const x = 1;' }, { type: 'ul', start: undefined, items: ['One', 'Two'] }]);
  assert.deepEqual(replyBlocks('```x``` text\nThe next line'), [{ type: 'p', text: '```x``` text\nThe next line' }]);
  assert.deepEqual(inlineParts('a/**/b c/**/d'), [{ text: 'a/**/b c/**/d' }]);
});
