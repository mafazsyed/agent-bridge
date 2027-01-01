// Small, consistent UI symbols. Text labels remain on the buttons for assistive technology.
const paths = {
  plus: ['M3 8h10M8 3v10'],
  chat: ['M2 3h12v8H7l-4 3v-3H2z','M5 6h6M5 8.5h3'],
  debate: ['M1 2h9v6H6l-3 2V8H1z','M12 6h3v6h-2v2l-3-2H7v-1'],
  folder: ['M1 4V3h5l2 2h7v8H1z','M1 7h14'],
  send: ['m3 7 5-5 5 5M8 2v12'],
  search: ['M10.5 10.5 14 14', 'M11.5 6.5a5 5 0 1 1-10 0 5 5 0 0 1 10 0'],
  popout: ['M6 2H2v12h12v-4', 'M9 2h5v5', 'M14 2 7 9'],
  pin: ['M6 2h4l-.5 4 2 2v1H8.75v5L8 15l-.75-1V9H4.5V8l2-2L6 2Z'],
  more: ['M3 7.5v1', 'M8 7.5v1', 'M13 7.5v1'],
  close: ['m4 4 8 8', 'm12 4-8 8'],
  back: ['m9.5 3-5 5 5 5', 'M5 8h9'],
};
export function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 16 16'); svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('fill', 'none'); svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.5'); svg.setAttribute('stroke-linecap', 'round'); svg.setAttribute('stroke-linejoin', 'round');
  for (const d of paths[name] ?? []) { const path = document.createElementNS(svg.namespaceURI, 'path'); path.setAttribute('d', d); svg.append(path); }
  return svg;
}
