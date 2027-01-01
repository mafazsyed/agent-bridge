export const ACTIVE = new Set(['queued', 'running', 'needs_input']);
export const ATTENTION = new Set(['needs_input', 'failed', 'unknown']);

export function pinSupported(platform = process.platform, env = process.env) {
  return platform !== 'linux' || (!env.WAYLAND_DISPLAY && env.XDG_SESSION_TYPE !== 'wayland');
}

export function popupBounds(anchor, area, width = 380, height = 510) {
  width = Math.min(width, area.width);
  height = Math.min(height, area.height);
  const below = anchor.y < area.y + area.height / 2;
  const clamp = (n, lo, hi) => Math.min(Math.max(n, lo), hi);
  return {
    width, height,
    x: Math.round(clamp(anchor.x + anchor.width / 2 - width / 2, area.x, area.x + area.width - width)),
    y: Math.round(clamp(below ? anchor.y + anchor.height + 6 : anchor.y - height - 6, area.y, area.y + area.height - height)),
  };
}

export function pollDelay({ visible, active }) {
  return visible ? 1000 : active ? 3000 : 10000;
}

export function restoreBounds(saved, areas) {
  if (!saved || !['x', 'y', 'width', 'height'].every(key => Number.isFinite(saved[key])) ||
      saved.width < 100 || saved.height < 100 || !areas.length) return undefined;
  const area = areas.find(a => saved.x < a.x + a.width && saved.x + saved.width > a.x &&
    saved.y < a.y + a.height && saved.y + saved.height > a.y) ?? areas[0];
  const width = Math.min(Math.max(520, saved.width), area.width), height = Math.min(Math.max(360, saved.height), area.height);
  return { width, height, x: Math.max(area.x, Math.min(saved.x, area.x + area.width - width)),
    y: Math.max(area.y, Math.min(saved.y, area.y + area.height - height)) };
}

// Baseline existing jobs on startup. Only new transitions can notify.
export class TransitionTracker {
  states = new Map();
  initialized = false;
  startedAt = Date.now();
  update(runs) {
    const notices = [];
    for (const run of runs) {
      const previous = this.states.get(run.id);
      if (this.initialized && previous !== run.status &&
          ['needs_input', 'failed', 'unknown'].includes(run.status)) {
        // A terminal run first seen while paging history is not a new completion.
        if (previous !== undefined || run.status === 'needs_input' || run.finishedAt >= this.startedAt) notices.push(run);
      }
      this.states.set(run.id, run.status);
    }
    this.initialized = true;
    if (this.states.size > 5000) {
      const retained = new Set(runs.map(r => r.id));
      for (const id of this.states.keys()) if (!retained.has(id)) this.states.delete(id);
    }
    return notices;
  }
}

export function safeDisplay(value) {
  return String(value ?? '').replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/[\u202A-\u202E\u2066-\u2069]/g, '');
}

export function isStale(run, now = Date.now()) {
  return ACTIVE.has(run.status) && now - (run.heartbeatAt ?? run.startedAt ?? run.createdAt) > 120000;
}
export function shouldOpenPopup(visible, lastBlur = 0, now = Date.now()) {
  return !visible && now - lastBlur > 250;
}

// Origin is provided by the caller. Only construct a known URL or a copyable ID locally.
export function hostTarget(origin) {
  const id = origin?.conversationId
  if (typeof id !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(id)) return null
  if (origin.runtime === 'codex') return {label:'Open in Codex',url:'codex://threads/'+id,copy:'codex resume '+id}
  if (origin.runtime === 'claude') return {label:'Copy resume command',copy:'claude --resume '+id}
  if (origin.runtime === 'antigravity') return {label:'Copy chat ID',copy:id}
  return null
}

export function debateState(d) {
  const active = d.turns.filter(t=>ACTIVE.has(t.status))
  const done = d.turns.length-active.length
  const total = d.rounds*d.participants.length+1
  const round = d.turns.at(-1)?.round ?? 1
  const status = d.finishedAt != null ? (active.length ? 'stopping' : !d.errorCode ? 'succeeded' :
    d.errorCode === 'cancelled' ? 'cancelled' : 'failed') :
    active.some(t=>t.status==='needs_input') ? 'needs_input' : 'running'
  const label = status === 'running' ? (round > d.rounds ? 'Decision' : 'Round '+round+' of '+d.rounds) :
    ({stopping:'Stopping',succeeded:'Done',needs_input:'Needs input',failed:'Failed',cancelled:'Stopped'})[status]
  return {status, label, done, total, round, active: status==='stopping' || ACTIVE.has(status)}
}

export function dashboardItems(runs, debates, childIds) {
  const children = new Set(childIds)
  return [...runs.filter(r=>!children.has(r.id)), ...debates.map(d=>({
    id:d.id, debateId:d.id, ...debateState(d), createdAt:d.createdAt, finishedAt:d.finishedAt
  }))]
}
