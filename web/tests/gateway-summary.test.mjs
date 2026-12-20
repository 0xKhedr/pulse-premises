import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';

const source = readFileSync(new URL('../components/dashboard/gateway-summary-data.ts', import.meta.url), 'utf8');
const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } });
const { summarizeGateways } = await import(`data:text/javascript;base64,${Buffer.from(outputText).toString('base64')}`);

const gateway = (id, name) => ({ ids: { gateway_id: id }, name });

test('gateway summary separates offline and unknown gateways and prioritizes attention', () => {
  const summary = summarizeGateways([gateway('online'), gateway('unknown'), gateway('offline')], {
    online: { connected_at: '2026-12-16T10:00:00Z' },
    offline: { connected_at: '2026-12-15T10:00:00Z', disconnected_at: '2026-12-16T09:00:00Z' },
  });
  assert.deepEqual([summary.total, summary.online, summary.offline, summary.unknown], [3, 1, 1, 1]);
  assert.deepEqual(summary.items.map(item => item.id), ['offline', 'unknown', 'online']);
  assert.equal(summary.uplinks, null);
  assert.equal(summary.downlinks, null);
});

test('unavailable statistics do not report confirmed outages or zero traffic', () => {
  const summary = summarizeGateways([gateway('gateway-a')], null);
  assert.equal(summary.stats_available, false);
  assert.equal(summary.unknown, 1);
  assert.equal(summary.offline, 0);
  assert.equal(summary.uplinks, null);
  assert.equal(summary.last_uplink, null);
});

test('traffic aggregates string and numeric counters and uses the latest activity', () => {
  const summary = summarizeGateways([gateway('first'), gateway('second')], {
    first: { connected_at: '2026-12-16T10:00:00Z', last_status_received_at: '2026-12-16T10:01:00Z', last_uplink_received_at: '2026-12-16T10:05:00Z', uplink_count: '12', downlink_count: '0' },
    second: { connected_at: '2026-12-16T10:00:00Z', last_uplink_received_at: '2026-12-16T10:03:00Z', uplink_count: 8, downlink_count: 3 },
  });
  assert.equal(summary.uplinks, 20);
  assert.equal(summary.downlinks, 3);
  assert.equal(summary.last_uplink, '2026-12-16T10:05:00Z');
  assert.equal(summary.items[0].last_seen, '2026-12-16T10:05:00Z');
});

test('a connection newer than its recorded disconnect is online', () => {
  const summary = summarizeGateways([gateway('reconnected')], {
    reconnected: { connected_at: '2026-12-16T10:00:00Z', disconnected_at: '2026-12-16T09:00:00Z' },
  });
  assert.equal(summary.online, 1);
  assert.equal(summary.offline, 0);
});

test('empty inventory and invalid statistics remain safe to display', () => {
  assert.equal(summarizeGateways([], {}).total, 0);
  const summary = summarizeGateways([gateway('bad-data')], {
    'bad-data': { last_status_received_at: 'invalid', uplink_count: 'invalid', downlink_count: -1 },
  });
  assert.equal(summary.items[0].last_seen, null);
  assert.equal(summary.uplinks, null);
  assert.equal(summary.downlinks, null);
});
