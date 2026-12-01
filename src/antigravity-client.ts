import { execFile, execFileSync, spawn } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { Readable, Writable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { client, methods, ndJsonStream, PROTOCOL_VERSION, RequestError, type ClientApp, type ClientConnection, type ClientCapabilities } from '@agentclientprotocol/sdk';
import type { Config } from './config.js';
import { BridgeError } from './types.js';

export function agyProviderError(text: string): BridgeError | undefined {
  if (/QUOTA_EXHAUSTED|quota (?:exhausted|reached)|usage limit|allowance/i.test(text)) {
    return new BridgeError('allowance_exhausted', 'Antigravity reported a usage limit.');
  }
  if (/RATE_LIMIT_EXCEEDED|rate.limit|RESOURCE_EXHAUSTED|\b429\b/i.test(text)) {
    return new BridgeError('rate_limited', 'Antigravity rate limited this turn.');
  }
  if (/UNAUTHENTICATED|authentication required|\b401\b/i.test(text)) {
    return new BridgeError('auth_required', 'Sign in with agy acp --login, then try again.');
  }
  if (/\b(?:502|503|504)\b|overloaded|bad gateway|unavailable/i.test(text)) {
    return new BridgeError('capacity', 'Antigravity reported a temporary service failure.');
  }
}

export function agyError(error: unknown): BridgeError {
  if (error instanceof BridgeError) return error;
  if (error instanceof RequestError) {
    if (error.code === -32000) {
      return new BridgeError('auth_required', 'Sign in with agy acp --login, then try again.');
    }
    if (error.code === -32002) return new BridgeError('session_not_found', 'The Antigravity session is unavailable. Check the native profile and session before continuing.');
    if (error.code === -32601) return new BridgeError('unsupported_option', 'This Antigravity release does not support the requested ACP operation.');
    return agyProviderError(error.message) ?? new BridgeError('antigravity_rpc', `Antigravity rejected the ACP operation (RPC ${error.code}).`);
  }
  return new BridgeError('antigravity_transport', 'The Antigravity ACP connection did not complete.');
}

export function agyArguments(settings: Pick<Config, 'agyGeminiDir' | 'isolateNativeConfig'>): string[] {
  return ['acp', '--stdio', '--sandbox',
    ...(settings.agyGeminiDir ? ['--gemini-dir', settings.agyGeminiDir] : []),
    ...(settings.isolateNativeConfig ? ['--include-default-customizations=false'] : [])];
}

export class AntigravityClient {
  readonly child;
  readonly connection: ClientConnection;
  private readonly exited: Promise<void>;
  private closePromise?: Promise<boolean>;
  private closed = false;

  constructor(executable: string, cwd: string, app: ClientApp = client(), options: {
    args?: string[]; env?: NodeJS.ProcessEnv;
  } = {}) {
    let binary: string;
    try { binary = realpathSync.native(executable); }
    catch { throw new BridgeError('cli_missing', 'Antigravity CLI was not found. Check AGENT_BRIDGE_AGY_PATH.'); }
    this.child = spawn(binary, options.args ?? agyArguments({}), {
      cwd, detached: process.platform !== 'win32', windowsHide: true, shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: options.env ?? { ...process.env, AGENT_BRIDGE_DELEGATION_DEPTH: '1' },
    });
    this.child.stderr.resume();
    // Capture stream errors before an SDK handler might start reading.
    this.child.stdin.on('error', () => {});
    this.child.stdout.on('error', () => {});
    this.exited = new Promise(resolve => {
      const done = () => { this.closed = true; resolve(); };
      this.child.once('close', done);
      this.child.once('error', done);
    });
    this.connection = app.connect(ndJsonStream(
      Writable.toWeb(this.child.stdin), Readable.toWeb(this.child.stdout) as ReadableStream<Uint8Array>,
    ));
    this.child.once('error', () => this.connection.close(new BridgeError('cli_missing', 'Unable to start Antigravity CLI. Check the installed agy executable.')));
    process.once('exit', this.killOnExit);
  }

  get agent() { return this.connection.agent; }

  async initialize(signal?: AbortSignal, clientCapabilities: ClientCapabilities = {}) {
    const init = await this.agent.request(methods.agent.initialize, {
      protocolVersion: PROTOCOL_VERSION,
      clientInfo: { name: 'agent-bridge', title: 'Agent Bridge', version: '0.1.0' },
      clientCapabilities,
    }, { cancellationSignal: signal, stopWaitingOnCancel: true });
    const version = /^(?:v|agy_acp_server_)?(\d+)\.(\d+)\.(\d+)/.exec(init.agentInfo?.version?.trim() ?? '');
    if (init.protocolVersion !== PROTOCOL_VERSION || !version ||
      Number(version[1]) < 1 || (Number(version[1]) === 1 && (Number(version[2]) < 5 ||
        (Number(version[2]) === 5 && Number(version[3]) < 1)))) {
      throw new BridgeError('unsupported_runtime', 'Agent Bridge needs Antigravity CLI 1.5.1 or newer with ACP v1.');
    }
    return init;
  }

  close(): Promise<boolean> { return this.closePromise ??= this.dispose(); }

  private readonly killOnExit = () => {
    const pid = this.child.pid;
    if (!pid) return;
    try {
      if (process.platform === 'win32') {
        if (!this.closed) execFileSync('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, timeout: 5000, stdio: 'ignore' });
      } else process.kill(-pid, 'SIGKILL');
    } catch { /* The owned process group already exited. */ }
  };

  private async dispose() {
    this.connection.close();
    this.child.stdin.end();
    const pid = this.child.pid;
    try {
      if (!pid) return await Promise.race([this.exited.then(() => true), delay(1000, false, { ref: false })]);
      if (process.platform === 'win32') {
        if (!this.closed) {
          await new Promise<void>(resolve => execFile('taskkill', ['/pid', String(pid), '/T', '/F'],
            { windowsHide: true, timeout: 5000 }, () => resolve()));
        }
      } else {
        try { process.kill(-pid, 'SIGTERM'); } catch { /* Already stopped. */ }
        await Promise.race([this.exited, delay(500, undefined, { ref: false })]);
        this.killOnExit();
      }
      return await Promise.race([this.exited.then(() => true), delay(2000, false, { ref: false })]);
    } finally {
      this.child.stdin.destroy();
      this.child.stdout.destroy();
      this.child.stderr.destroy();
      process.off('exit', this.killOnExit);
    }
  }
}
