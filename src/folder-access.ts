import { realpathSync, statSync } from 'node:fs';
import { isAbsolute, normalize, resolve, sep } from 'node:path';
import { z } from 'zod';
import { BridgeError, type AdditionalFolder, type Conversation } from './types.js';
import { within } from './policy.js';

export const additionalFoldersSchema = z.array(z.object({
  path: z.string().min(1).max(4096), access: z.enum(['read-only', 'read-write']),
}).strict()).max(32);
export const hasWritableFolders = (folders: readonly AdditionalFolder[] = []) => folders.some(f => f.access === 'read-write');
const protectedNames = ['.git', '.claude', '.codex', '.agents', '.mcp.json'];

export function normalizeAdditionalFolders(folders: AdditionalFolder[], cwd: string): AdditionalFolder[] {
  const root = realpathSync.native(cwd), result: AdditionalFolder[] = [];
  for (const folder of folders) {
    if (!isAbsolute(folder.path)) throw new BridgeError('invalid_folders', 'Approved folder paths must be absolute.');
    let path: string;
    try { path = realpathSync.native(folder.path); if (!statSync(path).isDirectory()) throw new Error(); }
    catch { throw new BridgeError('invalid_folders', 'Each approved folder must exist and be a directory.'); }
    if (within(root, path) || within(path, root)) throw new BridgeError('invalid_folders', 'Additional folders must be separate from the main workspace, not its parents or children.');
    if (result.some(f => within(f.path, path) || within(path, f.path))) throw new BridgeError('invalid_folders', 'Approved folders must not overlap.');
    if (folder.access === 'read-write' && path.split(sep).some(p => protectedNames.includes(p.toLowerCase().replace(/[ .]+$/, '')))) {
      throw new BridgeError('invalid_folders', 'Git metadata and agent configuration cannot be approved for writing.');
    }
    result.push({ path, access: folder.access });
  }
  return result;
}

export function assertAdditionalFolders(c: Conversation) {
  const folders = c.additionalFolders ?? [];
  if (!folders.length) return;
  if (c.mode !== 'review' || c.scope === 'host') throw new BridgeError('invalid_folders', 'Additional folder grants apply to workspace-scoped review conversations.');
  const normalized = normalizeAdditionalFolders(additionalFoldersSchema.parse(folders), c.cwd);
  if (normalized.some((f, i) => normalize(f.path) !== normalize(folders[i]!.path))) {
    throw new BridgeError('approved_folder_changed', 'An approved folder moved or changed its symlink target. Start a new conversation after reviewing its access.');
  }
}

// A child-only native profile. No user configuration is written, and cwd is not
// a writable root merely because a review has writable output folders.
export function codexFolderProfile(c: Conversation, executable?: string) {
  if (!c.additionalFolders?.length) return null;
  const filesystem: Record<string, string | Record<string, string>> = { ':minimal': 'read', [c.cwd]: 'read' };
  for (const f of c.additionalFolders) {
    filesystem[f.path] = f.access === 'read-only' ? 'read' : Object.fromEntries([
      ['.', 'write'], ...protectedNames.map(name => [name, 'read']),
    ]);
  }
  // Loading native project instructions launches the Codex executable inside the
  // read sandbox. :minimal does not include arbitrary CLI installation paths.
  // Allow only the selected program and its symlink target, never their directory.
  if (executable) {
    filesystem[resolve(executable)] = 'read';
    try { filesystem[realpathSync.native(executable)] = 'read'; }
    catch { throw new BridgeError('cli_missing', 'The selected Codex executable cannot be resolved.'); }
  }
  return { id: `agent-bridge-folders-${c.id}`, profile: { filesystem, network: { enabled: false } } };
}
