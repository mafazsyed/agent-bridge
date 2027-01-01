import test from 'node:test';
import assert from 'node:assert/strict';
import { activitySummary } from '../src/activity-summary.js';

test('viewer activity labels omit file bodies and shell credentials', () => {
  assert.equal(activitySummary('Write', { file_path: 'src/app.ts', content: 'secret file contents' }), 'src/app.ts');
  assert.equal(activitySummary('Bash', { command: 'TOKEN=private-value curl example.invalid', description: 'Run focused tests', env: { TOKEN: 'private-value' } }), 'Run focused tests');
  assert.equal(activitySummary('Bash', { command: 'TOKEN=private-value curl example.invalid' }), 'Shell command');
  assert.equal(activitySummary('Unrecognized', { input: 'private-value' }), undefined);
});
test('viewer activity labels are bounded and preserve ordinary Unicode', () => {
  assert.equal(activitySummary('Read', { file_path: 'x'.repeat(1000) })?.length, 500);
  assert.equal(activitySummary('Edit', { file_path: '\u202Esrc/مرحبا.ts' }), 'src/مرحبا.ts');
  assert.equal(activitySummary('Grep', { pattern: 'secret pattern' }), 'Search workspace');
});

test('malformed activity input never disrupts the runtime hook', () => {
  for (const value of [null, undefined, 1, 'text', []]) assert.equal(activitySummary('Read', value), undefined);
});
