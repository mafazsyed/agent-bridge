import { ACTIVE, ATTENTION, safeDisplay } from './window-policy.mjs';
export const runtimeName = value => value === 'codex' ? 'Codex' : value === 'claude' ? 'Claude' : value === 'antigravity' ? 'Gemini' : 'Host chat';
export const basename = path => String(path ?? '').replace(/\\/g, '/').split('/').filter(Boolean).at(-1) ?? '';
export const modelName = model => String(model ?? '').replace(/^claude-/, '').replace(/(\d)-(\d)(?=-|$)/g, '$1.$2').replaceAll('-', ' ').replace(/\b(opus|sonnet|haiku|gpt|astra|sol|fable)\b/gi, word => word.toLowerCase() === 'gpt' ? 'GPT' : word[0].toUpperCase() + word.slice(1));
export const textValue = value => typeof value === 'string' ? value : value?.text ?? '';
export const runTime = run => run.finishedAt ?? run.startedAt ?? run.createdAt;
export function shortTitle(value) {
  const original = safeDisplay(value).trim().split('\n').find(Boolean) || '';
  const sentences = [...new Intl.Segmenter('en', { granularity: 'sentence' }).segment(original)].map(x => x.segment.trim());
  const useful = sentences.find(text => !/^(?:read[- ]only[.!]?|do not\b.*|you are\b.*)$/i.test(text));
  const candidate = useful || original;
  const stripped = candidate.replace(/^(?:please\s+|independently(?:\s+and\s+\w+ly)?\s+|can you\s+)/i, '');
  const title = stripped.replace(/[.!?]+$/, '');
  return title && stripped !== candidate ? title[0].toUpperCase() + title.slice(1) : title || original;
}
export function dateLabel(value, now = Date.now(), compact = false) {
  if (!value) return '';
  const date = new Date(value), today = new Date(now);
  if (date.toDateString() === today.toDateString()) return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  return date.toLocaleString([], { month: 'short', day: 'numeric', ...(date.getFullYear() !== today.getFullYear() ? { year: 'numeric' } : {}), ...(compact ? {} : { hour: '2-digit', minute: '2-digit' }) });
}
export function conversationTitle(conversation, run, hidden = false) {
  if (hidden) return 'Conversation content hidden';
  const text = conversation?.title || textValue(run?.prompt);
  return text === '[pruned]' ? 'Archived conversation' : shortTitle(text).slice(0, 160) || 'Delegated conversation';
}
// Group only identities actually supplied by the caller. Identical titles do not establish a link.
export function conversationGroups(snapshot, { filter = '', scope = 'all', now = Date.now() } = {}) {
  const byId = new Map();
  for (const run of snapshot.runs) {
    if (!byId.has(run.conversationId)) byId.set(run.conversationId, []);
    byId.get(run.conversationId).push(run);
  }
  const groups = new Map(), hidden = snapshot.settings?.presentation;
  const stale = new Set(snapshot.staleRunIds ?? []);
  const rank = run => run.status === 'needs_input' || stale.has(run.id) || (ATTENTION.has(run.status) && now - runTime(run) < 86400000) ? 0 : ACTIVE.has(run.status) ? 1 : 2;
  for (const c of snapshot.conversations) {
    const runs = byId.get(c.id); if (!runs?.length) continue;
    runs.sort((a, b) => b.createdAt - a.createdAt); // Stable input order breaks equal-clock ties.
    const current = runs.find(r => r.status === 'needs_input') ?? runs.find(r => r.status === 'running') ?? runs.find(r => r.status === 'queued') ?? runs[0];
    if (scope === 'active' && !runs.some(r => ACTIVE.has(r.status))) continue;
    if (scope === 'attention' && !ATTENTION.has(current.status) && !stale.has(current.id)) continue;
    const title = conversationTitle(c, runs[0], hidden);
    const haystack = [title, c.runtime, ...runs.map(r => r.model), ...(hidden ? [] : [c.title, c.origin?.title, c.origin?.runtime, c.sourceCwd, ...runs.map(r => textValue(r.prompt))])].join(' ').toLowerCase();
    if (filter && !haystack.includes(filter.toLowerCase())) continue;
    const source = c.origin?.conversationId || c.origin?.title ? c.origin : null;
    const key = source ? JSON.stringify(['origin', source.runtime, source.conversationId || c.id]) : JSON.stringify(['unlinked', c.sourceCwd]);
    if (!groups.has(key)) groups.set(key, { key, origin: source, sourceCwd: c.sourceCwd, title: hidden ? (source ? 'Conversation' : 'Project') : source?.title || (source ? `${runtimeName(source.runtime)} conversation` : basename(c.sourceCwd) || 'Other conversations'), items: [] });
    groups.get(key).items.push({ conversation: c, runs, current, title, rank: rank(current) });
  }
  const result = [...groups.values()];
  if (!hidden) {
    const counts = new Map();
    for (const g of result.filter(g => !g.origin)) counts.set(g.title, (counts.get(g.title) || 0) + 1);
    for (const g of result.filter(g => !g.origin && counts.get(g.title) > 1)) {
      const parts = String(g.sourceCwd).replaceAll('\\', '/').split('/').filter(Boolean);
      g.title = parts.slice(-2).join('/');
      // Full paths distinguish deeper duplicates without inventing a parent chat.
      if (result.some(other => other !== g && !other.origin && other.title === g.title)) g.title = String(g.sourceCwd);
    }
  }
  for (const group of result) group.items.sort((a, b) => a.rank - b.rank || runTime(b.current) - runTime(a.current));
  return result.sort((a, b) => a.items[0].rank - b.items[0].rank || runTime(b.items[0].current) - runTime(a.items[0].current));
}
export function replyEvents(events, result) {
  // A final result commonly repeats the final text event. Keep earlier equal messages and distinct blocks.
  const text = textValue(result).trim();
  const last = events.findLast(e => e.type === 'text');
  return text && last && textValue(last.data).trim() === text ? events.filter(e => e !== last) : events;
}
export const activityLabel = event => {
  const d = event.data ?? {};
  return safeDisplay(d.tool || ({ started: 'Started', needs_input: 'Input requested', permission_answered: 'Approval answered', warning: 'Notice', result: 'Finished', command_result: 'Command finished', steering: 'Instruction update', steering_requested: 'Instruction sent', steering_delivery: 'Instruction delivery', checkpoint: 'Checkpoint saved' }[event.type]) || event.type.replaceAll('_', ' '));
};

export function runLabel(run) {
  const labels = { queued: 'Queued', running: 'Working', needs_input: 'Needs input', succeeded: 'Done', failed: 'Failed', cancelled: 'Stopped', unknown: 'Needs checking' };
  if (ACTIVE.has(run.status) || run.status === 'succeeded') return labels[run.status];
  const reason = ({ allowance_exhausted: 'Usage limit reached', throttled: 'Rate limited', capacity: 'Model at capacity', timeout: 'Timed out', turn_limit: 'Turn limit reached', budget_limit: 'Budget limit reached', authentication: 'Sign-in needed' })[run.stopReason];
  return reason ? `${reason}${run.status === 'unknown' ? ' · check outcome' : ''}` : labels[run.status] ?? run.status;
}
