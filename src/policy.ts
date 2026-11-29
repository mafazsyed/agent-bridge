import { realpathSync, existsSync } from 'node:fs';
import { resolve, relative, dirname, basename, join, isAbsolute, sep } from 'node:path';
import type { AdditionalFolder, Mode, WorkerScope } from './types.js';

export const REVIEW_TOOLS = ['Read', 'Glob', 'Grep', 'AskUserQuestion'];
export const WRITE_TOOLS = [...REVIEW_TOOLS, 'Write', 'Edit', 'NotebookEdit', 'Bash'];
export function within(root: string, path: string): boolean {
  const r = relative(root, path);
  return r === '' || (!isAbsolute(r) && r !== '..' && !r.startsWith(`..${sep}`));
}
export function physicalPath(path: string): string {
  if (existsSync(path)) return realpathSync.native(path);
  const parent = dirname(path);
  if (parent === path) throw new Error('Cannot resolve workspace path');
  return join(physicalPath(parent), basename(path));
}
export type Decision = { kind: 'allow' | 'ask' | 'deny'; reason: string };
export function evaluateTool(cwd: string, mode: Mode, tool: string, input: Record<string, unknown>, scope: WorkerScope = 'workspace', folders: readonly AdditionalFolder[] = []): Decision {
  const tools = mode === 'review' ? [...REVIEW_TOOLS, ...(folders.some(f => f.access === 'read-write') ? ['Write', 'Edit', 'NotebookEdit'] : [])] : WRITE_TOOLS;
  // Keep file/review boundaries, without a stale allowlist stripping native tools.
  // Opaque tools (MCP, browser/computer, skills and subagents) use native permissions
  // or a one-time host decision; their names are not a filesystem sandbox.
  if (!tools.includes(tool)) return ['Read', 'Glob', 'Grep', 'Write', 'Edit', 'Bash', 'NotebookEdit'].includes(tool)
    ? { kind: 'deny', reason: 'This action is not permitted by the selected review mode.' }
    : { kind: 'ask', reason: 'Approve this native tool action under the human task authorization. External tools may affect resources outside the workspace.' };
  if (tool === 'AskUserQuestion') return { kind: 'ask', reason: 'Claude needs an answer to continue.' };
  if (tool === 'Bash') return { kind: 'ask', reason: 'Approve this exact command. Shell access is not confined by a Git worktree and can affect files or services outside it.' };
  const filter = tool === 'Glob' ? input.pattern : tool === 'Grep' ? input.glob : undefined;
  if (scope !== 'host' && typeof filter === 'string' && (isAbsolute(filter) || filter.split(/[\\/{},]/).includes('..') || filter.split(/[\\/]/).some(part => /[{}]/.test(part) && (part.match(/\./g)?.length ?? 0) >= 2))) {
    return { kind: 'deny', reason: 'Search patterns must stay relative to the workspace.' };
  }
  const pathValue = tool === 'NotebookEdit' ? input.notebook_path : ['Read', 'Write', 'Edit'].includes(tool) ? input.file_path : input.path ?? cwd;
  if (typeof pathValue !== 'string' || !pathValue) return { kind: 'deny', reason: 'Missing file or search path.' };
  try {
    cwd = realpathSync.native(cwd);
    const logical = resolve(cwd, pathValue);
    const physical = physicalPath(logical);
    const editing = ['Write', 'Edit', 'NotebookEdit'].includes(tool);
    const approved = folders.some(f => (!editing || f.access === 'read-write') && within(f.path, logical) && within(f.path, physical));
    const workspace = within(cwd, logical) && within(cwd, physical) && (!editing || mode === 'write');
    if (scope !== 'host' && !workspace && !approved) return { kind: 'deny', reason: 'Path is outside this conversation’s approved access.' };
    const parts = (scope === 'host' || approved ? logical : relative(cwd, logical)).split(sep);
    const realParts = (scope === 'host' || approved ? physical : relative(cwd, physical)).split(sep);
    if (editing && [...parts, ...realParts].some(p => ['.git', '.claude', '.codex', '.agents', '.mcp.json'].includes(p.toLowerCase().replace(/[ .]+$/, '')))) {
      return { kind: 'deny', reason: 'Direct edits to Git metadata and agent configuration are disabled.' };
    }
    return { kind: 'allow', reason: scope === 'host' ? 'Host-scoped file operation under the human task authorization.' : 'Workspace-scoped file operation.' };
  } catch { return { kind: 'deny', reason: 'Cannot verify the file path.' }; }
}
