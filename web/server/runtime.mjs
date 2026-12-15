import { offlineWatchdog } from './alarms.mjs';
import { ready } from './db.mjs';
import { closeEnrollment } from './enrollment.mjs';
import { collectGatewayAttempts } from './gateways.mjs';

// Background work of the app process: the offline watchdog and the gateway
// connection journal reader.

const key = Symbol.for('pulse.runtime');

export function startRuntime() {
  if (globalThis[key]) return;
  const timers = [];
  globalThis[key] = { timers };
  function repeat(callback, ms) {
    let running = false;
    const execute = async () => {
      if (running) return;
      running = true;
      try { await ready(); await callback(); } catch (error) { console.error('Background task failed:', error.message); } finally { running = false; }
    };
    const timer = setInterval(execute, ms);
    timer.unref();
    timers.push(timer);
    void execute();
  }
  repeat(offlineWatchdog, 30000);
  repeat(collectGatewayAttempts, 3000);
}

export function stopRuntime() {
  for (const timer of globalThis[key]?.timers || []) clearInterval(timer);
  delete globalThis[key];
  closeEnrollment();
}
