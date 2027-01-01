// Runs inside the isolated WebKit test bundle only.
async function exercise(){
  const api=window.bridgeViewer
  const windows=new URLSearchParams(location.search).get('platform')==='win32'
  const report=stage=>api.preferences({__probe:stage})
  const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms))
  const $=s=>document.querySelector(s)
  const all=s=>[...document.querySelectorAll(s)]
  const button=name=>all('button').find(b=>b.getClientRects().length && (b.getAttribute('aria-label')||b.innerText).trim()===name)
  async function wait(get,name){
    for(let i=0;i<(windows?750:250);i++){
      const value=get()
      if (value) return value
      await delay(100)
    }
    throw new Error('Missing '+name+' '+$('.problem')?.textContent)
  }
  const click=async name=>(await wait(()=>button(name),name)).click()
  const task=async text=>(await wait(()=>all('.task').find(b=>b.title===text),text)).click()
  const fill=(selector,text)=>{
    const input=$(selector)
    input.value=text
    input.dispatchEvent(new Event('input',{bubbles:true}))
  }
  function check(condition,name) { if(!condition) throw new Error(name) }
  try {
    const cwd=await report('config')
    if (!cwd.startsWith('/') && !/^[a-z]:[\\/]/i.test(cwd)) throw new Error('Missing test configuration')
    if (document.body.dataset.mode==='popup') {
      await wait(()=>$('.task'),'compact history')
      check(innerWidth===380 && innerHeight===510,'popup bounds')
      await report('popup')
      await api.popOut()
      return
    }
    await task('Review the navigation changes')
    await wait(()=>$('#respond textarea'),'steering')
    fill('#respond textarea','Check keyboard navigation')
    await click('Guide')
    await wait(()=>$('#respond textarea')?.value==='','guidance')
    await task('Check the accessibility fixes')
    await click('Review request')
    await click('Deny')
    await wait(()=>!$('#sheet').open,'request closed')
    await report('steering and permissions')
    await click('New task')
    await click('Codex')
    await click('Codex model')
    const model=await wait(()=>button('Fixture'),'model discovery')
    const rect=model.getBoundingClientRect()
    check(rect.x>=0 && rect.right<=innerWidth && rect.y>=0 && rect.bottom<=innerHeight,'menu clipped')
    model.click()
    await click('Codex reasoning effort')
    await click('Low')
    await click('Claude')
    fill('[placeholder="Absolute project path"]',cwd)
    fill('.prompt-box','Start the fixture run')
    await click('Start task')
    await wait(()=>$('#timeline .result')?.innerText.includes('fixture done'),'task')
    fill('#respond textarea','Summarize your findings')
    await click('Send')
    await wait(()=>$('#turns').options.length>1 && $('#timeline .result')?.innerText.includes('fixture done'),'follow-up')
    await report('model selection, task and follow-up')
    await click('Native chats')
    fill('[placeholder="Search chat titles"]','Navigation')
    await click('Search')
    const result=await wait(()=>$('.result-item'),'native chat')
    result.click()
    await wait(()=>$('.native-detail textarea'),'native transcript')
    fill('.native-detail textarea','Explore another approach')
    await click('Fork')
    await wait(()=>$('#timeline .result')?.innerText.includes('fixture done'),'native fork')
    await report('native search, transcript and fork')
    await click('Debates')
    await click('New debate')
    fill('[placeholder="Absolute project path"]',cwd)
    fill('.prompt-box','Which navigation layout is easier?')
    await click('Codex model')
    await click('Fixture')
    await click('Codex reasoning effort')
    await click('Low')
    await click('Start debate')
    await wait(()=>button('Copy recommendation'),'recommendation')
    await click('Critique')
    await wait(()=>$('.discussion')?.innerText.includes('native result') && $('.discussion')?.innerText.includes('low'),'debate round')
    await report('debate and recommendation')
    if ((await api.overview()).settings.canPin) {
      check((await api.pin()).pinned,'pin')
      check(!(await api.pin()).pinned,'unpin')
    }
    await api.preferences({presentation:true})
    let blocked=false
    try { await api.action('debates') } catch { blocked=true }
    check(blocked,'privacy guard')
    await api.preferences({presentation:false})
    await report('passed')
  } catch (e) {await report('failed '+e.message)}
  await api.quit()
}
void exercise()
