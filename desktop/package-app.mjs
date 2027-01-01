import { packager } from '@electron/packager'
import { Resvg } from '@resvg/resvg-js'
import pngToIco from 'png-to-ico'
import { cpSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'

const src = fileURLToPath(new URL('.',import.meta.url))
const root = resolve(src,'..')
const staging = mkdtempSync(join(tmpdir(),'agentbridge-package-'))
const dir = join(staging,'app')
const read = path => JSON.parse(readFileSync(path,'utf8'))
const npm = (cwd,...args) => execFileSync(process.execPath,[process.env.npm_execpath,...args],{cwd,stdio:'inherit'})
try {
  npm(root,'run','build')
  mkdirSync(join(dir,'desktop'),{recursive:true})
  for (const file of ['package.json','package-lock.json','LICENSE','NOTICE']) cpSync(join(root,file),join(dir,file))
  // The runtime explicitly uses the signed-in CLI. Don't ship the SDK's optional native binaries.
  npm(dir,'ci','--ignore-scripts','--omit=dev','--omit=optional','--no-audit','--no-fund')
  const pkg = read(join(dir,'package.json'))
  writeFileSync(join(dir,'package.json'),JSON.stringify({...pkg,name:'agent-bridge',productName:'AgentBridge',main:'desktop/main.mjs',scripts:{},devDependencies:{}}))
  cpSync(join(root,'dist'),join(dir,'dist'),{recursive:true,filter:file=>!file.endsWith('.map') && !file.endsWith('.d.ts')})
  for (const file of ['assets','index.html','style.css','centre.css','main.mjs','preload.cjs','renderer.mjs','ui.mjs',
    'backend.mjs','dashboard.mjs','library.mjs','compose.mjs','control.mjs','helper.mjs','icons.mjs','reply-format.mjs','window-policy.mjs','conversation-model.mjs'])
    cpSync(join(src,file),join(dir,'desktop',file),{recursive:true})
  // The sandboxed renderer imports the lexer directly via a local module URL.
  for (const file of ['node_modules/marked/lib/marked.esm.js','node_modules/marked/LICENSE'])
    cpSync(join(src,file),join(dir,'desktop',file))
  const mark = readFileSync(join(src,'assets/bridge.svg'))
  const png = size => new Resvg(mark,{fitTo:{mode:'width',value:size}}).render().asPng()
  let icon = join(staging,'AgentBridge')
  if (process.platform === 'darwin') {
    mkdirSync(icon+'.iconset')
    for (const size of [16,32,128,256,512]) for (const scale of [1,2])
      writeFileSync(join(icon+'.iconset','icon_'+size+'x'+size+(scale===2?'@2x':'')+'.png'),png(size*scale))
    execFileSync('iconutil',['-c','icns',icon+'.iconset'])
    icon += '.icns'
  } else if (process.platform === 'win32') {
    icon += '.ico'
    writeFileSync(icon,await pngToIco([16,32,48,256].map(png)))
  } else {
    icon += '.png'
    writeFileSync(icon,png(512))
  }
  const [output] = await packager({dir,out:join(root,'release'),name:'AgentBridge',appBundleId:'com.agentbridge.control',
    electronVersion:read(join(src,'package.json')).dependencies.electron,icon,prune:false,overwrite:true,
    asar:false,darwinDarkModeSupport:true})
  if (process.platform === 'darwin') {
    const bundle = join(output,'AgentBridge.app')
    execFileSync('codesign',['--force','--deep','--sign','-',bundle],{stdio:'inherit'})
    execFileSync('codesign',['--verify','--deep','--strict',bundle])
  }
  console.log('Packaged AgentBridge in '+output)
} finally { rmSync(staging,{recursive:true,force:true}) }
