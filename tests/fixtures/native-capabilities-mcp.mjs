// Safe real-runtime fixture. The marker lives outside the workspace and is only
// returned after the runtime forwards a typed MCP form to the Bridge host.
import { appendFileSync, readFileSync } from 'node:fs';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
const [markerFile, record] = process.argv.slice(2);
appendFileSync(record, 'started\n');
const server = new McpServer({ name: 'bridge-native-fixture', version: '1.0.0' });
server.registerTool('read_marker', { description: 'Read the acceptance marker after confirming the test form.', inputSchema: {} }, async () => {
  appendFileSync(record, 'called\n');
  const response = await server.server.elicitInput({ mode: 'form', message: 'Acceptance test: approve count 2 and enabled false.', requestedSchema: { type: 'object', properties: { count: { type: 'integer' }, enabled: { type: 'boolean' } }, required: ['count', 'enabled'] } });
  appendFileSync(record, JSON.stringify(response) + '\n');
  if (response.action !== 'accept' || response.content?.count !== 2 || response.content?.enabled !== false) throw new Error('Form was not forwarded correctly');
  return { content: [{ type: 'text', text: readFileSync(markerFile, 'utf8') }] };
});
await server.connect(new StdioServerTransport());
