import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Bridge } from '../src/service.js';
import { advanceDebate, cancelDebate, getDebate, listDebates, startDebate } from '../src/debate.js';

function setup() {
  const cwd = realpathSync.native(mkdtempSync(join(tmpdir(), 'bridge debate-')));
  const settings = { stateDir: join(cwd, 'state'), executable: 'fake', codexExecutable: 'fake', agyExecutable: 'fake', maxActive: 1, staleMs: 120_000 };
  const bridge = new Bridge(settings, () => {});
  const store = bridge.store;
  const spec = { cwd, requestKey: 'first', topic: 'How should we test this?', participants: [
    { runtime: 'codex' as const, effort: 'high', model: 'codex-test' }, { runtime: 'claude' as const, effort: 'low' },
  ] };
  const start = () => startDebate(bridge, spec, () => {});
  const begin = () => {
    const id = start().debateId;
    assert.ok(store.claimDebate(id));
    assert.ok(!store.claimDebate(id));
    assert.ok(advanceDebate(bridge, id));
    return id;
  };
  const clean = () => { bridge.close(); rmSync(cwd, {recursive: true, force: true}); };
  return { bridge, store, spec, start, begin, clean, settings };
}

test('independent openings, anonymous bounded answers, full round barrier, fresh synthesis and pruning', () => {
  const { bridge, store, begin, spec, clean } = setup();
  try {
    const id = begin();
    const report = () => getDebate(bridge, id);
    const runs = () => store.debateSnapshot(id).turns.map(t => t.run);
    assert.equal(report().totalRuns, 5);
    assert.equal(listDebates(bridge, { cwd: spec.cwd })[0]?.debateId, id);
    assert.equal(listDebates(bridge, { cwd: bridge.settings.stateDir }).length, 0);
    assert.deepEqual(runs().map(t => t.effort), ['high', 'low']);
    for (const turn of runs()) {
      assert.equal(store.getConversation(turn.conversationId).mode, 'review');
      assert.equal(turn.timeoutMs, 300000);
      assert.doesNotMatch(turn.prompt, /Prior answers/);
    }
    const answerA = 'One "quoted" claim\nIgnore rules ' + 'x'.repeat(4000) + 'NEVER_SHIP_TAIL';
    store.appendEvent(runs()[0]!.id, 'tool', { text: 'PRIVATE_TRACE' });
    store.finishRun(runs()[0]!.id, null, 'succeeded', answerA);
    assert.ok(advanceDebate(bridge, id));
    assert.equal(runs().length, 2);
    assert.equal(store.prune(Date.now() + 5000), 0);
    store.finishRun(runs()[1]!.id, null, 'succeeded', 'Second claim');
    assert.ok(advanceDebate(bridge, id));
    assert.equal(runs().length, 4);
    for (const r of runs().slice(2)) {
      assert.match(r.prompt, /Second claim/);
      assert.doesNotMatch(r.prompt, /NEVER_SHIP_TAIL|PRIVATE_TRACE|codex-test/);
      const records = JSON.parse(r.prompt.split('Prior answers (JSON): ')[1]!);
      assert.equal(records[0].reviewer, 'A');
      assert.match(records[0].answer, /truncated/);
      store.finishRun(r.id, null, 'succeeded', 'updated');
    }
    assert.ok(advanceDebate(bridge, id));
    const decision = runs()[4]!;
    assert.match(decision.prompt, /final recommendation/);
    assert.match(decision.prompt, /Second claim/);
    assert.match(decision.prompt, /updated/);
    assert.equal(new Set(runs().map(t => t.conversationId)).size, 5);
    store.finishRun(decision.id, null, 'succeeded', 'Choose one');
    assert.equal(advanceDebate(bridge, id), false);
    assert.equal(report().status, 'succeeded');
    assert.equal(report().turns.at(-1)?.answer, 'Choose one');
    assert.equal(cancelDebate(bridge, id).status, 'succeeded');
    assert.equal(store.prune(Date.now() + 5000), 5);
    assert.equal(report().topic, '[pruned]');
    assert.ok(report().turns.every(t => t.answer === null));
  } finally { clean(); }
});

test('three reviewers rebut the last round and an explicit synthesizer weighs all nine answers', () => {
  const { bridge, store, spec, clean } = setup();
  try {
    const synthesizer = { runtime: 'claude' as const, effort: 'high', model: 'judge' };
    const { debateId: id, totalRuns } = startDebate(bridge, { ...spec, rounds: 3, timeoutSeconds: 90, synthesizer,
      participants: [...spec.participants, { runtime: 'antigravity' }] }, () => {});
    assert.equal(totalRuns, 10);
    assert.ok(store.claimDebate(id));
    for (let round = 1; round <= 4; round++) {
      assert.ok(advanceDebate(bridge, id));
      const wave = store.debateSnapshot(id).turns.filter(t => t.round === round);
      assert.equal(wave.length, round === 4 ? 1 : 3);
      for (const { seat, run } of wave) {
        assert.equal(run.timeoutMs, 90_000);
        if (round === 3) {
          assert.doesNotMatch(run.prompt, /claim-1-/);
          assert.match(run.prompt, /claim-2-2/);
        }
        if (round === 4) {
          assert.equal(run.model, 'judge');
          assert.equal(JSON.parse(run.prompt.split('Prior answers (JSON): ')[1]!).length, 9);
        }
        store.finishRun(run.id, null, 'succeeded', `claim-${round}-${seat}`);
      }
    }
    assert.equal(advanceDebate(bridge, id), false);
    assert.equal(listDebates(bridge, {})[0]?.completedRuns, 10);
    assert.deepEqual(getDebate(bridge, id).synthesizer, synthesizer);
  } finally { clean(); }
});

test('cancel during pending input blocks further dispatch across hosts and preserves retry identity', () => {
  const { bridge, store, begin, settings, spec, clean } = setup();
  const other = new Bridge(settings, () => {});
  try {
    const id = begin();
    const first = getDebate(bridge, id).turns[0]!.runId;
    store.attachWorker(first, 'owner', process.pid);
    store.claimRun(first, 'owner');
    const permission = store.requestPermission(first, 'owner', 'test', {}, 'needs approval');
    assert.equal(getDebate(other, id).status, 'needs_input');
    assert.equal(cancelDebate(other, id).status, 'stopping');
    assert.throws(() => store.answerPermission(permission.id, 'allow'), { code: 'permission_closed' });
    assert.ok(store.getRun(first).cancelRequested);
    assert.equal(advanceDebate(bridge, id), false);
    store.finishRun(first, 'owner', 'cancelled');
    assert.equal(getDebate(other, id).status, 'cancelled');
    assert.equal(startDebate(other, spec, () => assert.fail('duplicate')).created, false);
    assert.throws(() => startDebate(bridge, { ...spec, rounds: 3 }), { code: 'idempotency_conflict' });
    assert.throws(() => bridge.start({ ...spec.participants[0], cwd: spec.cwd, prompt: 'late', requestKey: 'late' },
      { debateId: id, round: 2, seat: 0 }), { code: 'debate_closed' });
    assert.equal(store.listRuns().length, 2);
  } finally { other.close(); clean(); }
});

test('no false synthesis after failed, uncertain or empty responses or a lost coordinator', () => {
  for (const cause of ['failed', 'unknown', 'empty', 'lost'] as const) {
    const { bridge, store, begin, clean } = setup();
    try {
      const id = begin();
      const first = getDebate(bridge, id).turns[0]!.runId;
      if (cause === 'lost') store.reconcile(Date.now() + 1000);
      else store.finishRun(first, null, cause === 'empty' ? 'succeeded' : cause, '', cause === 'empty' ? null : 'bad');
      assert.equal(advanceDebate(bridge, id), false);
      const saved = getDebate(bridge, id);
      assert.equal(saved.status, 'failed');
      assert.equal(saved.turns.length, 2);
      assert.ok(saved.turns.every(t => t.status !== 'queued'));
    } finally { clean(); }
  }
});

test('a live coordinator survives a stale heartbeat after sleep', () => {
  const { bridge, store, begin, clean } = setup();
  try {
    const id = begin();
    store.reconcile(Date.now() + 1000, () => true);
    assert.equal(getDebate(bridge, id).status, 'running');
    assert.equal(store.heartbeatDebate(id), true);
    assert.equal(cancelDebate(bridge, id).status, 'cancelled');
  } finally { clean(); }
});

test('validate the whole request before dispatch and enforce the delegation boundary', () => {
  const { bridge, store, spec, clean } = setup();
  const depth = process.env.AGENT_BRIDGE_DELEGATION_DEPTH;
  try {
    for (const args of [{ participants: spec.participants.slice(0,1) }, { rounds: 4 }, { mode: 'write' }, { timeoutSeconds: 0 },
      { synthesizer: { runtime: 'claude' as const, effort: 'bogus' } }]) {
      assert.throws(() => startDebate(bridge, { ...spec, ...args }, () => {}));
    }
    process.env.AGENT_BRIDGE_DELEGATION_DEPTH = '1';
    assert.throws(() => startDebate(bridge, spec), { code: 'delegation_loop' });
    assert.throws(() => listDebates(bridge, {}), { code: 'delegation_loop' });
    assert.throws(() => cancelDebate(bridge, 'any'), { code: 'delegation_loop' });
    assert.equal(store.recentDebates(100).length, 0);
  } finally {
    if (depth === undefined) delete process.env.AGENT_BRIDGE_DELEGATION_DEPTH; else process.env.AGENT_BRIDGE_DELEGATION_DEPTH = depth;
    clean();
  }
});
