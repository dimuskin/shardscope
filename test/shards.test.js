import assert from 'node:assert/strict';
import { test } from 'node:test';

import { buildNotStarted, buildShardDetail, parseRelocation } from '../src/shards.js';

test('parseRelocation reads the _cat/shards "a -> ip id b" form', () => {
  assert.deepEqual(parseRelocation('warm-1 -> 10.0.0.1 kP2x warm-2'), { from: 'warm-1', to: 'warm-2' });
  assert.equal(parseRelocation('warm-1'), null);
});

test('buildNotStarted: only non-STARTED copies, matched to their recovery', () => {
  const now = Date.parse('2026-11-19T12:00:00Z');
  const shards = [
    { index: 'a', shard: '0', prirep: 'p', state: 'STARTED', node: 'n1', store: '10' },
    { index: 'a', shard: '0', prirep: 'r', state: 'UNASSIGNED', node: null, store: null, 'unassigned.reason': 'NODE_LEFT', 'unassigned.at': '2026-11-19T11:50:00Z', 'unassigned.details': 'node_left [x]' },
    { index: 'b', shard: '1', prirep: 'r', state: 'INITIALIZING', node: 'n2', store: '500' },
    { index: 'c', shard: '0', prirep: 'p', state: 'RELOCATING', node: 'n3 -> 10.0.0.9 id n4', store: '900' },
  ];
  const recovery = [
    { index: 'b', shard: '1', target_node: 'n2', source_node: 'n1', type: 'peer', stage: 'index', bytes_percent: '40.0%', files_percent: '50.0%', translog_ops_percent: '0.0%', bytes_total: '500', time: '1200' },
    { index: 'c', shard: '0', target_node: 'n4', source_node: 'n3', type: 'peer', stage: 'translog', bytes_percent: '100.0%', files_percent: '100.0%', translog_ops_percent: '60.0%', bytes_total: '900', time: '5000' },
  ];
  const out = buildNotStarted(shards, recovery, now);
  assert.deepEqual(out.map((x) => x.state), ['UNASSIGNED', 'INITIALIZING', 'RELOCATING']);
  assert.equal(out[0].reasonText, 'its node left the cluster');
  assert.equal(out[0].sinceMs, 10 * 60_000);
  assert.equal(out[1].recovery.bytesPercent, 40);
  assert.equal(out[2].node, 'n3');
  assert.equal(out[2].target, 'n4');
  assert.equal(out[2].recovery.stage, 'translog');
});

test('buildShardDetail groups blocking deciders across nodes and drops addresses', () => {
  const d = buildShardDetail({
    index: 'a',
    shard: 0,
    primary: false,
    current_state: 'unassigned',
    unassigned_info: { reason: 'ALLOCATION_FAILED', failed_allocation_attempts: 5 },
    can_allocate: 'no',
    node_allocation_decisions: [
      { node_name: 'n2', node_id: '2', transport_address: '10.0.0.2:9300', node_decision: 'no', weight_ranking: 2, deciders: [{ decider: 'disk_threshold', decision: 'NO', explanation: 'disk' }] },
      { node_name: 'n1', node_id: '1', transport_address: '10.0.0.1:9300', node_decision: 'no', weight_ranking: 1, deciders: [{ decider: 'same_shard', decision: 'NO', explanation: 'same' }, { decider: 'max_retry', decision: 'YES', explanation: 'ok' }] },
      { node_name: 'n3', node_id: '3', node_decision: 'no', weight_ranking: 3, deciders: [{ decider: 'disk_threshold', decision: 'NO', explanation: 'disk' }] },
    ],
  });
  assert.equal(d.state, 'UNASSIGNED');
  assert.deepEqual(d.nodes.map((n) => n.name), ['n1', 'n2', 'n3']);
  assert.equal(d.nodes[0].deciders.length, 1); // YES deciders dropped
  assert.deepEqual(d.blockers.map((b) => [b.decider, b.nodes.length]), [['same_shard', 1], ['disk_threshold', 2]]);
  assert.equal(JSON.stringify(d).includes('10.0.0'), false);
  assert.equal(d.unassigned.failedAttempts, 5);
});

import { readFileSync } from 'node:fs';
import { busiestShards, buildShardCopies, shardCounters, shardRates } from '../src/shards.js';

test('shardRates: per-copy ops/s, a moved or reset copy is skipped', () => {
  const row = (node, idx, q) => ({ index: 'a', shard: '0', prirep: 'p', state: 'STARTED', node, 'indexing.index_total': String(idx), 'search.query_total': String(q) });
  const prev = shardCounters([row('n1', 100, 10), { ...row('n2', 50, 5), prirep: 'r' }]);
  const cur = shardCounters([row('n1', 700, 70), { ...row('n2', 10, 5), prirep: 'r' }]);
  const r = shardRates(prev, cur, 60);
  assert.deepEqual(r.get('a|0|p|n1'), { index: 10, search: 1 });
  assert.equal(r.has('a|0|r|n2'), false);
});

test('busiestShards: top copies with share, per-node totals', () => {
  const rows = [
    { index: 'a', shard: '0', prirep: 'p', node: 'n1', store: '1' },
    { index: 'a', shard: '0', prirep: 'r', node: 'n2', store: '1' },
    { index: 'b', shard: '0', prirep: 'p', node: 'n1', store: '1' },
  ];
  const rates = new Map([['a|0|p|n1', { index: 30, search: 0 }], ['a|0|r|n2', { index: 30, search: 4 }], ['b|0|p|n1', { index: 40, search: 0 }]]);
  const b = busiestShards(rows, rates);
  assert.equal(b.indexing[0].index, 'b');
  assert.equal(b.indexing[0].share, 0.4);
  assert.deepEqual(b.search.map((x) => x.node), ['n2']);
  assert.equal(b.nodes.find((n) => n.node === 'n1').indexShare, 0.7);
  assert.equal(busiestShards(rows, new Map()), null);
});

test('buildShardCopies on a real sample: primary first, replica lag, recovery matched by node', () => {
  const stats = JSON.parse(readFileSync(new URL('../mock/detail/shardStats.json', import.meta.url)));
  const recovery = JSON.parse(readFileSync(new URL('../mock/detail/shardRecovery.json', import.meta.url)));
  const ids = Object.values(stats.indices)[0].shards['0'].map((c) => c.routing.node);
  const names = Object.fromEntries(ids.map((id, i) => [id, Object.values(recovery)[0].shards.find((r) => r.id === 0 && r.primary === (i === 0))?.target.name ?? id]));
  const copies = buildShardCopies({ stats, recovery }, { shard: 0, nodeNames: names });
  assert.equal(copies.length, 2);
  assert.equal(copies[0].primary, true);
  assert.equal(copies[0].lag, null);
  assert.equal(typeof copies[1].lag, 'number');
  assert.ok(copies.every((c) => c.lastRecovery && c.lastRecovery.type));
  assert.ok(copies[0].indexing.total > 0);
});
