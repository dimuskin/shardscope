import { test } from 'node:test';
import assert from 'node:assert/strict';

import { buildForecast, describePolicy, parseDuration, residency, summarizePolicy } from '../src/forecast.js';

const GB = 1024 ** 3;
// The real prod policies (2026-11-18).
const APP_LONG = {
  delete: { min_age: '90d', actions: { delete: {} } },
  warm: { min_age: '2h', actions: { forcemerge: { max_num_segments: 1 } } },
  hot: { min_age: '0ms', actions: { rollover: { max_age: '7d', max_primary_shard_size: '10gb' } } },
};
const APP_SHORT = {
  delete: { min_age: '7d', actions: { delete: {} } },
  warm: { min_age: '1h', actions: {} },
  hot: { min_age: '0ms', actions: { rollover: { max_age: '1d', max_primary_shard_size: '30gb' } } },
};

test('parseDuration', () => {
  assert.equal(parseDuration('90d'), 90 * 86_400_000);
  assert.equal(parseDuration('2h'), 7_200_000);
  assert.equal(parseDuration('0ms'), 0);
  assert.equal(parseDuration('nope'), null);
});

test('summarize + describe the real policies', () => {
  assert.equal(describePolicy(summarizePolicy(APP_LONG)), 'rollover 7d / 10 GB/shard → warm after 2h → delete after 90d');
  assert.equal(describePolicy(summarizePolicy({ hot: { actions: {} } })), 'never deleted');
});

test('residency: size-based rollover wins when ingest is fast', () => {
  const tiersPresent = new Set(['hot', 'warm']);
  // 240 GB/day incl. 1 replica → 120 GB/day primary on 1 shard → 30 GB shard in 6h
  const r = residency(summarizePolicy(APP_SHORT), { bytesPerDay: 240 * GB, pri: 1, rep: 1, tiersPresent });
  assert.equal(r.rolloverDays, 0.25);
  const hot = r.tiers.find((t) => t.tier === 'hot');
  const warm = r.tiers.find((t) => t.tier === 'warm');
  assert.ok(Math.abs(hot.days - (0.25 + 1 / 24)) < 1e-9);
  assert.ok(Math.abs(warm.days - (7 - 1 / 24)) < 1e-9);
  // no warm nodes → everything stays on hot until delete
  const r2 = residency(summarizePolicy(APP_SHORT), { bytesPerDay: 240 * GB, pri: 1, rep: 1, tiersPresent: new Set(['hot']) });
  assert.equal(r2.tiers.length, 1);
  assert.ok(Math.abs(r2.tiers[0].days - 7.25) < 1e-9);
});

function node(tier, totalGb, usedGb, storeGb) {
  return { isData: true, tier, storeBytes: storeGb * GB, disk: { total: totalGb * GB, available: (totalGb - usedGb) * GB, low: 85 } };
}

test('an orphan growing with no lifecycle drives days-to-low-watermark', () => {
  const nodes = [node('hot', 400, 100, 90), node('hot', 400, 100, 90), node('warm', 7000, 500, 480)];
  const indices = [
    { name: '.ds-x-2026.11.18-000002', docs: 1e6, storeBytes: 10 * GB, tiers: ['hot'], pri: 1, rep: 1, ilm: { policy: 'p' } },
    { name: '.ds-x-2026.11.01-000001', docs: 4e7, storeBytes: 400 * GB, tiers: ['warm'], pri: 1, rep: 1, ilm: { policy: 'p' } },
    { name: '.ds-old-hist-000530', docs: 1e8, storeBytes: 100 * GB, tiers: ['hot'], pri: 1, rep: 1, orphan: true, ilm: null },
    { name: 'rt', docs: 7e5, storeBytes: 20 * GB, tiers: ['hot'], pri: 2, rep: 1, ilm: null },
  ];
  const dataStreams = [{ name: 'x', ilmPolicy: 'p', backingIndices: ['.ds-x-2026.11.01-000001', '.ds-x-2026.11.18-000002'], writeIndex: '.ds-x-2026.11.18-000002' }];
  // orphan: 1000 docs/s × (100 GB / 1e8 docs) × 86400 = 86.4 GB/day; rt not growing
  const rates = { span: 3600, rates: { '.ds-old-hist-000530': 1000, '.ds-x-2026.11.18-000002': 50, rt: 0 } };
  const f = buildForecast({ dataStreams, indices, nodes, policies: { p: { policy: { phases: APP_LONG } } }, rates, now: 0 });
  const hot = f.tiers.find((t) => t.tier === 'hot');
  const orphan = hot.contributors.find((c) => c.name === '.ds-old-hist-000530');
  assert.ok(orphan.unbounded);
  assert.ok(Math.abs(orphan.perDay / GB - 86.4) < 0.1);
  assert.ok(hot.contributors.find((c) => c.name === 'rt').static, 'a non-growing plain index is static, not a problem');
  assert.ok(hot.daysToLow > 5 && hot.daysToLow < 9, `daysToLow ${hot.daysToLow}`);
  const warm = f.tiers.find((t) => t.tier === 'warm');
  assert.equal(warm.unboundedPerDay, 0);
  assert.ok(warm.fits);
  assert.ok(f.streams.x.bytesPerDay > 0);
});

test('retention that does not fit the tier is detected', () => {
  const nodes = [node('hot', 400, 50, 40), node('warm', 1000, 100, 90)];
  const indices = [{ name: '.ds-y-2026.11.18-000001', docs: 1e6, storeBytes: 10 * GB, tiers: ['hot'], pri: 1, rep: 1, ilm: { policy: 'p' } }];
  const dataStreams = [{ name: 'y', ilmPolicy: 'p', backingIndices: ['.ds-y-2026.11.18-000001'], writeIndex: '.ds-y-2026.11.18-000001' }];
  // ~10.7 KB/doc × 100 docs/s ≈ 86 GB/day × 90 days ≫ 1 TB of warm
  const f = buildForecast({ dataStreams, indices, nodes, policies: { p: { policy: { phases: APP_LONG } } }, rates: { span: 3600, rates: { '.ds-y-2026.11.18-000001': 100 } }, now: 0 });
  assert.equal(f.tiers.find((t) => t.tier === 'warm').fits, false);
});
