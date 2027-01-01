// Explicitly bounded desktop actions. Run in a separate Node process, never in a renderer.
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { Bridge, requireTopLevel, startSchema, nativeRunSchema, forkSchema } from '../dist/service.js'
import { config } from '../dist/config.js'
import { discoverModels } from '../dist/models.js'
import { discoverCodexModels } from '../dist/codex-models.js'
import { discoverAntigravityModels } from '../dist/antigravity-options.js'
import { startDebate, getDebate, listDebates, cancelDebate, debateIdSchema } from '../dist/debate.js'
import { LedgerReader, LEDGER_SCHEMA_VERSION } from '../dist/viewer-reader.js'
import { readNative, searchNative } from '../dist/native-history.js'

const uuid = z.string().uuid()
const model = { model:true, effort:true, timeoutSeconds:true }
const common = { ...model, requestKey:true, prompt:true }
const task = startSchema.pick({ ...common, runtime:true, cwd:true, mode:true, baseRef:true }).required({runtime:true,cwd:true})
const follow = startSchema.pick({ ...common, conversationId:true }).required({conversationId:true})
const native = nativeRunSchema.pick({ ...common, runtime:true, cwd:true, nativeId:true, action:true })
const answer = z.object({runId:uuid, id:uuid, decision:z.enum(['allow','deny']), answers:z.record(z.string(), z.string()).optional()}).strict()
const catalogue = { claude:discoverModels, codex:discoverCodexModels, antigravity:discoverAntigravityModels }

export async function execute(action, args, settings = config(false)) {
  requireTopLevel()
  if (action === 'models') {
    const runtime = z.enum(['claude','codex','antigravity']).parse(args.runtime)
    return (await catalogue[runtime](settings)).models
  }
  const ledger = existsSync(join(settings.stateDir, 'bridge.sqlite')) ? new LedgerReader(settings.stateDir) : null
  try {
    if (action === 'search') {
      const result = await searchNative(settings, args)
      return { ...result, conversations:result.conversations.map(c => ({ ...c, ...ledger?.link(c.runtime,c.nativeId) })) }
    }
    if (action === 'read') {
      if (args.runtime === 'antigravity' && ledger?.link(args.runtime,uuid.parse(args.nativeId))?.busy)
        throw new Error('Wait for Gemini to finish before opening this chat.')
      return readNative(settings, args)
    }
    if (ledger && ledger.schemaVersion() < LEDGER_SCHEMA_VERSION && action !== 'upgrade')
      throw new Error('This history is read-only. Choose Use separate history to start new work.')
    if (!ledger && action === 'debates') return []
  } finally { ledger?.close() }

  const bridge = new Bridge(settings)
  try {
    const result = ({run}) => ({runId:run.id})
    const check = id => {
      const c = bridge.store.getConversation(id)
      if (c.scope === 'host' || c.additionalFolders?.length || c.permissions)
        throw new Error('This conversation uses custom access. Continue it in the original host.')
      return c
    }
    switch (action) {
      case 'upgrade': return true
      case 'start': return result(bridge.start(task.parse(args)))
      case 'follow': {
        const input = follow.parse(args)
        check(input.conversationId)
        return result(bridge.start(input))
      }
      case 'fork': {
        const input = forkSchema.omit({permissions:true,serviceTier:true,maxTurns:true}).parse(args)
        check(input.sourceConversationId)
        return result(bridge.fork(input))
      }
      case 'native': return result(await bridge.startNative(native.parse(args)))
      case 'steer': {
        const run = bridge.store.getRun(uuid.parse(args.runId))
        check(run.conversationId)
        return bridge.steer(args)
      }
      case 'pending': {
        const id = uuid.parse(args.runId)
        return bridge.store.pendingPermissions(id).map(p => JSON.stringify(p.input).length > 120000
          ? {id:p.id,tool:p.tool,tooLarge:true} : p)
      }
      case 'answer': {
        const a = answer.parse(args)
        const p = bridge.store.pendingPermissions(a.runId).find(p => p.id === a.id)
        if (!p) throw new Error('This request is no longer open.')
        if (a.decision === 'allow' && JSON.stringify(p.input).length > 120000)
          throw new Error('Inspect this large request in the original host.')
        return {decision:bridge.store.answerPermission(a.id, a.decision, a.answers).decision}
      }
      case 'debate': return startDebate(bridge, args)
      case 'debates': return listDebates(bridge, {limit:30})
      case 'showDebate': return getDebate(bridge, debateIdSchema.parse(args).debateId)
      case 'stopDebate': return cancelDebate(bridge, debateIdSchema.parse(args).debateId)
      default: throw new Error('Unsupported desktop action.')
    }
  } finally { bridge.close() }
}
