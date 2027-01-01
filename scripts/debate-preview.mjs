import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
if (!existsSync(join(root, 'dist/debate-worker.js'))) {
  console.error('Build Agent Bridge with npm run build before opening the preview.');
  process.exit(1);
}
const server = {
  type: 'stdio', command: process.execPath, args: [join(root, 'dist/cli.js'), 'mcp'],
  env: { AGENT_BRIDGE_HOME: join(homedir(), '.agent-bridge-debate-preview') },
};
const result = spawnSync(process.env.AGENT_BRIDGE_CLAUDE_PATH || 'claude', [
  '--plugin-dir', join(root, 'plugins/agent-bridge-debate'), '--strict-mcp-config',
  '--mcp-config', JSON.stringify({ mcpServers: { 'agent-bridge': server } }),
], { stdio: 'inherit', cwd: process.argv[2] || process.cwd() });
if (result.error) console.error(result.error.message);
process.exitCode = result.status ?? 1;
