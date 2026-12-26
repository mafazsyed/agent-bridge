import { BridgeError, NATIVE_DEFAULT, type Runtime } from './types.js';

export const PERSISTENT_TIMEOUT_SECONDS = 24 * 60 * 60;
const STANDARD_MAX_SECONDS = 2 * 60 * 60;
const STANDARD_DEFAULT_SECONDS = 30 * 60;

export function runTimeout(runtime: Runtime, effort: string, seconds?: number) {
  const persistent = runtime === 'codex' && effort === 'persistent';
  if (!persistent && seconds !== undefined && seconds > STANDARD_MAX_SECONDS) {
    throw new BridgeError('invalid_input', 'Only Codex runs with persistent effort can exceed 7200 seconds.');
  }
  return {
    timeoutMs: (seconds ?? (persistent ? PERSISTENT_TIMEOUT_SECONDS : STANDARD_DEFAULT_SECONDS)) * 1000,
    // Only the worker knows which effort the native configuration will select.
    timeoutPending: seconds === undefined && runtime === 'codex' && effort === NATIVE_DEFAULT,
  };
}
