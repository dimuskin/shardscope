import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { buildModel, familyOf, parseBytes, shortNodeName, tierOf, watermarkUsedPercent } from '../src/model.js';
import { createHistory } from '../src/history.js';
import { evolveFixture, setMockMeta } from '../src/mock.js';

const load = (n) => JSON.parse(readFileSync(new URL(`../mock/${n}.json`, import.meta.url), 'utf8'));
const NAMES = ['health', 'nodesStats', 'catNodes', 'indices', 'clusterStats', 'healthReport', 'shards', 'dataStreams', 'dataStreamStats', 'ilm', 'slm', 'settings', 'license'];
const fixtures = () => Object.fromEntries(NAMES.map((n) => [n, load(n)]));
const meta = load('_meta');

const CONFIG = {
  heapWarnPercent: 85,
  cpuWarnPercent: 90,
  dataStreamQuietMinutes: 60,
  shardLargeGb: 50,
  shardSmallMb: 1024,
  licenseWarnDays: 30,
};
const model = (raw, extra = {}) => buildModel(raw, { now: meta.capturedAt, config: CONFIG, ...extra });

test('tierOf maps ES roles to a display tier', () => {
  assert.equal(tierOf(['data_content', 'data_hot', 'ingest']), 'hot');
  assert.equal(tierOf(['data_warm']), 'warm');
  assert.equal(tierOf(['master']), 'master');
  assert.equal(tierOf(['data']), 'hot');
  assert.equal(tierOf([]), 'coordinating');
});

test('parseBytes', () => {
  assert.equal(parseBytes('200GB'), 200 * 1024 ** 3);
  assert.equal(parseBytes('500mb'), 500 * 1024 ** 2);
  assert.equal(parseBytes('85%'), null);
});

test('watermarks honour max_headroom on big disks', () => {
  const TB = 1024 ** 4;
  // small disk: plain percent wins
  assert.equal(Math.round(watermarkUsedPercent('85%', '200GB', 0.4 * TB)), 85);
  // 14 TB: 15% would be 2.1 TB free, headroom caps it at 200 GB → ~98.6%
  assert.equal(watermarkUsedPercent('85%', '200GB', 14 * TB).toFixed(1), '98.6');
  // absolute free-space watermark
  assert.equal(Math.round(watermarkUsedPercent('100gb', null, 1000 * 1024 ** 3)), 90);
});

test('familyOf strips .ds- prefix, dates and generations', () => {
  assert.equal(familyOf('.ds-logs-app-accesslogs-2026.11.18-000290'), 'logs-app-accesslogs');
  assert.equal(familyOf('logstash-2026.11.18'), 'logstash');
  assert.equal(familyOf('app-000012'), 'app');
  assert.equal(familyOf('rt_raw'), 'rt_raw');
  assert.equal(shortNodeName('elasticsearch-cluster-es-hot-zone3-0'), 'hot-zone3-0');
});

test('buildModel on the captured prod cluster', () => {
  const m = model(fixtures());
  assert.equal(m.cluster.status, 'green');
  assert.equal(m.nodes.length, 9);
  assert.deepEqual(
    m.tiers.map((t) => [t.name, t.nodes]),
    [
      ['master', 3],
      ['hot', 3],
      ['warm', 3],
    ],
  );
  assert.equal(m.nodes.filter((n) => n.isMaster).length, 1);
  // every started shard is attributed to a node
  assert.equal(
    m.nodes.reduce((s, n) => s + n.shards.total, 0),
    m.shards.states.STARTED,
  );
  // backing indices map to their data stream
  const ds = m.indices.find((i) => i.dataStream === 'logs-app-accesslogs');
  assert.ok(ds);
  assert.equal(ds.family, 'logs-app-accesslogs');
});

test('derived issues: no backups, orphaned .ds- indices, oversized shard', () => {
  const m = model(fixtures());
  const titles = m.issues.map((i) => i.title);
  assert.ok(titles.some((t) => /no snapshot repository/i.test(t)));
  assert.ok(titles.some((t) => /orphaned \.ds-/.test(t)));
  assert.ok(titles.some((t) => /over 50 GB/.test(t)));
  // a plain index without ILM (rt, rt_raw) is not an issue
  assert.ok(!titles.some((t) => /without a lifecycle/.test(t)));
  assert.ok(!m.issues.some((i) => (i.indices ?? []).includes('rt')));
  // sorted by severity
  const order = { critical: 0, warning: 1, info: 2 };
  assert.deepEqual(
    m.issues.map((i) => order[i.severity]),
    [...m.issues.map((i) => order[i.severity])].sort((a, b) => a - b),
  );
});

test('red health-report indicator and ILM error become critical issues', () => {
  const raw = fixtures();
  raw.healthReport.indicators.disk = { status: 'red', symptom: '2 indices are read-only', diagnosis: [{ cause: 'flood stage', action: 'free disk' }] };
  const name = Object.keys(raw.ilm.indices).find((k) => raw.ilm.indices[k].managed);
  Object.assign(raw.ilm.indices[name], { step: 'ERROR', failed_step: 'rollover', step_info: { reason: 'boom' } });
  const m = model(raw);
  assert.equal(m.issues[0].severity, 'critical');
  assert.ok(m.issues.some((i) => i.title === 'Health: disk' && i.hint.includes('free disk')));
  assert.ok(m.issues.some((i) => /ILM error on 1 index/.test(i.title)));
  assert.equal(m.ilm.errors[0].index, name);
});

test('disk watermark issue uses the effective threshold', () => {
  const raw = fixtures();
  const hot = Object.values(raw.nodesStats.nodes).find((n) => n.roles.includes('data_hot'));
  hot.fs.total.available_in_bytes = hot.fs.total.total_in_bytes * 0.08; // 92% used, 416 GB disk
  const m = model(raw);
  assert.ok(m.issues.some((i) => /Disk high watermark/.test(i.title) && i.severity === 'critical'));
});

test('missing node and thread pool rejections are reported', () => {
  const raw = fixtures();
  const [id] = Object.entries(raw.nodesStats.nodes).find(([, n]) => n.roles.includes('data_hot'));
  const m = model(raw, {
    missingNodes: [{ name: 'elasticsearch-cluster-es-hot-zone9-0', lastSeen: meta.capturedAt - 120_000 }],
    nodeEvents: { [id]: { writeRejected: 12, searchRejected: 0, breakersTripped: 0 } },
  });
  assert.ok(m.issues.some((i) => i.title === 'Node left: hot-zone9-0' && i.severity === 'critical'));
  assert.ok(m.issues.some((i) => /Thread pool rejections/.test(i.title) && /12 write/.test(i.detail)));
});

test('history turns counters into rates and survives counter resets', () => {
  const h = createHistory({ historyMinutes: 60, indexRateWindowSeconds: 300 });
  const ns = (t, total, time) => ({
    nodes: { a: { name: 'a', roles: ['data_hot'], timestamp: t, indices: { indexing: { index_total: total, index_time_in_millis: time }, search: { query_total: 0, query_time_in_millis: 0 } }, os: { cpu: { percent: 10 } }, jvm: { mem: { heap_used_percent: 40 } } } },
  });
  const ix = (docs) => [{ index: 'i1', 'docs.count': String(docs) }];
  h.record({ nodesStats: ns(0, 1000, 100), indices: ix(100) }, 0);
  h.record({ nodesStats: ns(10_000, 2000, 300), indices: ix(600) }, 10_000);
  const p = h.points().at(-1);
  assert.equal(p.indexRate, 100);
  assert.equal(p.indexLatency, 0.2);
  assert.equal(p.ingestRate, 50);
  assert.equal(h.indexRates().i1, 50);
  // node restart → counter drops → no bogus negative rate
  h.record({ nodesStats: ns(20_000, 10, 1), indices: ix(600) }, 20_000);
  assert.equal(h.nodeRates().a.indexRate, null);
  assert.deepEqual(h.missingNodes(new Set(['a']), 20_000), []);
  assert.deepEqual(h.missingNodes(new Set(), 20_000).map((m) => m.name), ['a']);
});

test('mock evolution is a pure function of time and produces positive rates', () => {
  setMockMeta(meta);
  const base = load('nodesStats');
  const t0 = meta.capturedAt;
  const a = evolveFixture('nodesStats', structuredClone(base), t0);
  const b = evolveFixture('nodesStats', structuredClone(base), t0 + 20_000);
  const again = evolveFixture('nodesStats', structuredClone(base), t0);
  assert.deepEqual(a, again);
  const hot = Object.keys(a.nodes).find((k) => a.nodes[k].roles.includes('data_hot'));
  assert.ok(b.nodes[hot].indices.indexing.index_total > a.nodes[hot].indices.indexing.index_total);
});

test('ilmStuck: rollover overdue only counts for non-empty indices; other steps after N hours', async () => {
  const { ilmStuck } = await import('../src/model.js');
  const day = 86_400_000;
  const sum = { rollover: { maxAgeMs: 30 * day } };
  const now = 1000 * day;
  const waiting = { step: 'check-rollover-ready', phase: 'hot', action: 'rollover', step_time_millis: now - 243 * day };
  assert.equal(ilmStuck(waiting, sum, now, 24, 0), null, 'empty index: min_docs keeps it from rolling over — normal');
  assert.match(ilmStuck(waiting, sum, now, 24, 5), /waiting for rollover for 243\.0d/);
  assert.equal(ilmStuck({ ...waiting, step_time_millis: now - 10 * day }, sum, now, 24, 5), null);
  const migrating = { step: 'check-migration', phase: 'warm', action: 'migrate', step_time_millis: now - 2 * day, failed_step_retry_count: 3 };
  assert.match(ilmStuck(migrating, sum, now, 24, 5), /warm\/migrate\/check-migration for 2\.0d, 3 retries/);
  assert.equal(ilmStuck({ ...migrating, step: 'complete' }, sum, now, 24, 5), null);
});

test('an index with no replica is flagged', () => {
  const raw = fixtures();
  const big = raw.indices.find((i) => i.index.startsWith('.ds-logs-app-tracedrequests'));
  big.rep = '0';
  const m = model(raw);
  assert.ok(m.issues.some((i) => /no replica/.test(i.title) && i.indices.includes(big.index)));
});

test('dedicated frozen node: disk is cache, only the frozen flood stage applies', () => {
  const raw = fixtures();
  const warm = Object.values(raw.nodesStats.nodes).find((n) => n.roles.includes('data_warm'));
  warm.roles = ['data_frozen', 'remote_cluster_client'];
  warm.fs.total = { total_in_bytes: 360 * 1024 ** 3, available_in_bytes: 36 * 1024 ** 3 }; // 90% pre-allocated
  for (const s of raw.shards) if (String(s.node).startsWith(warm.name)) Object.assign(s, { store: '0', dataset: String(50 * 1024 ** 3) });
  const m = model(raw);
  const n = m.nodes.find((x) => x.name === warm.name);
  assert.equal(n.disk.cache, true);
  assert.equal(n.disk.low, null);
  assert.equal(n.disk.high, null);
  assert.equal(n.disk.flood, 95);
  assert.ok(n.snapshotBytes > 0);
  assert.ok(!m.issues.some((i) => i.node === warm.name && i.source === 'disk'), 'no watermark issue at 90%');
  assert.ok(m.nodes.filter((x) => x.isData && !x.disk.cache).reduce((s, x) => s + x.disk.total, 0) === m.cluster.diskTotal);
  assert.equal(m.cluster.snapshotBytes, n.snapshotBytes);
});

test('partially mounted index: size from dataset.size, counted in its data stream, no "no replica" issue', () => {
  const raw = fixtures();
  const ds = raw.dataStreams.data_streams.find((d) => d.indices.length > 1);
  const name = ds.indices[0].index_name;
  const row = raw.indices.find((i) => i.index === name);
  Object.assign(row, { rep: '0', 'store.size': '0', 'pri.store.size': '0', 'dataset.size': String(200 * 1024 ** 3) });
  const m = model(raw);
  const i = m.indices.find((x) => x.name === name);
  assert.equal(i.partial, true);
  assert.equal(i.sizeBytes, 200 * 1024 ** 3);
  const d = m.dataStreams.find((x) => x.name === ds.name);
  assert.equal(d.snapshotBytes, 200 * 1024 ** 3);
  assert.equal(d.sizeBytes, (d.storeBytes ?? 0) + 200 * 1024 ** 3);
  assert.ok(!m.issues.some((x) => /no replica/.test(x.title) && x.indices?.includes(name)));
  // A regular index without dataset.size (older fixture) keeps its store size.
  const other = m.indices.find((x) => x.name !== name && x.storeBytes > 0);
  assert.equal(other.partial, false);
  assert.equal(other.sizeBytes, other.storeBytes);
});

test('history.indexSeries: per-sample rates summed over indices, zeros when idle, resets ignored', () => {
  const h = createHistory({ historyMinutes: 60, indexRateWindowSeconds: 300 });
  const st = (i, it, q, qt) => ({ total: { indexing: { index_total: i, index_time_in_millis: it }, search: { query_total: q, query_time_in_millis: qt } } });
  const T = 1_700_000_000_000;
  h.record({ indexStats: { indices: { a: st(0, 0, 0, 0), b: st(0, 0, 0, 0), idle: st(5, 5, 5, 5) } } }, T);
  h.record({ indexStats: { indices: { a: st(200, 100, 0, 0), b: st(0, 0, 20, 60), idle: st(5, 5, 5, 5) } } }, T + 20_000);
  h.record({ indexStats: { indices: { a: st(200, 100, 0, 0), b: st(0, 0, 20, 60), idle: st(5, 5, 5, 5) } } }, T + 40_000);
  h.record({ indexStats: { indices: { a: st(50, 10, 0, 0), b: st(0, 0, 20, 60), idle: st(5, 5, 5, 5) } } }, T + 60_000); // a reset
  const s = h.indexSeries(['a', 'b']);
  assert.equal(s.length, 3);
  assert.deepEqual(s[0], [T + 20_000, 10, 1, 0.5, 3]);
  assert.deepEqual(s[1], [T + 40_000, 0, 0, null, null]);
  assert.deepEqual(s[2], [T + 60_000, 0, 0, null, null]);
  assert.deepEqual(h.indexSeries(['idle']).map((p) => p[1] + p[2]), [0, 0, 0]);
  assert.deepEqual(h.indexSeries(['nope']).length, 3);
});
