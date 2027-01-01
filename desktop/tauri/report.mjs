// Appended to the benchmark copies only.
import { basename as benchName } from 'node:path'
import { appendFileSync as appendBench, existsSync as seenBench } from 'node:fs'
function reportBench(stage) {
  const path=process.env.AGENT_BRIDGE_PROBE
  if (!path) throw new Error('Run using benchmark.mjs')
  const mode=seenBench(path) ? 'restore' : 'initial'
  appendBench(path,JSON.stringify({stage,time:Date.now(),pid:process.versions.electron ? process.pid : process.ppid})+'\n')
  if (stage==='config' && process.env.AGENT_BRIDGE_SMOKE_CWD && benchName(process.env.AGENT_BRIDGE_CLAUDE_PATH || '')==='fake-claude.mjs' && benchName(process.env.AGENT_BRIDGE_CODEX_PATH || '')===(process.platform==='win32'?'fake-codex.exe':'fake-codex')) return process.env.AGENT_BRIDGE_SMOKE_CWD
  return mode
}
