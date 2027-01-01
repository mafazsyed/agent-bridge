// Small, consistent UI symbols. Text labels remain on the buttons for assistive technology.
const paths = {
  down: ['m4 6 4 4 4-4'],
  check: ['m2 8 4 4 8-8'],
  refresh: ['M14 6a6 6 0 1 0-.6 5','M14 2v4h-4'],
  effort: ['M2 12V9m4 3V7m4 5V5m4 7V3'],
  fork: ['M4 4v8m0-2c0-4 8-1 8-6','M6 3a2 2 0 1 1-4 0 2 2 0 1 1 4 0M14 3a2 2 0 1 1-4 0 2 2 0 1 1 4 0M6 13a2 2 0 1 1-4 0 2 2 0 1 1 4 0'],
  review: ['M1 8q7-11 14 0Q8 19 1 8Z','M10 8a2 2 0 1 1-4 0 2 2 0 1 1 4 0'],
  bell: ['M2 11h12l-1.5-2V6a4.5 4.5 0 0 0-9 0v3zM6.5 14q1.5 1 3 0'],
  keyboard: ['M1 3h14v10H1zM4 6h.2M8 6h.2M12 6h.2M5 10h6'],
  privacy: ['M8 1l6 2v4q0 5-6 8-6-3-6-8V3z','m5.5 7.5 2 2 3-3'],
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
