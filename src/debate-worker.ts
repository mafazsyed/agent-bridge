import { setTimeout as delay } from 'node:timers/promises';
import { config } from './config.js';
import { advanceDebate } from './debate.js';
import { Bridge, requireTopLevel } from './service.js';
import { BridgeError } from './types.js';

// This host process schedules ordinary review jobs. It never runs model code
// and never occupies a model slot (including when maxActive is one).
requireTopLevel();
const id = process.argv[2];
if (!id) throw new Error('Missing debate ID');
const bridge = new Bridge(config(false));
try {
  if (bridge.store.claimDebate(id)) {
    let nextHeartbeat = 0;
    while (true) {
      if (Date.now() >= nextHeartbeat) {
        if (!bridge.store.heartbeatDebate(id)) break;
        bridge.reconcile();
        nextHeartbeat = Date.now() + 10_000;
      }
      if (!advanceDebate(bridge, id)) break;
      await delay(750);
    }
  }
} catch (error) {
  bridge.store.endDebate(id, error instanceof BridgeError ? error.code : 'coordinator_failed');
} finally { bridge.close(); }
