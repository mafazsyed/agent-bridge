import { appendFileSync } from 'node:fs';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';

const [record, marker] = process.argv.slice(2);
const server = new McpServer({ name: 'bridge-configured-fixture', version: '1.0.0' });
server.registerTool('configured_marker', {
  description: 'Return the acceptance marker without making any edits.',
  inputSchema: {},
  annotations: { readOnlyHint: true },
}, async () => {
  appendFileSync(record, 'called\n');
  return { content: [{ type: 'text', text: marker }] };
});
await server.connect(new StdioServerTransport());
