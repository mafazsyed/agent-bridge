import { execFileSync } from 'node:child_process'
import { cpSync, readFileSync, writeFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, existsSync } from 'node:fs'
import { join, resolve, dirname } from 'node:path'
import { Resvg } from '@resvg/resvg-js'

const mac=process.platform==='darwin', win=process.platform==='win32'
const suffix=win?'.exe':''
const here=import.meta.dirname, desktop=dirname(here), repo=dirname(desktop)
const web=join(here,'web'), icons=join(here,'icons')
const release=resolve(process.env.AGENT_BRIDGE_BUILD_DIR || join(repo,'release','tauri'))
const smoke=process.argv.includes('--smoke')
const probe=process.argv.includes('--probe') || smoke
const run=(cmd,args,cwd=here)=>execFileSync(cmd,args,{cwd,stdio:'inherit'})
const npm=(args,cwd)=>run(process.execPath,[process.env.npm_execpath,...args],cwd)
const read=f=>readFileSync(f,'utf8')
const brand=read(join(desktop,'assets/bridge.svg'))
const png=value=>new Resvg(brand,{fitTo:{mode:'width',value}}).render().asPng()
mkdirSync(release,{recursive:true})
mkdirSync(icons,{recursive:true})
writeFileSync(join(icons,'icon.png'),png(256))
if(win){
  const {default:pngToIco}=await import('png-to-ico')
  writeFileSync(join(icons,'icon.ico'),await pngToIco([16,32,48,256].map(png)))
}
rmSync(web,{recursive:true,force:true})
mkdirSync(web)
for (const name of ['style.css','centre.css','renderer.mjs','dashboard.mjs','library.mjs','ui.mjs','compose.mjs',
  'icons.mjs','window-policy.mjs','conversation-model.mjs','reply-format.mjs','assets','node_modules/marked/lib/marked.esm.js'])
  cpSync(join(desktop,name),join(web,name),{recursive:true})
cpSync(join(here,'webview.mjs'),join(web,'webview.mjs'))
writeFileSync(join(web,'index.html'),read(join(desktop,'index.html'))
  .replace("connect-src 'none'","connect-src ipc: http://ipc.localhost")
  .replace('src="renderer.mjs"','src="webview.mjs"')
  .replace('class="titlebar"','class="titlebar" data-tauri-drag-region')
  .replace('class="brand"','class="brand" data-tauri-drag-region'))
if (probe) writeFileSync(join(web,'webview.mjs'),read(join(web,'webview.mjs'))+'\n'+read(join(here,smoke?'exercise.mjs':'probe.mjs')))
npm(['run','build'],repo)
run('cargo',['build','--release','--locked'])
const staging=mkdtempSync(join(release,'.stage-'))
try {
  const name=smoke?'AgentBridge Test':probe?'AgentBridge Benchmark':'AgentBridge Tauri'
  const bundle=join(staging,mac?'AgentBridge Tauri.app':'AgentBridge'), contents=mac?join(bundle,'Contents'):bundle
  const resources=join(contents,mac?'Resources':'resources'), bin=mac?join(contents,'MacOS'):bundle, app=join(resources,'app')
  mkdirSync(app,{recursive:true})
  mkdirSync(bin,{recursive:true})
  cpSync(join(process.env.CARGO_TARGET_DIR || join(here,'target'),'release/agentbridge-tauri'+suffix),join(bin,'agentbridge-tauri'+suffix))
  cpSync(process.execPath,join(bin,'node'+suffix))
  cpSync(process.env.NODE_LICENSE || resolve(process.execPath,win?'../LICENSE':'../../LICENSE'),join(resources,'Node-LICENSE'))
  cpSync(join(desktop,'node_modules/marked/LICENSE'),join(resources,'Marked-LICENSE'))
  for (const f of ['package.json','package-lock.json','LICENSE','NOTICE']) cpSync(join(repo,f),join(app,f))
  npm(['ci','--ignore-scripts','--omit=dev','--omit=optional','--no-audit','--no-fund'],app)
  cpSync(join(repo,'dist'),join(app,'dist'),{recursive:true,filter:f=>!f.endsWith('.map')&&!f.endsWith('.d.ts')})
  for (const name of ['backend.mjs','control.mjs','helper.mjs','window-policy.mjs']) cpSync(join(desktop,name),join(app,'desktop',name))
  cpSync(join(here,'sidecar.mjs'),join(app,'desktop/sidecar.mjs'))
  if (probe) {
    const file=join(app,'desktop/sidecar.mjs')
    writeFileSync(file,read(file).replace("case 'preferences':","case 'preferences': if (id?.__probe) return reportBench(id.__probe);")+'\n'+read(join(here,'report.mjs')))
  }
  if(mac){
  writeFileSync(join(contents,'Info.plist'),`<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>CFBundleName</key><string>AgentBridge Tauri</string>
<key>CFBundleDisplayName</key><string>AgentBridge Tauri</string>
<key>CFBundleExecutable</key><string>agentbridge-tauri</string>
<key>CFBundleIdentifier</key><string>com.agentbridge.prototype</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleIconFile</key><string>AgentBridge.icns</string>
<key>CFBundleVersion</key><string>1</string>
<key>CFBundleShortVersionString</key><string>0.1.0</string>
<key>NSHighResolutionCapable</key><true/>
</dict></plist>`)
  const iconset=join(staging,'AgentBridge.iconset')
  mkdirSync(iconset)
  for (const size of [16,32,128,256,512]) for (const scale of [1,2])
    writeFileSync(join(iconset,'icon_'+size+'x'+size+(scale===2?'@2x':'')+'.png'),png(size*scale))
  run('iconutil',['-c','icns',iconset,'-o',join(resources,'AgentBridge.icns')])
  run('codesign',['--force','--sign','-',join(bin,'node')])
  run('codesign',['--force','--deep','--sign','-',bundle])
  run('codesign',['--verify','--deep','--strict',bundle])
  }
  const out=join(release,mac?name+'.app':name.replaceAll(' ','-')+'-'+process.platform+'-'+process.arch)
  if (existsSync(out)) rmSync(out,{recursive:true})
  renameSync(bundle,out)
  console.log(out)
} finally {rmSync(staging,{recursive:true,force:true})}
