// A deliberately small, inert Markdown subset. Unsupported syntax stays as text;
// HTML, images and links never become elements or network requests.
export function replyBlocks(text) {
  const blocks = []; let paragraph = [], list, fence;
  const flush = () => { if (paragraph.length) blocks.push({ type: 'p', text: paragraph.join('\n') }); paragraph = []; list = null; };
  for (const line of String(text).split(/\r?\n/)) {
    const marker = line.match(/^\s{0,3}(`{3,}|~{3,})(.*)$/);
    if (fence) {
      if (marker && marker[1][0] === fence.marker[0] && marker[1].length >= fence.marker.length && !marker[2].trim()) { blocks.push({ type: 'pre', text: fence.lines.join('\n') }); fence = null; }
      else fence.lines.push(line);
    } else if (marker && !marker[2].includes(marker[1][0])) { flush(); fence = { marker: marker[1], lines: [] }; }
    else if (!line.trim()) flush();
    else if (/^#{1,6}\s/.test(line)) { flush(); blocks.push({ type: 'heading', text: line.replace(/^#{1,6}\s+/, '') }); }
    else {
      const bullet = line.match(/^\s{0,3}([-*+] |(\d+)\. )(.*)$/);
      if (bullet) {
        if (paragraph.length) flush();
        const type = bullet[2] ? 'ol' : 'ul';
        if (!list || list.type !== type) { list = { type, start: bullet[2] ? Number(bullet[2]) : undefined, items: [] }; blocks.push(list); }
        list.items.push(bullet[3]);
      } else { list = null; paragraph.push(line); }
    }
  }
  if (fence) blocks.push({ type: 'pre', text: fence.lines.join('\n') });
  flush(); return blocks;
}
export function inlineParts(text) {
  const result = []; let position = 0;
  // No nesting or HTML interpretation. Backticks take precedence over emphasis.
  for (const match of text.matchAll(/`([^`\n]+)`|(?<![\w/])\*\*(\S(?:[^*\n]*?\S)?)\*\*(?![\w/])/g)) {
    if (match.index > position) result.push({ text: text.slice(position, match.index) });
    result.push({ type: match[1] !== undefined ? 'code' : 'strong', text: match[1] ?? match[2] }); position = match.index + match[0].length;
  }
  if (position < text.length) result.push({ text: text.slice(position) });
  return result;
}
export function formatReply(container, text) {
  const doc = container.ownerDocument;
  const inline = (element, value) => {
    for (const part of inlineParts(value)) {
      if (!part.type) element.append(doc.createTextNode(part.text));
      else { const child = doc.createElement(part.type); child.textContent = part.text; element.append(child); }
    }
  };
  container.replaceChildren(); container.classList.add('formatted');
  for (const block of replyBlocks(text)) {
    const el = doc.createElement(block.type === 'heading' ? 'h3' : block.type);
    if (block.items) {
      if (block.type === 'ol') el.start = block.start;
      for (const text of block.items) { const li = doc.createElement('li'); inline(li, text); el.append(li); }
    } else if (block.type === 'pre') { const code = doc.createElement('code'); code.textContent = block.text; el.append(code); }
    else inline(el, block.text);
    container.append(el);
  }
}
