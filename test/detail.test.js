import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { buildIndexDetail, buildNodeDetail, buildPipelineDetail, countMappingFields, describeProcessor } from '../src/detail.js';

const load = (n) => JSON.parse(readFileSync(new URL(`../mock/detail/${n}.json`, import.meta.url), 'utf8'));

test('countMappingFields counts objects, leaves and multi-fields', () => {
  const m = { properties: { a: { type: 'keyword' }, o: { properties: { x: { type: 'long' }, y: { type: 'text', fields: { raw: { type: 'keyword' } } } } } } };
  assert.equal(countMappingFields(m), 5); // a, o, o.x, o.y, o.y.raw
});

test('pipeline detail surfaces silent failures and processors that never run', () => {
  // Real prod geoip pipeline: processor #3 fails ~18% of docs but has ignore_failure.
  const d = buildPipelineDetail({ definition: load('pipeline'), stats: load('pipelineStats'), usage: load('pipelineUsage') }, { name: 'geoip', summary: { rate: 900 } });
  assert.equal(d.failed, 0, 'the pipeline itself reports no failures');
  const silent = d.processors.filter((p) => p.ignoreFailure && p.failed > 0);
  assert.equal(silent.length, 1);
  assert.match(silent[0].summary, /X-Original-Forwarded-For/);
  assert.ok(silent[0].failedPct > 10);
  assert.ok(d.processors.some((p) => p.type === 'script' && p.neverRan && p.condition));
  assert.ok(d.usedBy.length > 10);
  assert.equal(describeProcessor('remove', { field: ['a', 'b'] }), 'a, b');
  assert.equal(describeProcessor('pipeline', { name: 'x' }), '→ x');
});

test('node detail derives memory pressure and drops idle thread pools', () => {
  const n = buildNodeDetail(load('nodeStats'), load('nodeInfo'));
  assert.ok(n.memory.pressurePct > 0 && n.memory.pressurePct < 100);
  assert.ok(n.threadPools.length > 3 && n.threadPools.length < 45);
  assert.ok(n.threadPools.every((p) => p.completed > 0 || p.active > 0 || p.queue > 0 || p.rejected > 0));
  assert.ok(n.breakers.find((b) => b.name === 'parent'));
  assert.ok(n.jvm.args.length > 0);
});

test('index detail: shards, fields vs limit, lifecycle timing', () => {
  const policies = JSON.parse(readFileSync(new URL('../mock/ilmPolicies.json', import.meta.url), 'utf8'));
  const x = buildIndexDetail(
    { settings: load('indexSettings'), mapping: load('indexMapping'), stats: load('indexStats'), shards: load('indexShards'), ilm: load('indexIlm') },
    { name: 'sample', policies, now: Date.now() },
  );
  assert.ok(x.shards.length >= 1);
  assert.ok(x.mapping.fields > 0 && x.mapping.limit >= 1000);
  assert.ok(x.lifecycle?.policy);
  assert.ok(x.lifecycle.policyText.includes('delete after'));
});

test('data stream detail: next rollover by size beats age when ingest is fast', async () => {
  const { buildDataStreamDetail } = await import('../src/detail.js');
  const GB = 1024 ** 3;
  const now = 10 * 86_400_000;
  const ds = { name: 'logs-x', status: 'green', ilmPolicy: 'p', writeIndex: '.ds-logs-x-2026.11.18-000002', backingIndices: ['.ds-logs-x-2026.11.17-000001', '.ds-logs-x-2026.11.18-000002'], generation: 2, rate: 1000 };
  const indices = [
    { name: '.ds-logs-x-2026.11.17-000001', tiers: ['warm'], ilm: { phase: 'warm', step: 'complete', ageMs: 86_400_000 }, deletesInMs: 6 * 86_400_000, docs: 1e7, storeBytes: 20 * GB, priBytes: 10 * GB, pri: 1, rep: 1, maxShardBytes: 10 * GB },
    // 20 GB shard of 30 GB, 1000 docs/s × 1 KB/doc on 1 shard ≈ 3.6 GB/h → ~2.8h left
    { name: '.ds-logs-x-2026.11.18-000002', tiers: ['hot'], ilm: { phase: 'hot', step: 'check-rollover-ready', ageMs: 3_600_000 }, createdAt: now - 3_600_000, docs: 20 * 1024 ** 2, storeBytes: 40 * GB, priBytes: 20 * GB, pri: 1, rep: 1, maxShardBytes: 20 * GB, rate: 1000 },
  ];
  const policies = { p: { policy: { phases: { hot: { actions: { rollover: { max_age: '1d', max_primary_shard_size: '30gb' } } }, warm: { min_age: '1h', actions: {} }, delete: { min_age: '7d', actions: {} } } } } };
  const d = buildDataStreamDetail({ rawDs: null, ds, indices, policies, writeSettings: null, writeMapping: null }, { now });
  assert.equal(d.backing.length, 2);
  assert.equal(d.rollover.next.by, 'size');
  assert.ok(Math.abs(d.rollover.next.eta / 3_600_000 - 2.84) < 0.1, `eta ${d.rollover.next.eta / 3_600_000}h`);
  assert.ok(Math.abs(d.rollover.byAge.etaMs / 3_600_000 - 23) < 0.01);
  assert.equal(d.deleteAfterMs, 7 * 86_400_000);
});
