import { mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { Config } from './config.js';
import { BridgeError, SERVICE_TIER_ID } from './types.js';
import { CodexClient } from './codex-client.js';

interface CodexServiceTier { id: string; name: string; description: string }
export interface CodexModel {
  id: string; model: string; displayName: string; description: string; isDefault: boolean;
  defaultReasoningEffort: string; supportedReasoningEfforts: { reasoningEffort: string; description: string }[];
  serviceTiers: CodexServiceTier[];
  defaultServiceTier: string | null;
}

const standardTier = { id: 'default', name: 'Standard', description: 'Standard speed for this turn.' };

function serviceTiers(value: unknown): CodexServiceTier[] {
  const tiers = new Map<string, CodexServiceTier>([['default', standardTier]]);
  if (Array.isArray(value)) for (const tier of value) {
    if (typeof tier?.id === 'string' && SERVICE_TIER_ID.test(tier.id) && !tiers.has(tier.id) &&
        typeof tier.name === 'string' && typeof tier.description === 'string') {
      tiers.set(tier.id, { id: tier.id, name: tier.name, description: tier.description });
    }
  }
  return [...tiers.values()];
}
export async function codexModels(client: CodexClient): Promise<CodexModel[]> {
  const models: CodexModel[] = []; const seen = new Set<string>(); let cursor: string | null = null;
  for (let page = 0; page < 100; page++) {
    const result = await client.request('model/list', { cursor, limit: 100 });
    if (!Array.isArray(result?.data)) throw new BridgeError('codex_protocol', 'Codex returned an invalid model catalogue.');
    for (const m of result.data) {
      if (typeof m.model !== 'string' || !Array.isArray(m.supportedReasoningEfforts)) throw new BridgeError('codex_protocol', 'Codex model capabilities are missing.');
      models.push({ id: m.id, model: m.model, displayName: m.displayName, description: m.description,
        isDefault: m.isDefault === true, defaultReasoningEffort: m.defaultReasoningEffort,
        serviceTiers: serviceTiers(m.serviceTiers),
        defaultServiceTier: typeof m.defaultServiceTier === 'string' ? m.defaultServiceTier : null,
        supportedReasoningEfforts: m.supportedReasoningEfforts.map((e: any) => ({ reasoningEffort: e.reasoningEffort, description: e.description })) });
    }
    cursor = result.nextCursor ?? null;
    if (!cursor) return models;
    if (seen.has(cursor)) break;
    seen.add(cursor);
  }
  throw new BridgeError('codex_protocol', 'Codex model pagination did not terminate.');
}
export async function discoverCodexModels(settings: Config, { timeoutMs = 20_000, open = (exe: string, cwd: string) => new CodexClient(exe, cwd) } = {}) {
  if (!settings.codexExecutable) throw new BridgeError('cli_missing', 'Install Codex or set AGENT_BRIDGE_CODEX_PATH to its native executable.');
  const cwd = mkdtempSync(join(tmpdir(), 'agent-bridge-codex-models-'));
  const client = open(settings.codexExecutable, cwd);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const [models, supportsServiceTierForTurn] = await Promise.race([
      (async () => { await client.initialize(); return Promise.all([codexModels(client), client.supportsServiceTierForTurn()]); })(),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new BridgeError('model_discovery_timeout', 'Codex model discovery timed out.')), timeoutMs); }),
    ]);
    return { source: 'codex' as const, fetchedAt: new Date().toISOString(), supportsServiceTierForTurn, models: models.map(m => ({
      value: m.model, resolvedModel: m.model, displayName: m.displayName, description: m.description,
      isDefault: m.isDefault, defaultEffort: m.defaultReasoningEffort,
      supportsEffort: m.supportedReasoningEfforts.length > 0,
      supportedEffortLevels: m.supportedReasoningEfforts.map(e => e.reasoningEffort),
      serviceTiers: supportsServiceTierForTurn ? m.serviceTiers : [],
      defaultServiceTier: m.defaultServiceTier,
    })) };
  } finally { clearTimeout(timer); await client.close(); await rm(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(() => {}); }
}
