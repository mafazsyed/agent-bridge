import type { RunDiagnostics } from './run-diagnostics.js';
import type { WorkspaceCheckpoint, HandoffNote } from './checkpoint.js';
import type { RuntimePermissions } from './permission-options.js';
import type { RunUsage } from './usage.js';
export type Mode = 'review' | 'write';
export interface AdditionalFolder { path: string; access: 'read-only' | 'read-write' }
export type WorkerScope = 'workspace' | 'host';
export const RUNTIMES = ['claude', 'codex', 'antigravity'] as const;
export type Runtime = typeof RUNTIMES[number];
export type ClaudeEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';
export const CLAUDE_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const satisfies readonly ClaudeEffort[];
export const isClaudeEffort = (effort: string): effort is ClaudeEffort => (CLAUDE_EFFORTS as readonly string[]).includes(effort);
// Claude levels are a fixed enum; Codex levels come from the native model catalogue.
export type Effort = string;
export const EFFORT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export const SERVICE_TIER_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
// Codex model/effort placeholder meaning "the native default"; replaced by the actual value once a session binds.
export const NATIVE_DEFAULT = 'default';
// Permission tools answered with { [exact question text]: answer }.
export const QUESTION_TOOLS: readonly string[] = ['AskUserQuestion', 'codex.userInput', 'antigravity.userInput'];
export type RunStatus = 'queued' | 'running' | 'needs_input' | 'succeeded' | 'failed' | 'cancelled' | 'unknown';
export const TERMINAL: readonly RunStatus[] = ['succeeded', 'failed', 'cancelled', 'unknown'];
export interface Conversation {
  additionalFolders?: AdditionalFolder[];
  // Immutable authorization scope; older conversations default to workspace.
  scope?: WorkerScope;
  // A direct native resume keeps its original cwd and records the selected revision.
  nativeRevision?: string | null;
  // Native forks have no parent Bridge run. Only the runtime history is copied.
  fork?: { conversationId: string | null; runId: string | null; nativeRevision?: string; nativeId: string; cwd: string; branch?: string | null; sourceBaseCommit?: string | null; turnId?: string | null; snapshotTree?: string | null } | null;
  // Null/omitted preserves the original controlled-delegation behavior.
  permissions?: RuntimePermissions | null;
  id: string;
  runtime: Runtime;
  // Native session/thread identifier when it differs from id (Codex); null until bound, and for Claude.
  nativeId: string | null;
  cwd: string;
  sourceCwd: string;
  mode: Mode;
  model: string;
  effort: Effort;
  baseCommit: string | null;
  branch: string | null;
  sessionInitialized: boolean;
  createdAt: number;
}
export interface Run {
  serviceTier?: string | null;
  steeringOpen?: boolean;
  diagnostics?: RunDiagnostics | null;
  checkpoint?: WorkspaceCheckpoint | null;
  handoff?: HandoffNote | null;
  usage?: RunUsage | null;
  // Resolved at submission, independent of subsequent queued follow-ups.
  permissions?: RuntimePermissions | null;
  id: string;
  conversationId: string;
  requestKey: string;
  fingerprint: string;
  prompt: string;
  model: string;
  effort: Effort;
  status: RunStatus;
  timeoutMs: number;
  maxTurns: number;
  createdAt: number;
  updatedAt: number;
  startedAt: number | null;
  finishedAt: number | null;
  workerToken: string | null;
  workerPid: number | null;
  workerIdentity: string | null;
  heartbeatAt: number | null;
  cancelRequested: boolean;
  result: string | null;
  errorCode: string | null;
}
export interface SteerInput { runId: string; requestKey: string; prompt: string }
export interface SteeringRequest extends SteerInput {
  id: string;
  status: 'pending' | 'dispatching' | 'accepted' | 'rejected' | 'unknown';
  errorCode: string | null;
  createdAt: number;
  updatedAt: number;
}
export interface Event { seq: number; runId: string; at: number; type: string; data: unknown }
export interface Permission {
  id: string;
  runId: string;
  tool: string;
  input: Record<string, unknown>;
  reason: string;
  createdAt: number;
  expiresAt: number;
  decision: 'pending' | 'allow' | 'deny' | 'expired';
  answers: Record<string, string> | null;
}
export interface DelegationOrigin { runtime: Runtime; conversationId?: string; title?: string }
export interface StartInput {
  origin?: DelegationOrigin;
  serviceTier?: string;
  additionalFolders?: AdditionalFolder[];
  scope?: WorkerScope;
  permissions?: RuntimePermissions | null;
  requestKey: string;
  prompt: string;
  conversationId?: string;
  runtime?: Runtime;
  cwd?: string;
  mode?: Mode;
  model?: string;
  effort?: Effort;
  baseRef?: string;
  timeoutSeconds?: number;
  maxTurns?: number;
  acknowledgeUncertain?: boolean;
}
export interface ForkInput {
  serviceTier?: string;
  sourceConversationId: string;
  requestKey: string;
  prompt: string;
  model?: string;
  effort?: Effort;
  permissions?: RuntimePermissions | null;
  timeoutSeconds?: number;
  maxTurns?: number;
}
export class BridgeError extends Error {
  constructor(public code: string, message: string, public completedResult?: string) { super(message); this.name = 'BridgeError'; }
}
