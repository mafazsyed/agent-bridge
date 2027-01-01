// Embedded ONLY in throwaway benchmark builds. The shell deliberately does
// not expose this reporting channel in normal release builds.
async function runProbe(){
  const api=window.bridgeViewer
  const report = stage=>api.preferences({__probe:stage})
  const delay = ms=>new Promise(resolve=>setTimeout(resolve,ms))
  async function until(read){
    const end = performance.now()+8000
    while (performance.now()<end) {
      const value=read()
      if (value) return value
      await delay(10)
    }
    throw new Error('timeout')
  }
  const frame=()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))
  const find=s=>document.querySelector(s)
  try {
    const item=await until(()=>[...document.querySelectorAll('.task')].find(b=>b.title==='Compare the opening transitions'))
    await frame()
    const mode = await report('ready')
    if (mode==='restore') {
      await until(()=>find('#timeline table'))
      await frame()
      await report('restored')
      await delay(300)
      await api.quit()
      return
    }
    item.closest('details').open=true
    item.click()
    await until(()=>document.querySelectorAll('#timeline tbody tr').length===8 && find('#respond .picker-button'))
    await frame()
    if (innerWidth!==1080 || innerHeight!==820) throw new Error('size '+innerWidth+'x'+innerHeight)
    await report('chat')
    await delay(4200)
    await report('hiding')
    await api.hide()
  } catch(e) {
    await report('failed '+e.message)
  }
}
void runProbe()
