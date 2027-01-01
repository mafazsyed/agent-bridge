import test from 'node:test';
import assert from 'node:assert/strict';
import { pinSupported, popupBounds, pollDelay, restoreBounds, TransitionTracker, safeDisplay, hostTarget, dashboardItems, debateState } from '../window-policy.mjs';

test('popup stays inside the selected monitor on every taskbar edge and small displays', () => {
  for (const area of [{ x: -1920, y: 0, width: 1920, height: 1080 }, { x: 0, y: -900, width: 1440, height: 900 }, { x: 0, y: 0, width: 300, height: 300 }]) {
    for (const anchor of [{ x: area.x, y: area.y, width: 24, height: 24 }, { x: area.x + area.width - 24, y: area.y + area.height - 24, width: 24, height: 24 }]) {
      const b = popupBounds(anchor, area);
      assert.ok(b.x >= area.x && b.y >= area.y);
      assert.ok(b.x + b.width <= area.x + area.width);
      assert.ok(b.y + b.height <= area.y + area.height);
    }
  }
});
test('Wayland pinning is reported unsupported without weakening the desktop', () => {
  assert.equal(pinSupported('linux', { XDG_SESSION_TYPE: 'wayland' }), false);
  assert.equal(pinSupported('linux', { WAYLAND_DISPLAY: 'wayland-0' }), false);
  assert.equal(pinSupported('linux', { DISPLAY: ':0' }), true);
  assert.equal(pinSupported('win32', {}), true);
  assert.equal(pinSupported('darwin', {}), true);
});
test('hidden idle viewer backs off and active windows share the same schedule', () => {
  assert.equal(pollDelay({ visible: true, active: true }), 1000);
  assert.equal(pollDelay({ visible: false, active: true }), 3000);
  assert.equal(pollDelay({ visible: false, active: false }), 10000);
});
test('notifications baseline old history and fire once for new transitions', () => {
  const tracker = new TransitionTracker();
  assert.deepEqual(tracker.update([{ id: 'a', status: 'succeeded' }, { id: 'b', status: 'running' }]), []);
  assert.equal(tracker.update([{ id: 'b', status: 'needs_input' }]).length, 1);
  assert.equal(tracker.update([{ id: 'b', status: 'needs_input' }]).length, 0);
  assert.equal(tracker.update([{ id: 'b', status: 'succeeded' }]).length, 0);
  assert.equal(tracker.update([{ id: 'old', status: 'failed' }]).length, 0);
});
test('display strips terminal escapes and directional overrides but preserves normal Unicode', () => {
  assert.equal(safeDisplay('\x1b[31mHello\x1b[0m\u202E world مرحبا'), 'Hello world مرحبا');
});

test('restored windows recover from a disconnected monitor or malformed preferences', () => {
  const area = { x: 0, y: 24, width: 1440, height: 876 };
  assert.deepEqual(restoreBounds({ x: 3000, y: -2000, width: 900, height: 660 }, [area]),
    { x: 540, y: 24, width: 900, height: 660 });
  assert.equal(restoreBounds({ x: '10', y: 0, width: 900, height: 660 }, [area]), undefined);
});

test('tray clicks following a blur close the popup instead of reopening it', async () => {
  const { shouldOpenPopup } = await import('../window-policy.mjs');
  assert.equal(shouldOpenPopup(false, 1000, 1100), false);
  assert.equal(shouldOpenPopup(false, 1000, 1400), true);
  assert.equal(shouldOpenPopup(true, 0, 1400), false);
});
test('old worker heartbeats are hints only and terminal tasks are never stale', async () => {
  const { isStale } = await import('../window-policy.mjs');
  assert.equal(isStale({ status: 'running', heartbeatAt: 1000 }, 122000), true);
  assert.equal(isStale({ status: 'running', heartbeatAt: 1000 }, 11000), false);
  assert.equal(isStale({ status: 'succeeded', heartbeatAt: 1000 }, 122000), false);
  assert.equal(isStale({ status: 'queued', createdAt: 1000 }, 122000), true);
});

test('a debate contributes one alert, retains input priority and stays quiet on success', () => {
  const tracker = new TransitionTracker()
  const debate = {id:'d', rounds:2, participants:['claude','codex'], turns:[{id:'a',status:'running',round:1},{id:'b',status:'running',round:1}]}
  const items = ()=>dashboardItems(debate.turns,[debate],['a','b'])
  assert.equal(items().length,1)
  assert.equal(debateState(debate).total,5)
  assert.deepEqual(tracker.update(items()),[])
  debate.turns[0].status='needs_input'
  assert.equal(tracker.update(items())[0].debateId,'d')
  debate.turns[1].status='needs_input'
  assert.deepEqual(tracker.update(items()),[])
  debate.turns.forEach(t=>t.status='failed')
  debate.finishedAt=Date.now()
  debate.errorCode='invalid_config'
  assert.equal(tracker.update(items())[0].status,'failed')
  assert.deepEqual(tracker.update(items()),[])
  assert.equal(tracker.update([{id:'fast',status:'unknown',finishedAt:Date.now()}]).length,1)
  assert.equal(tracker.update([{id:'ok',status:'succeeded',finishedAt:Date.now()}]).length,0)
})
test('host links rebuild only supported targets, never a supplied URL or shell text',()=>{
  const id='12345678-1111-4444-8888-123456789012'
  const target=(runtime,conversationId=id)=>hostTarget({runtime,conversationId})
  assert.equal(target('codex').url,'codex://threads/'+id)
  assert.equal(target('claude').copy,'claude --resume '+id)
  assert.equal(target('antigravity').copy,id)
  for (const value of [id+';pwd','https://example.org','--help','',id+'/new']) assert.equal(target('codex',value),null)
  assert.equal(target('other'),null)
})
