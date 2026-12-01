import { z } from 'zod';
import { BridgeError, type AdditionalFolder, type Mode, type Runtime } from './types.js';
import { hasWritableFolders } from './folder-access.js';

export const CLAUDE_PERMISSION_MODES = ['default', 'acceptEdits', 'plan', 'dontAsk', 'auto', 'bypassPermissions'] as const;
export const AGY_MODES = ['default', 'accept-edits', 'plan', 'auto'] as const;
export const CODEX_SANDBOXES = ['read-only', 'workspace-write', 'danger-full-access'] as const;
export const CODEX_APPROVAL_POLICIES = ['untrusted', 'on-request', 'never'] as const;
export const CODEX_REVIEWERS = ['user', 'auto_review'] as const;
export const granularApprovalSchema = z.object({ granular: z.object({
  sandbox_approval: z.boolean(), rules: z.boolean(), skill_approval: z.boolean(),
  request_permissions: z.boolean(), mcp_elicitations: z.boolean(),
}).strict() }).strict();
export const runtimePermissionsSchema = z.discriminatedUnion('runtime', [
  z.object({ runtime: z.literal('claude'), permissionMode: z.enum(CLAUDE_PERMISSION_MODES) }).strict(),
  z.object({ runtime: z.literal('antigravity'), mode: z.enum(AGY_MODES) }).strict(),
  z.object({ runtime: z.literal('codex'), sandbox: z.enum(CODEX_SANDBOXES),
    approvalPolicy: z.union([z.enum(CODEX_APPROVAL_POLICIES), granularApprovalSchema]),
    approvalsReviewer: z.enum(CODEX_REVIEWERS),
  }).strict(),
]);
export type RuntimePermissions = z.infer<typeof runtimePermissionsSchema>;
export type ClaudePermissions = Extract<RuntimePermissions, { runtime: 'claude' }>;
export type CodexPermissionOptions = Extract<RuntimePermissions, { runtime: 'codex' }>;

export function validatePermissions(permissions: RuntimePermissions | null | undefined, runtime: Runtime, mode: Mode, folders: readonly AdditionalFolder[] = []) {
  if (!permissions) return;
  if (permissions.runtime !== runtime) throw new BridgeError('invalid_permissions', 'Permissions must belong to the selected runtime.');
  if (permissions.runtime === 'antigravity' && mode === 'review' && permissions.mode !== 'plan') {
    throw new BridgeError('invalid_permissions', 'Antigravity reviews use native Plan mode. Select write workspace mode for other execution modes.');
  }
  const writable = hasWritableFolders(folders);
  if (permissions.runtime === 'claude' && mode === 'review' && (['auto', 'bypassPermissions'].includes(permissions.permissionMode) || (permissions.permissionMode === 'acceptEdits' && !writable) || (permissions.permissionMode === 'plan' && writable))) {
    throw new BridgeError('invalid_permissions', 'Claude review mode permits acceptEdits only with approved read-write folders, rejects Plan with writable grants, and never permits auto or bypassPermissions. Use write mode for general editing.');
  }
  if (runtime === 'codex' && mode === 'review' && permissions.runtime === 'codex' &&
      (permissions.sandbox !== (writable ? 'workspace-write' : 'read-only') || !['never', 'on-request'].includes(permissions.approvalPolicy as string) || permissions.approvalsReviewer !== 'user')) {
    throw new BridgeError('invalid_permissions', 'Codex review mode requires on-request or never / user, with read-only for read grants or workspace-write for approved writable folders. Local escalation is refused and the main review workspace remains read-only.');
  }
}

export function codexPermissionOptions(mode: Mode, permissions?: RuntimePermissions | null, folders: readonly AdditionalFolder[] = []): CodexPermissionOptions {
  validatePermissions(permissions, 'codex', mode, folders);
  return permissions as CodexPermissionOptions | undefined | null ?? {
    runtime: 'codex', sandbox: mode === 'review' && !hasWritableFolders(folders) ? 'read-only' : 'workspace-write',
    approvalPolicy: 'on-request', approvalsReviewer: 'user',
  };
}
