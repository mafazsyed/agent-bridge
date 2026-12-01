import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv';
import { BridgeError } from './types.js';

export const MCP_FORM_QUESTION = 'MCP form response (JSON)';
export const ELICITATION_TOOLS = ['claude.mcpElicitation', 'codex.mcpElicitation', 'antigravity.mcpElicitation'];
export interface ElicitationInput {
  serverName: string; message: string; mode?: string; url?: string;
  requestedSchema?: Record<string, unknown>; elicitationId?: string;
}
// Keep the native schema and the exact answer together in the existing permission
// channel. No browser is opened and no credentials are guessed by this adapter.
export function elicitationInput(request: ElicitationInput): Record<string, unknown> {
  if (typeof request.serverName !== 'string' || typeof request.message !== 'string' || JSON.stringify(request).length > 100_000) throw new BridgeError('invalid_elicitation', 'Invalid MCP request.');
  if (request.mode === 'url') {
    if (!request.url || !['https:', 'http:'].includes(new URL(request.url).protocol)) throw new BridgeError('invalid_elicitation', 'MCP authentication requires an HTTP(S) URL.');
    return { ...request };
  }
  if (![undefined, 'form', 'openai/form', 'openaiForm'].includes(request.mode) || !request.requestedSchema || request.requestedSchema.type !== 'object') throw new BridgeError('invalid_elicitation', 'Unsupported MCP form.');
  return { ...request, mode: 'form', questions: [{ question: MCP_FORM_QUESTION }] };
}
export function elicitationContent(input: Record<string, unknown>, answers?: Record<string, string>): Record<string, unknown> | undefined {
  if (input.mode === 'url') return undefined;
  try {
    const value: unknown = JSON.parse(answers?.[MCP_FORM_QUESTION] ?? '');
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected object');
    const check = new AjvJsonSchemaValidator().getValidator(input.requestedSchema as Record<string, unknown>);
    if (!check(value).valid) throw new Error('Schema mismatch');
    return value as Record<string, unknown>;
  } catch { throw new BridgeError('invalid_answers', 'Supply a JSON object matching the MCP requestedSchema under the exact MCP form question.'); }
}
