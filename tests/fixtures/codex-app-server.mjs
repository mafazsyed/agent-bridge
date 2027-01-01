import { appendFileSync, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { spawn } from 'node:child_process';
const [scenario, record] = process.argv.slice(2);
let threadId = scenario === 'debate' ? 'native-' + process.pid : 'native-thread'; const turnId = 'native-turn';
let next = 1000; const requests = new Map();
const send = m => process.stdout.write(JSON.stringify(m) + '\n');
const notify = (method, params) => send({ method, params });
const reply = (m, result) => send({ id: m.id, result });
const ask = (method, params) => new Promise(resolve => { const id = ++next; requests.set(id, resolve); send({ id, method, params }); });
const model = { id: 'native-model', model: 'native-model', displayName: 'Fixture', description: 'Fixture', isDefault: true, defaultReasoningEffort: 'high', supportedReasoningEfforts: [{ reasoningEffort: 'high', description: 'High' }, { reasoningEffort: 'low', description: 'Low' }] };
if (scenario === 'persistent-default') model.supportedReasoningEfforts.push({ reasoningEffort: 'persistent', description: 'Persistent' });
if (scenario.startsWith('speed-')) model.serviceTiers = [
  { id: 'priority', name: 'Fast', description: 'Faster generation' },
  { id: 'ultrafast', name: 'Ultrafast', description: 'Fastest generation' },
];
const complete = (status = 'completed') => {
  notify('item/completed', { threadId, turnId, item: { id: 'answer', type: 'agentMessage', phase: 'final_answer', text: 'native result' } });
  notify('turn/completed', { threadId, turn: { id: turnId, status, items: [] } });
};
createInterface({ input: process.stdin }).on('line', async line => {
  const m = JSON.parse(line); appendFileSync(record, line + '\n');
  if (!m.method) { requests.get(m.id)?.(m.result ?? m.error); requests.delete(m.id); return; }
  switch (m.method) {
    case 'configRequirements/read': send({ id: m.id, error: { code: -32601, message: 'Localized unsupported request' } }); break;
    case 'initialize': if (scenario === 'startup-hang') break; reply(m, { userAgent: 'fixture/1' }); break;
    case 'account/read': reply(m, { account: scenario === 'signed-out' ? null : { type: 'chatgpt' }, requiresOpenaiAuth: true }); break;
    case 'account/rateLimits/read': reply(m, { rateLimits: { limitId: 'codex', primary: { usedPercent: 12, resetsAt: 1790000000, windowDurationMins: 300 } }, accountId: 'PRIVATE' }); break;
    case 'config/read': reply(m, { config: { model: 'native-model', model_reasoning_effort: scenario === 'persistent-default' ? 'persistent' : 'high',
      features: { apps: true, plugins: true, hooks: true, multi_agent: true, browser_use: true, computer_use: true, request_permissions_tool: true },
      skills: { bundled: { enabled: true }, include_instructions: true }, web_search: 'live',
      mcp_servers: { 'bridge.with.dot': { command: 'must-not-start' } } } }); break;
    case 'model/list': {
      if (scenario === 'catalogue-refresh') {
        const models = JSON.parse(readFileSync(record + '.models.json', 'utf8'));
        const offset = m.params.cursor ? Number(m.params.cursor) : 0;
        reply(m, { data: models.slice(offset, offset + 1), nextCursor: offset + 1 < models.length ? String(offset + 1) : null });
      } else reply(m, { data: m.params.cursor ? [] : [model], nextCursor: m.params.cursor ? null : 'page2' });
      break;
    }
    case 'thread/goal/get': {
      if (scenario === 'goal-unsupported') { send({ id: m.id, error: { code: -32601, message: 'unsupported method' } }); break; }
      reply(m, { goal: scenario === 'goal-active' ? { threadId: m.params.threadId, status: 'active' } : null }); break;
    }
    case 'thread/start': case 'thread/resume': case 'thread/fork': {
      if (m.method === 'thread/fork') {
        if (scenario === 'fork-unsupported' || scenario === 'fork-missing') { send({ id: m.id, error: { code: scenario === 'fork-unsupported' ? -32601 : -32602, message: scenario === 'fork-missing' ? 'thread not found' : 'unsupported method' } }); break; }
        threadId = scenario === 'fork-same-id' ? m.params.threadId : 'fork-thread';
      } else if (m.method === 'thread/resume') threadId = m.params.threadId;
      if (scenario === 'before-dispatch-crash') { process.exit(1); break; }
      const profile = m.params.permissions ? m.params.config.permissions[m.params.permissions] : null;
      const folderRoots = profile ? Object.entries(profile.filesystem).filter(([, access]) => access?.['.'] === 'write').map(([path]) => path) : [];
      const write = profile ? folderRoots.length > 0 : m.params.sandbox === 'workspace-write';
      reply(m, { thread: { id: scenario === 'wrong-resume' ? 'other-thread' : threadId }, model: m.params.model,
        runtimeWorkspaceRoots: scenario === 'fork-roots' ? ['/wrong'] : m.params.runtimeWorkspaceRoots ?? [],
        ...(profile && scenario !== 'profile-missing' ? { activePermissionProfile: { id: m.params.permissions, extends: profile.extends ?? null } } : {}),
        reasoningEffort: m.params.config.model_reasoning_effort, cwd: m.params.cwd, approvalPolicy: scenario === 'policy-downgrade' ? 'never' : m.params.approvalPolicy, approvalsReviewer: scenario === 'reviewer-downgrade' ? 'user' : m.params.approvalsReviewer,
        sandbox: scenario === 'unsafe' || m.params.sandbox === 'danger-full-access' ? { type: 'dangerFullAccess' } : write ? { type: 'workspaceWrite', writableRoots: profile ? (scenario === 'profile-wide' ? [...folderRoots, m.params.cwd] : folderRoots) : [m.params.cwd], networkAccess: false, excludeTmpdirEnvVar: true, excludeSlashTmp: true } : { type: 'readOnly', networkAccess: false } }); break;
    }
    case 'mcpServerStatus/list': reply(m, { data: [{ name: 'bridge.with.dot', runtimeStatus: scenario === 'mcp-enabled' ? 'ready' : 'disabled' }], nextCursor: null }); break;
    case 'turn/start': {
      if (scenario === 'after-dispatch-crash') { process.exit(1); break; }
      if (scenario === 'invalid-json') { process.stdout.write('not JSON\n'); break; }
      notify('turn/started', { threadId, turn: { id: turnId, status: 'inProgress' } });
      if (scenario === 'early-complete') { complete(); reply(m, { turn: { id: turnId } }); break; }
      reply(m, { turn: { id: turnId } });
      if (scenario.startsWith('steer-')) break;
      if (scenario.startsWith('stop-')) {
        notify('turn/completed', { threadId, turn: { id: turnId, status: 'failed', items: [], error: { codexErrorInfo: scenario.slice(5) } } }); break;
      }
      if (scenario.startsWith('usage')) {
        for (const [eventThread, eventTurn, total] of [[threadId, turnId, 80], ['foreign', turnId, 999], [threadId, 'foreign', 999]]) {
          notify('thread/tokenUsage/updated', { threadId: eventThread, turnId: eventTurn, tokenUsage: {
            total: { inputTokens: total, outputTokens: 20, totalTokens: total + 20 }, last: { inputTokens: 10, outputTokens: 5 } } });
        }
        if (scenario === 'usage-interrupted') { complete('interrupted'); break; }
      }
      if (scenario === 'cancel' || scenario === 'stuck-cancel') {
        const child = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore' });
        appendFileSync(record, JSON.stringify({ grandchild: child.pid }) + '\n'); break;
      }
      if (scenario === 'approval' || scenario === 'foreign-approval' || scenario === 'resolved' || scenario === 'stdin-approval') {
        const params = { kind: scenario === 'stdin-approval' ? 'writeStdin' : 'command', threadId: scenario === 'foreign-approval' ? 'foreign' : threadId, turnId, itemId: 'cmd', command: 'echo fixture', cwd: m.params.cwd ?? process.cwd() };
        const answer = ask('item/commandExecution/requestApproval', params);
        if (scenario === 'resolved') setTimeout(() => notify('serverRequest/resolved', { threadId, requestId: next }), 80);
        appendFileSync(record, JSON.stringify({ decision: await answer }) + '\n');
      }
      if (['file', 'file-host-root', 'patch-updated', 'empty-patch', 'patch-pending'].includes(scenario)) {
        notify('item/started', { threadId, turnId, item: { id: 'patch', type: 'fileChange', changes: scenario === 'empty-patch' ? [] : [{ path: 'file.txt', diff: '+hello' }] } });
        if (scenario === 'patch-updated') notify('item/fileChange/patchUpdated', { threadId, turnId, itemId: 'patch', changes: [{ path: 'new.txt', diff: '+updated' }] });
        const requested = ask('item/fileChange/requestApproval', { threadId, turnId, itemId: 'patch', ...(scenario === 'file-host-root' ? { grantRoot: process.cwd() + '/..' } : {}) });
        if (scenario === 'patch-pending') setTimeout(() => notify('item/fileChange/patchUpdated', { threadId, turnId, itemId: 'patch', changes: [{ path: 'changed.txt', diff: '+not approved' }] }), 80);
        const answer = await requested;
        appendFileSync(record, JSON.stringify({ fileDecision: answer }) + '\n');
      }
      if (scenario === 'question') {
        const answer = await ask('item/tool/requestUserInput', { threadId, turnId, itemId: 'question', questions: [{ id: 'colour', question: 'Which colour?', header: 'Colour', isSecret: false, options: null }] });
        appendFileSync(record, JSON.stringify({ questionAnswer: answer }) + '\n');
      }
      if (scenario === 'unknown-request') { const answer = await ask('future/request', {}); appendFileSync(record, JSON.stringify({ unknownAnswer: answer }) + '\n'); }
      complete(); break;
    }
    case 'turn/steer': {
      if (scenario === 'steer-drop') { process.exit(1); break; }
      if (scenario === 'steer-refused') send({ id: m.id, error: { code: -32600, message: 'No active turn' } });
      else if (scenario === 'steer-unsupported') send({ id: m.id, error: { code: -32601, message: 'Unsupported' } });
      else {
        if (scenario === 'steer-race') complete();
        reply(m, { turnId: scenario === 'steer-wrong-id' ? 'other-turn' : turnId });
      }
      if (scenario !== 'steer-race') complete();
      break;
    }
    case 'turn/interrupt': reply(m, {}); if (scenario !== 'stuck-cancel') complete('interrupted'); break;
  }
});
