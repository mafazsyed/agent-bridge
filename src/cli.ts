#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { config, runtimeExecutable, runtimeSetup } from './config.js';
import { Bridge, publicRun, requireTopLevel } from './service.js';
import { serve } from './mcp.js';
import { discoverModels } from './models.js';
import { discoverAntigravityModels } from './antigravity-options.js';
import { discoverCodexModels } from './codex-models.js';
import { BridgeError, RUNTIMES, type Runtime } from './types.js';
import { createPermissionDiscovery } from './permission-discovery.js';
import { discoverAccountLimits } from './limits.js';
import { cancelDebate, debateIdSchema, getDebate, listDebates, startDebate } from './debate.js';

async function input(): Promise<string> {
  let text = '';
  for await (const chunk of process.stdin) {
    text += chunk;
    if (text.length > 120_000) throw new Error('Input exceeds 120 KB');
  }
  return text;
}
async function main() {
  const [command, arg, extra, cursor] = process.argv.slice(2);
  if (command === 'view') {
    requireTopLevel();
    const { launchViewer } = await import('./viewer-launch.js');
    const options = arg === '--run' && extra ? { runId: extra } : arg === '--debate' && extra ? { debateId: extra } :
      !extra && (!arg || arg === '--active' || arg === '--attention' || arg === '--window') ?
        { view: (arg?.slice(2) ?? 'overview') as 'active' | 'attention' | 'window' | 'overview' } : null;
    if (!options || process.argv.length > 5) throw new BridgeError('invalid_input', 'Use view [--active | --attention | --window | --run ID | --debate ID].');
    console.log(JSON.stringify(await launchViewer(options)));
    return;
  }
  if (!command || command === '--help') {
    console.log('Desktop\n  view                    Open the compact dashboard [--active | --attention | --window | --run ID | --debate ID]\n');
    console.log('Debates\n  debate                  Read start_debate JSON from stdin\n  debates [ABSOLUTE_CWD]  List recent debates\n  debate-get ID           Read rounds and synthesis\n  debate-cancel ID        Stop a debate\n');
    console.log('Agent Bridge\n  mcp                     Start stdio MCP server\n  models [claude|codex|antigravity]    List native models and effort capabilities\n  permissions [claude|codex|antigravity]  Discover native permission controls\n  limits [claude|codex|antigravity]    Read current account quota without inference\n  native-search | native-read | native-start    Read native conversation JSON from stdin\n  start                   Read start_run JSON from stdin\n  fork                    Read fork_conversation JSON from stdin\n  steer RUN_ID            Read {requestKey, prompt} JSON for live input\n  progress RUN_ID         Concise status, recovery and checkpoint\n  transcript RUN_ID [CURSOR]  Read normalized activity\n  checkpoint RUN_ID       Capture read-only Git workspace state\n  handoff RUN_ID          Read {summary, unfinishedWork, checks} JSON\n  get RUN_ID [CURSOR]      Read progress/results\n  wait RUN_ID [SECONDS] [CURSOR]  Wait for new progress (up to 50s)\n  cancel RUN_ID            Request cancellation\n  answer PERMISSION_ID    Read {decision, answers?} JSON from stdin\n  runs | conversations    List saved work\n  prune [DAYS]            Remove old task content; preserve receipts\n  doctor [claude|codex|antigravity]    Check the native CLI and state directory\n\nRequires Node 24+ and an authenticated Claude Code, Codex or Antigravity CLI. See README for permissions and recovery.');
    return;
  }
  const settings = config(false);
  if (command === 'limits') {
    console.log(JSON.stringify(await discoverAccountLimits(settings, parseRuntime(arg)), null, 2));
    return;
  }
  if (command === 'permissions') {
    console.log(JSON.stringify(await createPermissionDiscovery(settings)(parseRuntime(arg)), null, 2));
    return;
  }
  if (command === 'models') {
    const discover = { claude: discoverModels, codex: discoverCodexModels, antigravity: discoverAntigravityModels }[parseRuntime(arg)];
    console.log(JSON.stringify(await discover(settings), null, 2));
    return;
  }
  if (command === 'doctor') {
    const runtime = parseRuntime(arg);
    const executable = runtimeExecutable(settings, runtime);
    if (!executable) throw new BridgeError('cli_missing', runtimeSetup(runtime));
    const version = execFileSync(executable, ['--version'], { encoding: 'utf8', timeout: 10_000, windowsHide: true }).trim();
    console.log(JSON.stringify({ node: process.version, runtime, version, executable, stateDir: settings.stateDir, maxActive: settings.maxActive, authentication: `Not tested. ${runtimeSetup(runtime)}` }, null, 2));
    return;
  }
  if (['start', 'fork', 'steer', 'cancel', 'answer', 'prune', 'checkpoint', 'handoff',
    'debate', 'debate-get', 'debate-cancel', 'debates'].includes(command)) requireTopLevel();
  const bridge = new Bridge(settings);
  if (command === 'mcp') { await serve(bridge); return; }
  try {
    let result: unknown;
    switch (command) {
      case 'debate': result = startDebate(bridge, JSON.parse(await input())); break;
      case 'debates': result = listDebates(bridge, { cwd: arg }); break;
      case 'debate-get': result = getDebate(bridge, debateIdSchema.parse({ debateId: arg }).debateId); break;
      case 'debate-cancel': result = cancelDebate(bridge, debateIdSchema.parse({ debateId: arg }).debateId); break;
      case 'native-search': result = await bridge.searchNative(JSON.parse(await input())); break;
      case 'native-read': result = await bridge.readNative(JSON.parse(await input())); break;
      case 'native-start': result = await bridge.startNative(JSON.parse(await input())); break;
      case 'start': result = bridge.start(JSON.parse(await input())); break;
      case 'fork': result = bridge.fork(JSON.parse(await input())); break;
      case 'steer': result = bridge.steer({ ...JSON.parse(await input()), runId: arg! }); break;
      case 'progress': result = bridge.progress(arg!); break;
      case 'transcript': result = bridge.transcript(arg!, integer(extra ?? '0')); break;
      case 'checkpoint': result = await bridge.checkpoint(arg!); break;
      case 'handoff': result = bridge.handoff({ ...JSON.parse(await input()), runId: arg! }); break;
      case 'get': result = bridge.get(arg!, integer(extra ?? '0')); break;
      case 'wait': result = await bridge.wait(arg!, integer(cursor ?? '0'), integer(extra ?? '30')); break;
      case 'cancel': {
        const run = bridge.store.requestCancel(arg!);
        result = extra === '--compact' ? { id: run.id, status: run.status, cancelRequested: run.cancelRequested } : publicRun(run);
        break;
      }
      case 'answer': {
        const response = JSON.parse(await input());
        if (!['allow', 'deny'].includes(response.decision)) throw new Error('decision must be allow or deny');
        result = bridge.store.answerPermission(arg!, response.decision, response.answers); break;
      }
      case 'prune': {
        const days = Number(arg ?? 30);
        if (!Number.isFinite(days) || days < 1) throw new Error('Prune days must be at least 1');
        result = { prunedRuns: bridge.store.prune(Date.now() - days * 86_400_000), retained: 'Idempotency receipts, conversation identities and worktrees. Each runtime maintains its native session transcripts separately.' };
        break;
      }
      case 'runs': bridge.reconcile(); result = bridge.store.listRuns().map(publicRun); break;
      case 'conversations': result = bridge.store.listConversations(); break;
      default: throw new Error(`Unknown command: ${command}`);
    }
    console.log(JSON.stringify(result, null, 2));
  } finally { bridge.close(); }
}
function parseRuntime(arg?: string): Runtime {
  const runtime = RUNTIMES.find(value => value === (arg ?? 'claude'));
  if (!runtime) throw new BridgeError('invalid_runtime', `Runtime must be one of: ${RUNTIMES.join(', ')}.`);
  return runtime;
}
function integer(value: string): number {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 0) throw new Error('Expected a non-negative integer');
  return n;
}
main().catch(error => { console.error(JSON.stringify({ error: error.code ?? 'operation_failed', message: error.message })); process.exitCode = 1; });
