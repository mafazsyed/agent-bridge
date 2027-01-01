import { Store } from '../dist/store.js';
import { randomUUID } from 'node:crypto';
export function createFixture(stateDir) {
  const store = new Store(stateDir);
  function add(runtime, prompt, status, result, fork = null, origin = null) {
    const id = randomUUID();
    const conversation = {
      id, runtime, nativeId: null, cwd: '/workspace/design-system', sourceCwd: '/workspace/design-system',
      mode: 'review', model: runtime === 'claude' ? 'claude-opus-5-5' : 'gpt-6.1-sol', effort: 'high',
      baseCommit: null, branch: null, sessionInitialized: false, createdAt: Date.now(), fork,
    };
    const { run } = store.createRun({ conversation, ...(origin ? { origin } : {}), requestKey: randomUUID(), fingerprint: randomUUID(), prompt,
      model: conversation.model, effort: 'high', timeoutMs: 60000, maxTurns: 10 });
    const token = randomUUID(); store.attachWorker(run.id, token, process.pid);
    store.claimRun(run.id, token, 'unlimited');
    store.appendEvent(run.id, 'text', { text: 'I’m checking the implementation and its tests. I’ll report any concrete issues with file references.' });
    store.appendEvent(run.id, 'tool', { tool: 'Read', decision: 'allow', summary: 'src/components/navigation.ts' });
    if (status === 'needs_input') store.requestPermission(run.id, token, 'Bash', { command: 'npm test' }, 'Run the focused navigation tests.');
    else if (status !== 'running') store.finishRun(run.id, token, status, result);
    return { ...run, token, conversation };
  }
  const source = { runtime: 'codex', conversationId: 'c6bffd49-ed29-4aa7-9377-fc0cd143a540', title: 'Navigation refresh' };
  const first = add('claude', 'Review the navigation changes', 'running', null, null, source);
  store.appendEvent(first.id, 'tool', {tool:'Read', summary:'src/components/Sidebar.tsx'});
  store.appendEvent(first.id, 'tool', {tool:'Read', summary:'src/components/Menu.tsx'});
  const second = add('codex', 'Check the accessibility fixes', 'needs_input', null, null, { runtime: 'claude', conversationId: 'aae7adb9-b418-4516-9e33-eb21331af891', title: 'Accessibility review' });
  const completed = add('claude', 'Explore a simpler sidebar layout', 'succeeded', 'The simpler layout keeps navigation predictable. All six focused checks passed.', null, source);
  const { run: followup } = store.createRun({ conversation: completed.conversation, requestKey: randomUUID(), fingerprint: randomUUID(), prompt: 'Summarize the recommended changes.\nKeep the project list first and use one device selector.\nCheck both themes and the compact popup.\nPreserve keyboard navigation and existing conversation links.\nInclude the tests you ran and anything that still needs checking.', model: completed.conversation.model, effort: 'high', timeoutMs: 60000, maxTurns: 10 });
  store.appendEvent(followup.id, 'text', { text: 'Keep the project list first, use one device selector, and move less-used actions into the overflow menu.' });
  store.appendEvent(followup.id,'command_result',{command:'npm test',exitCode:0});
  store.recordCheckpoint(followup.id,{status:'observed',dirtyFiles:[{path:'src/components/Sidebar.tsx'},{path:'tests/sidebar.test.ts'}]});
  store.recordHandoff(followup.id,{checks:[],unfinishedWork:['Check keyboard navigation in the compact view.']});
  store.finishRun(followup.id, null, 'succeeded', 'Keep the project list first, use one device selector, and move less-used actions into the overflow menu.');
  const hostile = add('codex', 'Check renderer isolation', 'succeeded', '# Renderer review\n\n**Isolation checks passed.** The `sandbox` remains enabled.\n\n- HTML is shown as text.\n- Links do not navigate.\n\n```js\nconst sandbox = true;\n```\n\n' + Array.from({ length: 30 }, (_, i) => `Check ${i + 1}: saved content remains inert.`).join('\n\n') + '\n\n<img src="https://example.invalid/leak" onerror="window.hacked=true"><script>window.hacked=true</script>\u202E');
  return { store, first, second, hostile, completed, followup, add };
}
