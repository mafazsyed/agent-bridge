import { client, methods, type SessionConfigOption, type SessionConfigSelectOption } from '@agentclientprotocol/sdk';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { AntigravityClient, agyArguments, agyError } from './antigravity-client.js';
import { runtimeSetup, type Config } from './config.js';
import { AGY_MODES } from './permission-options.js';
import { BridgeError } from './types.js';

export function agySelect(options: SessionConfigOption[], category: string) {
  return options.find(option => option.type === 'select' && (option.category === category || option.id === category));
}

export function agyChoices(option: ReturnType<typeof agySelect>): SessionConfigSelectOption[] {
  if (option?.type !== 'select') return [];
  return option.options.flatMap(item => 'options' in item ? item.options : [item]);
}

export async function agySet(native: AntigravityClient, sessionId: string, options: SessionConfigOption[],
  category: string, desired: string, signal: AbortSignal) {
  const field = agySelect(options, category);
  if (!field || !agyChoices(field).some(choice => choice.value === desired)) {
    throw new BridgeError(category === 'model' ? 'model_unavailable' : category === 'mode' ? 'permissions_unavailable' : 'invalid_effort',
      `Antigravity did not offer the requested ${category}: ${desired}. Refresh native choices and try again.`);
  }
  if (field.currentValue === desired) return options;
  const next = await native.agent.request(methods.agent.session.setConfigOption,
    { sessionId, configId: field.id, value: desired }, { cancellationSignal: signal, stopWaitingOnCancel: true });
  if (agySelect(next.configOptions ?? [], category)?.currentValue !== desired) {
    throw new BridgeError('configuration_changed', `Antigravity did not apply the selected ${category}. No prompt was sent.`);
  }
  return next.configOptions;
}

async function inspect<T>(settings: Config,
  read: (native: AntigravityClient, sessionId: string, options: SessionConfigOption[], version: string | undefined, signal: AbortSignal) => Promise<T>) {
  if (!settings.agyExecutable) throw new BridgeError('cli_missing', runtimeSetup('antigravity'));
  const cwd = realpathSync.native(mkdtempSync(join(tmpdir(), 'agent-bridge-agy-')));
  const signal = AbortSignal.timeout(25_000);
  let native: AntigravityClient | undefined;
  let sessionId: string | undefined;
  try {
    const app = client().onRequest(methods.client.session.requestPermission, () => ({ outcome: { outcome: 'cancelled' as const } }));
    native = new AntigravityClient(settings.agyExecutable, cwd, app, { args: agyArguments(settings) });
    const init = await native.initialize(signal);
    const session = await native.agent.request(methods.agent.session.new, { cwd, mcpServers: [] }, { cancellationSignal: signal, stopWaitingOnCancel: true });
    sessionId = session.sessionId;
    return await read(native, session.sessionId, session.configOptions ?? [], init.agentInfo?.version, signal);
  } catch (error) {
    if (signal.aborted) throw new BridgeError('antigravity_discovery_timeout', 'Antigravity did not finish reading native options.');
    throw agyError(error);
  } finally {
    try {
      if (sessionId) await native?.agent.request(methods.agent.session.close, { sessionId }, { cancellationSignal: AbortSignal.timeout(1500), stopWaitingOnCancel: true });
    } catch { /* The subprocess is still cleaned up below. */ }
    await native?.close();
    try { rmSync(cwd, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 }); }
    catch { /* A locked scratch directory must not replace the discovery result. */ }
  }
}

export function discoverAntigravityModels(settings: Config) {
  return inspect(settings, async (native, sessionId, initial, version, signal) => {
    const model = agySelect(initial, 'model');
    const choices = agyChoices(model);
    if (!choices.length) throw new BridgeError('model_unavailable', 'Antigravity did not return any models. Check agy sign-in.');
    const models = [];
    let config = initial;
    for (const choice of choices) {
      // Check each model's own selector in the scratch session, with zero prompts.
      config = await agySet(native, sessionId, config, 'model', choice.value, signal);
      const thought = agySelect(config, 'thought_level');
      models.push({ value: choice.value, displayName: choice.name, description: choice.description ?? '',
        isDefault: choice.value === model?.currentValue,
        defaultEffort: thought?.currentValue ?? null,
        supportsEffort: thought === undefined ? null : true,
        supportedEffortLevels: thought ? agyChoices(thought).map(level => level.value) : null });
    }
    return { source: 'antigravity-acp', version: version ?? null, fetchedAt: new Date().toISOString(), models };
  });
}

export function discoverAntigravityPermissions(settings: Config) {
  return inspect(settings, async (_native, _session, options, version) => ({
    runtime: 'antigravity' as const, source: 'antigravity-acp', version: version ?? null,
    permissionModes: agyChoices(agySelect(options, 'mode')).map(mode => ({
      value: mode.value, name: mode.name, description: mode.description ?? '',
      supported: (AGY_MODES as readonly string[]).includes(mode.value), available: true,
    })),
    notes: ['Bridge uses Plan for reviews and defaults to the runtime’s supervised default mode for write worktrees. Native tools and settings remain available under the selected mode.'],
  }));
}
