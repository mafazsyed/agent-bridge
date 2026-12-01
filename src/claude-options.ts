import type { Options } from '@anthropic-ai/claude-agent-sdk';
import type { Config } from './config.js';

// Delegated tasks inherit the installed runtime's configured integrations. Metadata
// probes stay inert: listing models must not start every configured MCP server/hook.
export function claudeOptions(settings: Config, discovery = false): Pick<Options, 'pathToClaudeCodeExecutable' | 'settingSources' | 'mcpServers' | 'strictMcpConfig' | 'extraArgs' | 'env'> {
  return {
    pathToClaudeCodeExecutable: settings.executable,
    ...(discovery || settings.isolateNativeConfig ? {
      settingSources: [], mcpServers: {}, strictMcpConfig: true,
      extraArgs: { 'no-chrome': null, 'disable-slash-commands': null },
    } : { settingSources: ['user', 'project', 'local'] }),
    env: { ...process.env, AGENT_BRIDGE_DELEGATION_DEPTH: '1' },
  };
}
