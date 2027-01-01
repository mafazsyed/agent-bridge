import test from 'node:test';
import assert from 'node:assert/strict';
import { conversationGroups, conversationTitle, replyEvents, runLabel } from '../conversation-model.mjs';
const c = (id, origin = null) => ({ id, runtime: 'claude', title: `Task ${id}`, sourceCwd: '/project', origin });
const r = (id, conversationId, status, time = 1) => ({ id, conversationId, status, createdAt: time, updatedAt: time, model: 'opus', prompt: { text: `Turn ${id}` } });
test('one conversation row spans multiple runs and a pending input wins over queued follow-ups', () => {
  const groups = conversationGroups({ conversations: [c('a')], runs: [r('3', 'a', 'queued', 3), r('2', 'a', 'needs_input', 2), r('1', 'a', 'succeeded')] });
  assert.equal(groups[0].items.length, 1); assert.equal(groups[0].items[0].current.id, '2'); assert.equal(groups[0].items[0].title, 'Task a');
});
test('only explicit identities group host chats; same title and cross-runtime ids stay separate', () => {
  const origin = { runtime: 'codex', conversationId: 'source', title: 'Same title' };
  const conversations = [c('a', origin), c('b', origin), c('c', { ...origin, conversationId: undefined }), c('d', { ...origin, conversationId: undefined }), c('e', { ...origin, runtime: 'claude' }), c('f')];
  const groups = conversationGroups({ conversations, runs: conversations.map(x => r(x.id, x.id, 'succeeded')) });
  assert.equal(groups.length, 5); assert.equal(groups.find(g => g.items.length === 2).items[0].conversation.origin.conversationId, 'source');
  assert.equal(groups.find(g => !g.origin).items[0].conversation.id, 'f');
});
test('filters hide resolved old failures and find models, originating titles and earlier prompts', () => {
  const snapshot = { conversations: [c('a', { runtime: 'codex', title: 'Navigation' })], runs: [r('new', 'a', 'succeeded', 2), r('old', 'a', 'failed')] };
  assert.equal(conversationGroups(snapshot, { scope: 'attention' }).length, 0);
  assert.equal(conversationGroups(snapshot, { scope: 'active' }).length, 0);
  for (const filter of ['navigation', 'opus', 'turn old']) assert.equal(conversationGroups(snapshot, { filter }).length, 1);
  snapshot.settings = { presentation: true };
  assert.equal(conversationGroups(snapshot, { filter: 'navigation' }).length, 0);
  assert.equal(conversationGroups(snapshot, { filter: 'turn old' }).length, 0);
});
test('final reply deduplication preserves repeated earlier replies and distinct output', () => {
  const events = [{ type: 'text', data: { text: 'Done' } }, { type: 'tool' }, { type: 'text', data: { text: 'Done' } }];
  assert.deepEqual(replyEvents(events, { text: 'Done' }), events.slice(0, 2));
  assert.deepEqual(replyEvents(events, { text: 'Different' }), events);
  assert.equal(conversationTitle(c('a'), {}, true), 'Conversation content hidden');
});
test('quota reason does not hide uncertainty or override active state', () => {
  assert.equal(runLabel({ status: 'unknown', stopReason: 'allowance_exhausted' }), 'Usage limit reached · check outcome');
  assert.equal(runLabel({ status: 'running', stopReason: 'allowance_exhausted' }), 'Working');
});

test('display titles shorten boilerplate without inventing a task or damaging paths', async () => {
  const { shortTitle } = await import('../conversation-model.mjs');
  assert.equal(shortTitle('Independently review the auth migration. Read only.'), 'Review the auth migration');
  assert.equal(shortTitle('Read only. Review src/auth.ts before changing it.'), 'Review src/auth.ts before changing it');
  assert.equal(shortTitle('Read-only review of X'), 'Read-only review of X');
  assert.equal(shortTitle('Review e.g. auth.ts and config.json. Then test.'), 'Review e.g. auth.ts and config.json');
  assert.equal(shortTitle('Do not modify this file.'), 'Do not modify this file');
  assert.equal(shortTitle('You are a reviewer. Please check authentication.'), 'Check authentication');
  assert.equal(shortTitle(''), '');
});
test('old failures stay in Attention but no longer bury current work, with heartbeat-independent order', () => {
  const now = 200000000, conversations = ['old', 'recent', 'active', 'done'].map(id => c(id));
  const runs = [r('old', 'old', 'failed', 1), r('recent', 'recent', 'failed', now - 1000), r('active', 'active', 'running', now - 2000), r('done', 'done', 'succeeded', now - 500)];
  runs[0].updatedAt = now;
  const snapshot = { conversations, runs };
  assert.deepEqual(conversationGroups(snapshot, { now })[0].items.map(i => i.current.id), ['recent', 'active', 'done', 'old']);
  assert.equal(conversationGroups(snapshot, { now, scope: 'attention' })[0].items.length, 2);
  snapshot.staleRunIds = ['active'];
  assert.equal(conversationGroups(snapshot, { now, scope: 'attention' })[0].items.length, 3);
});
test('unknown source runtime is kept as detail metadata, and duplicate project names are disambiguated', () => {
  const a = { ...c('a', { runtime: 'codex' }), sourceCwd: '/one/client' };
  const b = { ...c('b'), sourceCwd: '/two/client' };
  const d = { ...c('d'), sourceCwd: '/one/client' };
  const groups = conversationGroups({ conversations: [a, b, d], runs: [r('a', 'a', 'succeeded'), r('b', 'b', 'succeeded'), r('d', 'd', 'succeeded')] });
  assert.deepEqual(groups.map(g => g.title).sort(), ['one/client', 'two/client']);
  assert.equal(groups.find(g => g.title === 'one/client').items.length, 2);
  assert.equal(groups.find(g => g.title === 'one/client').origin, null);
  assert.equal(a.origin.runtime, 'codex');
});
test('dates show the year for previous years while today remains compact', async () => {
  const { dateLabel } = await import('../conversation-model.mjs');
  const now = new Date(2026, 10, 3, 15, 30).getTime();
  assert.match(dateLabel(new Date(2025, 10, 3).getTime(), now, true), /2025/);
  assert.doesNotMatch(dateLabel(now, now, true), /2026/);
});

test('search still finds the original title when its first run is outside the overview window', () => {
  const snapshot = { conversations: [{ ...c('old'), title: 'Review auth. Use LEGACY_MARKER as the fixture.' }], runs: [r('latest', 'old', 'succeeded')] };
  assert.equal(conversationGroups(snapshot, { filter: 'LEGACY_MARKER' }).length, 1);
  snapshot.settings = { presentation: true };
  assert.equal(conversationGroups(snapshot, { filter: 'LEGACY_MARKER' }).length, 0);
});

test('short titles preserve case-sensitive commands, paths and product names', async () => {
  const { shortTitle } = await import('../conversation-model.mjs');
  for (const text of ['npm test fails', 'desktop/foo.ts is missing', 'iOS layout issue']) assert.equal(shortTitle(text), text);
  assert.equal(shortTitle('Independently and critically review the patch.'), 'Review the patch');
});
