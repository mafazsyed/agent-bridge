// Preserve the same narrow API as the Electron preload. No shell, file
// or network permissions are granted to the page.
const {core,event} = window.__TAURI__
const call = (method,...args)=>core.invoke('viewer',{method,args}).catch(message=>{throw new Error(String(message))})
const listeners = new Set()
await event.listen('snapshot',({payload})=>{
  for (const listener of listeners) listener(payload)
})
const methods = ['overview','action','folder','separate','detail','host','debate','popOut','copy','pin','hide','quit','cancel','preferences']
window.bridgeViewer = Object.freeze({
  ...Object.fromEntries(methods.map(name=>[name,(...args)=>call(name,...args)])),
  subscribe(listener) {listeners.add(listener);return ()=>listeners.delete(listener)}
})
await import('./renderer.mjs')
