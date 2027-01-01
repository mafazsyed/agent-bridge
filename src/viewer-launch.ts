import { createRequire } from 'node:module';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { z } from 'zod';
import { BridgeError } from './types.js';

export const dashboardSchema = z.object({
  view: z.enum(['overview', 'active', 'attention', 'window']).optional(),
  runId: z.string().uuid().optional(),
  debateId: z.string().uuid().optional(),
}).strict();

export function dashboardTarget(input: z.input<typeof dashboardSchema>) {
  const { view, runId, debateId } = dashboardSchema.parse(input);
  if ([view, runId, debateId].filter(Boolean).length > 1)
    throw new BridgeError('invalid_input', 'Choose only one of view, runId or debateId.');
  return runId ? 'run:' + runId : debateId ? 'debate:' + debateId : view ?? 'overview';
}

function desktopCommand(root: string) {
  const configured = process.env.AGENT_BRIDGE_DESKTOP_PATH;
  if (configured) {
    if (!isAbsolute(configured) || !existsSync(configured))
      throw new BridgeError('viewer_not_installed', 'Set AGENT_BRIDGE_DESKTOP_PATH to the absolute path of the AgentBridge executable.');
    return { program: configured, args: [] };
  }
  const require = createRequire(import.meta.url);
  try {
    const program = require(join(root, 'desktop', 'node_modules', 'electron')) as string;
    return { program, args: [join(root, 'desktop')] };
  } catch {
    const name = process.platform === 'darwin' ? 'AgentBridge.app/Contents/MacOS/AgentBridge' :
      process.platform === 'win32' ? 'AgentBridge.exe' : 'AgentBridge';
    const bundle = join(root, 'release', 'AgentBridge-' + process.platform + '-' + process.arch, name);
    if (existsSync(bundle)) return { program: bundle, args: [] };
    if (process.platform === 'darwin' && existsSync(join('/Applications', name)))
      return { program: join('/Applications', name), args: [] };
    throw new BridgeError('viewer_not_installed', 'Install the optional dashboard with npm --prefix desktop ci --omit=dev in the AgentBridge checkout or set AGENT_BRIDGE_DESKTOP_PATH to its executable.');
  }
}

export async function launchViewer(input: z.input<typeof dashboardSchema> = {}, stateDir = process.env.AGENT_BRIDGE_HOME) {
  const target = dashboardTarget(input);
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  if (!existsSync(join(root, 'dist', 'viewer-reader.js'))) throw new BridgeError('viewer_not_built', 'Run npm run build before opening the dashboard.');
  const { program, args } = desktopCommand(root);
  const child = spawn(program, [...args, '--dashboard=' + target], {
    detached: true, stdio: 'ignore', windowsHide: false,
    env: { ...process.env, AGENT_BRIDGE_HOME: stateDir, ELECTRON_RUN_AS_NODE: undefined,
      AGENT_BRIDGE_NODE_PATH: args.length ? process.execPath : undefined },
  });
  await new Promise<void>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout>;
    const fail = () => { clearTimeout(timer); reject(new BridgeError('viewer_start_failed', 'The viewer could not start. Run npm --prefix desktop start in the checkout to see its startup diagnostics.')); };
    child.once('error', fail);
    child.once('exit', (code, signal) => { clearTimeout(timer); if (code !== 0 || signal) fail(); else resolve(); });
    child.once('spawn', () => { timer = setTimeout(resolve, 500); });
  });
  child.unref();
  return { requested: true, target };
}
