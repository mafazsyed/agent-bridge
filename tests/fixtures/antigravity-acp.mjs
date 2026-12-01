import { createInterface } from 'node:readline';
import { appendFileSync } from 'node:fs';

const [scenario, log] = process.argv.slice(2);
const sessionId = 'fixture-native-session';
let mode = 'default', model = 'first', effort = 'high';
let promptId, permissionId = 100;
const fields = () => [
  { type: 'select', id: 'model', category: 'model', name: 'Model', currentValue: model,
    options: [{ group: 'models', name: 'Models', options: ['first', 'second'].map(value => ({ value, name: value })) }] },
  { type: 'select', id: 'thought_level', category: 'thought_level', name: 'Thinking', currentValue: effort,
    options: (model === 'first' ? ['low', 'high'] : ['low']).map(value => ({ value, name: value })) },
  { type: 'select', id: 'mode', category: 'mode', name: 'Mode', currentValue: mode,
    options: ['default', 'plan', 'accept-edits'].map(value => ({ value, name: value })) },
];
const send = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
const result = (id, value) => send({ id, result: value });
const update = (id, data) => send({ method: 'session/update', params: { sessionId: id, update: data } });
const text = (id, value) => update(id, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: value } });
const finish = () => { text(sessionId, 'native fixture reply'); result(promptId, { stopReason: 'end_turn', usage: { inputTokens: 13, outputTokens: 7, totalTokens: 20 } }); };
const ask = (id, kind, toolCallId, options, rawInput = undefined) => send({
  method: 'session/request_permission', id: ++permissionId, params: { sessionId: id, toolCall: { toolCallId, title: 'Which option?', kind, rawInput }, options },
});
const approval = [{ kind: 'allow_always', optionId: 'always', name: 'Always' }, { kind: 'allow_once', optionId: 'allow', name: 'Allow' }, { kind: 'reject_once', optionId: 'deny', name: 'Deny' }];
const input = createInterface({ input: process.stdin });
input.on('line', line => {
  const message = JSON.parse(line);
  appendFileSync(log, line + '\n');
  const { id, method, params } = message;
  switch (method) {
    case 'initialize':
      result(id, { protocolVersion: 1, agentInfo: { name: 'Antigravity fixture', version: '1.5.13' },
        agentCapabilities: { sessionCapabilities: { resume: {}, close: {} }, _meta: { antigravity: { systemPrompt: { append: true } } } } });
      break;
    case 'session/new':
      result(id, { sessionId, configOptions: fields() });
      break;
    case 'session/resume':
      text(sessionId, 'REPLAYED HISTORY');
      result(id, { ...(scenario === 'wrong-resume' ? { sessionId: 'foreign' } : {}), configOptions: fields() });
      break;
    case 'session/set_config_option':
      if (params.configId === 'mode' && scenario !== 'wrong-mode') mode = params.value;
      if (params.configId === 'model') { model = params.value; effort = 'low'; }
      if (params.configId === 'thought_level') effort = params.value;
      result(id, { configOptions: fields() });
      break;
    case 'session/prompt':
      promptId = id;
      text('other-session', 'FOREIGN');
      if (scenario === 'disconnect') process.exit(2);
      if (scenario === 'cancel') break;
      if (scenario === 'approval-cancel') { text(sessionId, 'Partial reply'); ask(sessionId, 'fetch', 'tool-stop', approval); break; }
      if (scenario === 'approval') { ask(sessionId, 'fetch', 'tool-1', approval); break; }
      if (scenario === 'review-mcp') { ask(sessionId, 'execute', 'tool-mcp', approval, { ServerName: 'fixture', ToolName: 'read_marker' }); break; }
      if (scenario === 'review-shell') { ask(sessionId, 'execute', 'tool-shell', approval, { CommandLine: 'echo fixture' }); break; }
      if (scenario === 'review-edit') { ask(sessionId, 'edit', 'tool-2', approval); break; }
      if (scenario === 'question') { ask(sessionId, 'other', 'interaction_1', [{ kind: 'allow_once', optionId: 'blue', name: 'Blue' }]); break; }
      if (scenario === 'limit') { send({ id, error: { code: -32603, message: 'usage limit' } }); break; }
      update(sessionId, { sessionUpdate: 'usage_update', used: 20, size: 8000, cost: { currency: 'USD', amount: 0.01 } });
      finish();
      break;
    case 'session/cancel': result(promptId, { stopReason: 'cancelled' }); break;
    case 'session/close': result(id, {}); break;
    case undefined:
      if (id === permissionId) {
        if (scenario === 'approval-cancel') result(promptId, { stopReason: 'end_turn' });
        else finish();
      }
      break;
  }
});
