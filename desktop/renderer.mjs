import { renderDebates, outcome } from './dashboard.mjs';
import { formatReply } from './reply-format.mjs';
import { compose, respond } from './compose.mjs';
import { chats, debates, discussion } from './library.mjs';
import { el, logo, note, button, errorText } from './ui.mjs';
import { icon } from './icons.mjs';
import { safeDisplay, hostTarget, ACTIVE } from './window-policy.mjs';
import { conversationGroups, conversationTitle, runtimeName, modelName, textValue, replyEvents, activityLabel, runLabel, runTime, dateLabel } from './conversation-model.mjs';
const $ = id => document.getElementById(id);
const api = window.bridgeViewer;
const popup = new URLSearchParams(location.search).get('mode') === 'popup';
let page, initialized = false;
function navigate(next, id) {
  if (snapshot.settings.presentation && next) return;
  page = next;
  if (next) {
    selected = undefined; detail = null; events = []; generation++; lastDetail = '';
    $('detail').hidden = true;
    $('detail-empty').hidden = true;
    $('respond').replaceChildren();
    document.querySelector('.transcript-toolbar').append($('copy-reply'));
    $('timeline').replaceChildren();
    $('respond').dataset.key = '';
  }
  $('notice').hidden = true;
  $('workbench').hidden = !next;
  $('workbench').replaceChildren();
  document.body.classList.add('detail-open');
  for (const b of $('nav').children) b.setAttribute('aria-current',String(b.id === next || (b.id === 'debates' && ['debate','new-debate'].includes(next))));
  if (!next) return;
  renderList();
  const root = el('div','page');
  $('workbench').append(root);
  $('workbench').scrollTop=0;
  const title = {'new-task':'New task',chats:'Native chats',debates:'Debates','new-debate':'New debate',debate:'Debate'}[next];
  root.append(button('Tasks',()=>document.body.classList.remove('detail-open'),'link narrow-back','back'));
  if (next === 'new-debate') root.append(el('div','spread composer-title',el('h1','',title),button('All debates',()=>navigate('debates'),'link','back')));
  else if (next !== 'debate') root.append(el('h1','',title));
  if (snapshot.legacy && next !== 'chats') {
    root.append(el('div','form-stack',el('strong','','Your shared history uses an older version.'),
      note('You can still read tasks and native chats here. Open a separate window to start tasks and debates without changing the history used by your MCP clients.'),
      el('div','row',button('Open separate window',()=>api.separate(),'primary')),note('To share new tasks with MCP, update all clients before upgrading this history.')));
    return;
  }
  const recent = el('datalist','');
  recent.id = 'projects';
  const folders = new Set(snapshot.conversations.map(c=>c.sourceCwd).filter(Boolean));
  for (const cwd of [...folders].slice(0,20)) recent.append(new Option('',cwd));
  root.append(recent);
  const showDebate = id=>navigate('debate',id);
  if (next === 'chats') chats(root,select,snapshot.legacy);
  else if (next === 'debate') discussion(root,id,()=>navigate('debates'),select);
  else if (next === 'debates') debates(root,()=>navigate('new-debate'),showDebate).catch(e=>root.append(el('div','problem',errorText(e))));
  else {
    compose(root,next==='new-debate',result=>result.debateId?showDebate(result.debateId):select(result.runId));
  }
}
for (const [id,glyph] of [['new-task','plus'],['chats','chat'],['debates','debate']]) {
  $(id).prepend(icon(glyph));
  $(id).onclick = () => navigate(id);
}
$('separate').onclick = () => api.separate().catch(errorMessage);
$('upgrade').onclick = () => api.action('upgrade').catch(errorMessage);
for (const [id, name] of [['pop-out', 'popout'], ['pin', 'pin'], ['preferences-toggle', 'more'], ['hide', 'close'], ['back', 'back'], ['search-icon', 'search']]) $(id).replaceChildren(icon(name));
$('pop-out').append('Expand');
const query = new URLSearchParams(location.search);
document.body.dataset.mode = query.get('mode');
document.body.dataset.platform = query.get('platform');
$('pop-out').hidden = query.get('mode') === 'viewer';
$('pin').hidden = query.get('mode') === 'popup';
let snapshot = { runs: [], conversations: [], settings: {} }, selected, detail, events = [], eventLimit = 80;
let renderedRun, renderedActive = false, nextScroll = 'initial', noticeSource;
const stale = id => snapshot.staleRunIds?.includes(id) === true;
const expandedPrompts = new Map();
let filter = '', scope = 'all', groupOpen = new Map(), generation = 0, loading = false, again = false, lastList = '', lastDetail = '';
const node = (tag, className, text) => {
  const el = document.createElement(tag); if (className) el.className = className;
  if (text !== undefined) el.textContent = safeDisplay(text); return el;
};
const time = value => dateLabel(value);
function title(run) { return conversationTitle(conversation(run) ?? detail?.conversation, run, snapshot.settings.presentation); }
function conversation(run) { return snapshot.conversations.find(c => c.id === run.conversationId); }
function errorMessage(error, source = 'action') { noticeSource = source; $('notice').textContent = safeDisplay(error?.message ?? error); $('notice').hidden = false; }
function renderList() {
  const selectedConversation = snapshot.runs.find(r => r.id === selected)?.conversationId ?? detail?.conversation.id;
  const key = JSON.stringify([snapshot.runs.map(r => [r.id, r.conversationId, r.prompt, r.model, r.status, r.stopReason, r.cancelRequested, runTime(r)]), snapshot.conversations, snapshot.settings.presentation, snapshot.staleRunIds, snapshot.error, snapshot.debateRuns, snapshot.debates, snapshot.activity, selected, selectedConversation, filter, scope, Math.floor(Date.now() / 60000)]);
  if (key === lastList) return; lastList = key;
  const list = $('task-list'), top = list.scrollTop;
  const focusedConversation = list.contains(document.activeElement) ? document.activeElement.dataset.conversationId : null;
  const focusedGroup = list.contains(document.activeElement) ? document.activeElement.dataset.groupKey : null;
  list.replaceChildren();
  const childrenOfDebates = new Set(snapshot.debateRuns);
  const standalone = snapshot.runs.filter(r=>!childrenOfDebates.has(r.id));
  const groups = conversationGroups({ ...snapshot, runs:standalone }, { filter, scope });
  let shown = 0;
  for (const group of groups) {
    const defaultOpen = group === groups[0] || group.items.some(item => item.rank < 2 || item.conversation.id === selectedConversation);
    if (scope === 'all' && !filter && defaultOpen && !groupOpen.has(group.key)) groupOpen.set(group.key, true);
    const container = node('details', 'conversation-group'); container.open = !!filter || scope !== 'all' || groupOpen.get(group.key) === true;
    const heading = node('summary', 'source-heading'); heading.dataset.groupKey = group.key;
    const source = node('div', 'source-info');
    source.append(node('span', 'source-title', group.title));
    if (group.origin) source.append(node('span', 'source-runtime', runtimeName(group.origin.runtime)));
    if (!group.origin) heading.title = snapshot.settings.presentation ? 'Grouped by project' : `${group.sourceCwd || ''} · Older conversations did not record the chat that started them.`;
    else heading.title = 'Origin reported by the calling agent. Only its delegated conversations are shown here.';
    heading.append(source, node('span', 'group-count', String(group.items.length)));
    container.append(heading);
    heading.addEventListener('click', () => { if (!filter && scope === 'all') groupOpen.set(group.key, !container.open); });
    const children = node('div', 'delegations');
    for (const { current: run, conversation: c, title: name } of group.items) {
      shown++;
      const button = node('button', `task${selectedConversation === c.id ? ' selected' : ''}`);
      button.dataset.runId = run.id; button.dataset.conversationId = c.id;
      button.setAttribute('aria-current', String(selectedConversation === c.id));
      const main = node('div', 'task-main');
      main.append(node('div', 'task-title', name));
      const status = stale(run.id) ? 'Check status' : run.cancelRequested ? 'Stopping…' : run.status === 'unknown' ? `Check outcome${run.stopReason ? ` · ${runLabel(run).replace(' · check outcome', '')}` : ''}` : run.status==='running' && !snapshot.settings.presentation ? snapshot.activity?.[run.id] || runLabel(run) : runLabel(run);
      const line = node('div', 'task-meta');
      line.append(node('span', 'agent-name', runtimeName(c.runtime)));
      if (c.fork) line.append(node('span', 'fork-label', 'Fork'));
      const state = node('span', `task-state ${stale(run.id) ? 'unknown' : run.status}`, status);
      line.append(state);
      if (c.runCount > 1) line.append(node('span', 'turn-count', `${c.runCount} turns`));
      line.append(node('time', 'task-time', dateLabel(runTime(run), Date.now(), true))); button.append(logo(c.runtime),main, line);
      button.setAttribute('aria-label', `${name}. ${runtimeName(c.runtime)}. ${status}.`);
      button.title = snapshot.settings.presentation ? name : safeDisplay(c.title || textValue(run.prompt)); button.addEventListener('click', () => select(run.id)); children.append(button);
    }
    container.append(children); list.append(container);
  }
  const debates = renderDebates(list, snapshot, scope, filter, groupOpen, select, id=>popup ? api.debate(id) : navigate('debate',id));
  shown += debates.shown;
  const focus = focusedConversation ? [...list.querySelectorAll('.task')].find(el => el.dataset.conversationId === focusedConversation)
    : focusedGroup ? [...list.querySelectorAll('summary')].find(el => el.dataset.groupKey === focusedGroup) : null;
  focus?.focus({ preventScroll: true }); list.scrollTop = top;
  $('empty').hidden = !!shown;
  $('empty').querySelector('h2').textContent = filter ? 'No matching conversations' : scope === 'active' ? 'Nothing running' : scope === 'attention' ? 'Nothing needs attention' : 'No conversations yet';
  $('empty').querySelector('p').textContent = filter ? 'Try a different search.' : snapshot.error || (scope === 'all' ? 'Tasks you start here or through MCP appear here.' : 'Your other conversations are in All.');
  const active = new Set(standalone.filter(r=>ACTIVE.has(r.status)).map(r=>r.conversationId)).size + debates.active;
  document.querySelector('[data-scope=active]').textContent = active ? `Active ${active}` : 'Active';
}
function message(label, text, at, className, truncated) {
  text = String(text ?? '');
  const item = node('article', `message ${className ?? ''}`), heading = node('div', 'message-label', label);
  heading.append(node('time', '', time(at)));
  const content = node('div', 'message-text', snapshot.settings.presentation ? 'Content hidden for screen sharing.' : text);
  if (className !== 'prompt' && !snapshot.settings.presentation) formatReply(content, safeDisplay(text));
  item.append(heading, content);
  if (className === 'prompt' && !snapshot.settings.presentation && (text.length > 240 || text.split('\n').length > 4)) {
    const key = `${detail.run.id}:${at}:${label}`;
    const expanded = expandedPrompts.get(key) === true;
    content.classList.toggle('clamped', !expanded);
    const toggle = node('button', 'show-prompt', expanded ? 'Show less' : 'Show all'); toggle.setAttribute('aria-expanded', String(expanded));
    toggle.addEventListener('click', () => {
      const timeline = $('timeline');
      const following = timeline.scrollHeight - timeline.clientHeight - timeline.scrollTop < 50;
      const closed = content.classList.toggle('clamped');
      toggle.textContent = closed ? 'Show all' : 'Show less';
      toggle.setAttribute('aria-expanded', String(!closed));
      expandedPrompts.set(key, !closed);
      measurePrompts();
      if (following && content.scrollHeight < timeline.clientHeight) timeline.scrollTop = timeline.scrollHeight;
    });
    item.append(toggle);
  }
  if (truncated) item.append(node('div', 'truncated', 'Preview shortened. The original is available in the native conversation.'));
  return item;
}
function measurePrompts() {
  for (const toggle of $('timeline').querySelectorAll('.show-prompt')) {
    const content = toggle.previousElementSibling;
    toggle.hidden = content.classList.contains('clamped') && content.clientHeight > 0 && content.scrollHeight <= content.clientHeight + 1;
  }
}
new ResizeObserver(measurePrompts).observe($('timeline'));
function activity(event) {
  const item = node('details', 'activity');
  const data = event.data ?? {};
  const label = activityLabel(event);
  item.append(node('summary', '', `${label}${!snapshot.settings.presentation && data.summary ? ` · ${data.summary}` : ''}${data.decision ? ` · ${data.decision}` : ''}${data.exitCode != null ? ` · exit ${data.exitCode}` : ''}`));
  item.append(node('pre', '', snapshot.settings.presentation ? 'Details hidden.' : typeof data === 'string' ? data : JSON.stringify(data, null, 2)));
  if (event.truncated) item.append(node('div', 'truncated', 'Activity preview shortened.'));
  return item;
}
function renderDetail(force = false, scrollTo) {
  if (!detail) return;
  respond(detail, snapshot.settings.presentation || snapshot.legacy || !!snapshot.error, select, id=>navigate('debate',id), loadDetail);
  const { heartbeatAt: _heartbeat, updatedAt: _updated, ...displayRun } = detail.run;
  const key = JSON.stringify([displayRun, detail.turns?.map(r => [r.id, r.status]), detail.conversation, detail.completion, detail.permissions, events, snapshot.settings.presentation, stale(detail.run.id), detail.limitedByBudget, detail.mayHaveMore]);
  if (key === lastDetail && !force) return;
  const { run, conversation: c } = detail;
  $('detail-empty').hidden = true; $('detail').hidden = false;
  $('detail-label').textContent = title(run);
  $('detail-label').title = snapshot.settings.presentation ? '' : safeDisplay(c.title || textValue(run.prompt));
  const route = $('detail-route'); route.hidden = false;
  route.textContent = safeDisplay(snapshot.settings.presentation ? 'Origin hidden for screen sharing' : c.origin
    ? c.origin.title ? `From ${runtimeName(c.origin.runtime)} chat “${c.origin.title}”` : `From a ${runtimeName(c.origin.runtime)} chat`
    : `In ${c.sourceCwd?.replaceAll('\\', '/').split('/').filter(Boolean).at(-1) || 'project'}`);
  route.title = snapshot.settings.presentation ? '' : c.origin ? 'Origin reported by the calling agent' : c.sourceCwd || '';
  const host = !snapshot.settings.presentation && hostTarget(c.origin);
  if (host) {
    const link = button(host.label, async b=>{ b.textContent = await api.host(run.id) }, 'link host-link');
    link.title = host.url ? 'Open the Codex chat reported by the host' : 'Use in the original project after the host is idle';
    const description = node('span','origin-name',route.textContent);
    route.replaceChildren(description,link);
  }
  $('detail-meta').textContent = safeDisplay(`${runtimeName(c.runtime)} · ${modelName(run.model)} · ${run.effort} effort${c.fork ? ' · Fork' : ''}`);
  $('detail-meta').prepend(logo(c.runtime));
  $('detail-meta').title = c.origin ? '' : 'The originating chat was not recorded for this conversation.';
  const turns = $('turns'), turnKey = JSON.stringify([detail.turns?.map(r => [r.id, r.status]), run.id, c.runCount]);
  if (turns.dataset.key !== turnKey) {
    turns.replaceChildren();
    for (const [i, item] of (detail.turns ?? [run]).entries()) {
      const option = node('option', '', `Turn ${Math.max(1, c.runCount - i)} of ${c.runCount} · ${runLabel(item)}${i === 0 ? ' (latest)' : ''}`);
      option.value = item.id; turns.append(option);
    }
    if (![...turns.options].some(o => o.value === run.id)) { const option = node('option', '', 'Earlier turn'); option.value = run.id; turns.append(option); }
    turns.title = c.runCount > 100 ? 'Showing the latest 100 turns. Full history is available through your host agent.' : 'Choose an earlier turn in this conversation';
    turns.value = run.id; turns.disabled = (detail.turns?.length ?? 1) <= 1;
    turns.dataset.key = turnKey;
  }
  turns.closest('label').hidden = c.runCount <= 1;
  $('copy-reply').hidden = snapshot.settings.presentation || !run.result;
  $('copy-reply').textContent = 'Copy reply';
  if (c.fork) {
    const link = node('button', 'fork-link', 'View source conversation');
    link.addEventListener('click', () => select(c.fork.runId)); $('detail-meta').append(link);
  }
  $('stop').hidden = !ACTIVE.has(run.status) || snapshot.settings.presentation || !!snapshot.legacy;
  $('stop').disabled = run.cancelRequested === true;
  $('stop').textContent = run.cancelRequested ? 'Stopping…' : 'Stop';
  $('detail-status').textContent = stale(run.id) ? 'No recent heartbeat · check host chat' : runLabel(run);
  const elapsed = run.startedAt && run.finishedAt ? Math.max(0, Math.round((run.finishedAt - run.startedAt) / 1000)) : null;
  if (elapsed > 0) $('detail-status').textContent += ` · ${elapsed}s`;
  const tokens = run.usage?.turn?.tokens;
  const count = n => Number.isSafeInteger(n) && n >= 0 ? n.toLocaleString() : null;
  const input = count(tokens?.input), output = count(tokens?.output), session = count(run.usage?.cumulative?.tokens?.total);
  const usageText = tokens ? [input && `${input} in`, output && `${output} out`].filter(Boolean).join(' · ')
    : session ? `${session} session tokens` : '';
  const timeline = $('timeline'), atBottom = timeline.scrollHeight - timeline.clientHeight - timeline.scrollTop < 50, previous = timeline.scrollTop;
  if (!force && renderedRun === run.id && (!atBottom || (timeline.contains(window.getSelection()?.anchorNode) && window.getSelection()?.toString()))) { $('jump-latest').hidden = false; return; }
  if (!scrollTo && renderedRun === run.id && renderedActive && !ACTIVE.has(run.status) && atBottom) scrollTo = 'initial';
  lastDetail = key; renderedRun = run.id; renderedActive = ACTIVE.has(run.status); $('jump-latest').hidden = true;
  const open = timeline.dataset.run === run.id ? [...timeline.querySelectorAll('details[open]')].map(el => el.dataset.seq) : [];
  timeline.dataset.run = run.id;
  const fragment = document.createDocumentFragment();
  if (detail.mayHaveMore) fragment.append(node('div', 'truncated', 'Earlier activity is hidden from this preview.'));
  fragment.append(message('Prompt', textValue(run.prompt), run.createdAt, 'prompt', run.prompt?.truncated));
  let actions = [];
  function flushActions() {
    if (!actions.length) return;
    const group = node('details', 'action-group'); group.dataset.seq = `group-${actions[0].seq}`;
    group.open = open.includes(group.dataset.seq);
    group.append(node('summary', '', `${actions.length} ${actions.length === 1 ? 'action' : 'actions'}`));
    for (const event of actions) { const item = activity(event); item.dataset.seq = String(event.seq); item.open = open.includes(item.dataset.seq); group.append(item); }
    fragment.append(group); actions = [];
  }
  for (const event of replyEvents(events, run.result)) {
    if (event.type === 'delegation_origin') continue;
    if (event.type === 'text') {
      flushActions(); fragment.append(message(runtimeName(c.runtime), textValue(event.data), event.at, '', event.data?.truncated || event.truncated));
    } else if (event.type === 'steering' && event.data?.status === 'pending') {
      flushActions(); fragment.append(message('Instruction update', event.data?.text ?? 'Instruction sent to the active agent.', event.at, 'prompt', event.truncated));
    } else actions.push(event);
  }
  flushActions();
  if (stale(run.id)) fragment.append(node('div', 'waiting', 'The worker has not sent a heartbeat recently. This saved status may be out of date. Check the task in your host chat.'));
  if (run.status === 'needs_input') fragment.append(node('div','waiting','This task is waiting for your input.'));
  if (run.errorCode) fragment.append(node('div', 'waiting run-error', `This run needs checking: ${run.errorCode.replaceAll('_', ' ')}. Open its host chat for recovery options.`));
  if (run.result) fragment.append(message(runtimeName(c.runtime), textValue(run.result), run.finishedAt, 'result', run.result?.truncated));
  if (!snapshot.settings.presentation && !ACTIVE.has(run.status)) {
    const summary = outcome(detail.completion);
    if (summary) {
      summary.open = open.includes('outcome');
      const reply = fragment.querySelector('.result');
      if (reply) reply.querySelector('.message-label').after(summary);
      else fragment.append(summary);
    }
  }
  if (usageText) fragment.append(node('div', 'usage', usageText));
  const copyButton = $('copy-reply');
  document.querySelector('.transcript-toolbar').append(copyButton);
  timeline.replaceChildren(fragment);
  measurePrompts();
  if (run.result) timeline.querySelector('.result .message-label')?.append(copyButton);
  if (scrollTo === 'initial' && !ACTIVE.has(run.status)) {
    const reply = timeline.querySelector('.run-error') ?? timeline.querySelector('.result');
    timeline.scrollTop = reply ? reply.getBoundingClientRect().top - timeline.getBoundingClientRect().top + timeline.scrollTop - 22 : timeline.scrollHeight;
  } else timeline.scrollTop = scrollTo === 'start' ? 0 : scrollTo === 'end' || scrollTo === 'initial' || atBottom ? timeline.scrollHeight : previous;
  $('more-row').hidden = !detail.mayHaveMore;
  $('load-more').disabled = eventLimit >= 500 || detail.limitedByBudget;
  $('load-more').textContent = eventLimit >= 500 || detail.limitedByBudget ? 'Recent activity shown. Full history is in your host chat.' : 'Show earlier activity';
}
async function loadDetail() {
  if (!selected) return;
  if (loading) { again = true; return; }
  const token = generation, runId = selected; loading = true;
  try {
    const value = await api.detail(runId, eventLimit);
    if (token !== generation) return;
    $('notice').hidden = true;
    detail = value;
    renderList();
    events = value.events;
    const scroll = nextScroll; nextScroll = undefined;
    renderDetail(!!scroll, scroll);
  } catch (error) { if (token === generation) errorMessage(error); }
  finally { loading = false; if (again) { again = false; void loadDetail(); } }
}
function select(id) {
  if (page) navigate(null);
  if (selected !== id) {
    selected = id; generation++; events = []; eventLimit = 80; detail = null; lastDetail = ''; nextScroll = 'initial'; $('jump-latest').hidden = true;
    $('detail').hidden = true; $('stop').hidden = true; $('detail-empty').hidden = true;
  }
  document.body.classList.add('detail-open');
  renderList(); void loadDetail();
}
function receive(value) {
  const upgraded = snapshot.legacy && !value.legacy && !value.error;
  $('separate-label').hidden = !value.settings.separate || popup;
  const privacyChanged = snapshot.settings.presentation !== value.settings.presentation;
  snapshot = value;
  $('nav').hidden = popup || value.settings.presentation;
  $('legacy').hidden = !value.legacy || value.settings.presentation || popup;
  $('compact-legacy').hidden = !value.legacy || value.settings.presentation || !popup;
  if (privacyChanged && value.settings.presentation) {
    $('sheet').close(); $('sheet').replaceChildren();
    $('workbench').replaceChildren(); $('workbench').hidden = true; page = null;
    $('search').value = filter = ''; $('notice').hidden = true;
    if (!selected) { $('detail-empty').hidden = false; document.body.classList.remove('detail-open'); }
  }
  $('shortcut').checked = !!value.settings.shortcut;
  $('keys').textContent = value.settings.platform==='darwin' ? '⌃ ⌥ B' : 'Ctrl + Alt + B';
  $('shortcut-help').hidden = !value.settings.shortcutConflict;
  $('notifications').checked = !!value.settings.notifications;
  $('notifications').disabled = !value.settings.canNotify;
  $('notification-help').hidden = !!value.settings.canNotify;
  $('notification-help').textContent = value.settings.platform === 'linux' ? 'Notifications are unavailable on this desktop.' : 'Notifications require an installed desktop build on this system.';
  $('presentation').checked = !!value.settings.presentation;
  $('pin').disabled = !value.settings.canPin;
  $('pin').title = value.settings.canPin ? 'Keep window on top' : 'Always on top is unavailable on this desktop';
  $('pin').setAttribute('aria-pressed', String(value.settings.pinned));
  if (value.dashboardScope && !$('sheet').open) {
    $('preferences').hidden = true;
    $('preferences-toggle').setAttribute('aria-expanded', 'false');
    $('search').value = filter = '';
    document.querySelector('[data-scope="' + value.dashboardScope + '"]').click();
    if (popup) document.body.classList.remove('detail-open');
    $('task-list').scrollTop = 0;
  }
  if (value.selectDebateId && !value.settings.presentation && !$('sheet').open) navigate('debate',value.selectDebateId);
  else if (value.selectRunId && !$('sheet').open) select(value.selectRunId);
  else if (upgraded && page) navigate(page);
  if (!popup && !initialized && !page && !selected && !value.settings.presentation) navigate('new-task');
  initialized = true;
  if (value.error && selected) errorMessage(value.error, 'snapshot');
  else if (noticeSource === 'snapshot') { $('notice').hidden = true; noticeSource = undefined; }
  renderList();
  // Privacy preferences must apply even if the ledger becomes unreadable.
  renderDetail(privacyChanged);
  if (selected) void loadDetail();
}
for (const button of document.querySelectorAll('[data-scope]')) button.addEventListener('click', () => {
  scope = button.dataset.scope;
  for (const other of document.querySelectorAll('[data-scope]')) other.setAttribute('aria-pressed', String(other === button));
  renderList();
});
$('turns').addEventListener('change', () => select($('turns').value));
$('copy-reply').addEventListener('click', async () => {
  try { await api.copy(textValue(detail?.run.result)); $('copy-reply').textContent = 'Copied'; }
  catch (error) { errorMessage(error); }
});
$('search').addEventListener('input', event => { filter = event.target.value.toLowerCase().trim(); renderList(); });
$('back').addEventListener('click', () => document.body.classList.remove('detail-open'));
$('hide').addEventListener('click', () => api.hide());
$('quit').addEventListener('click', () => api.quit());
$('pop-out').addEventListener('click', () => api.popOut(document.body.classList.contains('detail-open') ? selected : undefined));
$('pin').addEventListener('click', () => api.pin().catch(errorMessage));
$('stop').addEventListener('click', async () => { try { await api.cancel(selected); await loadDetail(); } catch (e) { errorMessage(e); } });
$('jump-latest').addEventListener('click', () => { nextScroll = 'end'; eventLimit = 80; void loadDetail(); });
$('load-more').addEventListener('click', () => { nextScroll = 'start'; eventLimit = Math.min(500, eventLimit + 80); void loadDetail(); });
$('preferences-toggle').addEventListener('click', () => { $('preferences').hidden = !$('preferences').hidden; $('preferences-toggle').setAttribute('aria-expanded', String(!$('preferences').hidden)); });
for (const name of ['notifications', 'shortcut', 'presentation']) $(name).addEventListener('change', () => api.preferences({ [name]: $(name).checked }).catch(errorMessage));
document.addEventListener('keydown', event => {
  if ($('sheet').open) return;
  if (!popup && (event.metaKey || event.ctrlKey) && event.key.toLowerCase()==='n') { event.preventDefault(); navigate('new-task'); return; }
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'f') { event.preventDefault(); $('search').focus(); return; }
  if (event.key === 'Escape') { if (!$('preferences').hidden) { $('preferences').hidden = true; $('preferences-toggle').setAttribute('aria-expanded', 'false'); $('preferences-toggle').focus(); return; } if (document.body.classList.contains('detail-open')) document.body.classList.remove('detail-open'); else api.hide(); }
});
api.subscribe(receive);
api.overview().then(receive).catch(errorMessage);
