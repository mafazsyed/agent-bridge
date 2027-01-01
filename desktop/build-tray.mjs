// Run npm run icons after changing the small-size artwork. Keep the deck
// and pillars aligned to whole pixels at both macOS menu-bar scales.
import { Resvg } from '@resvg/resvg-js'
import { writeFileSync } from 'node:fs'

for (const attention of [false,true]) {
  for (const [variant,ink,size] of [['Template','black',20],['Light','#f2f5fa',32],['Dark','#20262c',32]]) {
    const badge = variant === 'Template' ? ink : '#f59c30'
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20" width="20" height="20">
      <mask id="cut"><rect width="20" height="20" fill="white"/>${attention ? '<circle cx="16.5" cy="4" r="4" fill="black"/>' : ''}</mask>
      <g mask="url(#cut)" fill="none" stroke="${ink}" stroke-linecap="round" stroke-width="2">
        <path d="M2 16 7 5.8C8.3 3.1 11.7 3.1 13 5.8L18 16"/>
        <path d="M1.5 12h17M7.5 6v6m5-6v6" />
      </g>
      ${attention ? '<circle cx="16.5" cy="4" r="2.6" fill="'+badge+'"/>' : ''}
    </svg>`
    for (const scale of [1,2]) {
      const png = new Resvg(svg,{fitTo:{mode:'width',value:size*scale}}).render().asPng()
      const name = 'bridge'+(attention?'Alert':'')+variant+(scale===2?'@2x':'')+'.png'
      writeFileSync(new URL('assets/'+name,import.meta.url),png)
    }
  }
}
