// Mock mode only. Turns static fixtures into a "live" cluster: every counter
// is a closed-form function of time, so any timestamp (now, or an hour ago
// for the history backfill) gives consistent values and the derived rates
// look like real traffic — a daily-ish wave plus a faster ripple.
//
// Works on hand-made fixtures (scripts/gen-mock.js) and on real ones taken
// with scripts/capture.js alike: timestamps are shifted by (now − capturedAt)
// from mock/_meta.json, and per-node rates are derived from the node id.

let meta = null;
export function setMockMeta(m) {
  meta = m;
}

const P1 = 3 * 3600; // slow wave
const P2 = 11 * 60; // fast ripple

function hash(str) {
  let h = 2166136261;
  for (const c of str) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
  return (h >>> 0) / 2 ** 32;
}

// ∫ r·(1 + a·sin(2πt/P1) + b·sin(2πt/P2)) dt, from t0
function integral(r, t, phase = 0) {
  const f = (x) =>
    x - ((0.35 * P1) / (2 * Math.PI)) * Math.cos((2 * Math.PI * (x + phase)) / P1) - ((0.15 * P2) / (2 * Math.PI)) * Math.cos((2 * Math.PI * (x + phase)) / P2);
  return r * (f(t) - f(0));
}
function wave(t, phase = 0) {
  return 0.35 * Math.sin((2 * Math.PI * (t + phase)) / P1) + 0.15 * Math.sin((2 * Math.PI * (t + phase)) / P2);
}
// Deterministic noise in [-1, 1] for a given key and 20s bucket.
function noise(key, t) {
  return hash(`${key}:${Math.floor(t / 20)}`) * 2 - 1;
}

function tier(roles = []) {
  if (roles.includes('data_hot') || roles.includes('data')) return 'hot';
  if (roles.includes('data_warm')) return 'warm';
  if (roles.some((r) => r.startsWith('data'))) return 'data';
  return 'master';
}

export function evolveFixture(name, data, at) {
  if (!meta) return data;
  const shift = at - meta.capturedAt;
  const t = (at - (meta.capturedAt - 7 * 86400_000)) / 1000; // seconds since a fixed origin

  if (name === 'nodesStats') {
    for (const [id, n] of Object.entries(data.nodes ?? {})) {
      const h = hash(id);
      const ph = h * P1;
      const kind = tier(n.roles);
      const ir = { hot: 900 + 900 * h, warm: 2 + 6 * h, data: 200, master: 0 }[kind];
      const sr = { hot: 2 + 4 * h, warm: 0.5 + 1.5 * h, data: 1, master: 0 }[kind];
      const idx = n.indices;
      if (idx) {
        const docs = integral(ir, t, ph);
        const queries = integral(sr, t, ph + 1800);
        idx.indexing.index_total += Math.round(docs);
        idx.indexing.index_time_in_millis += Math.round(docs * (0.18 + 0.05 * h));
        idx.search.query_total += Math.round(queries);
        idx.search.query_time_in_millis += Math.round(queries * (kind === 'warm' ? 38 : 9) * (1 + 0.4 * h));
        idx.search.query_current = Math.max(0, Math.round(sr / 20 + noise(`${id}q`, t) * 2));
        idx.docs.count += Math.round(docs * 0.6);
        idx.store.size_in_bytes += Math.round(docs * 0.6 * 420);
        idx.merges.current = Math.max(0, Math.round(1 + noise(`${id}m`, t) * 2));
      }
      const busy = kind === 'master' ? 0.05 : kind === 'warm' ? 0.08 : ir / 2400;
      n.os.cpu.percent = clamp(Math.round(6 + 55 * busy * (1 + wave(t, ph)) + 6 * noise(`${id}c`, t)), 1, 99);
      n.os.cpu.load_average = { '1m': +(n.os.cpu.percent / 25 + 0.3).toFixed(2), '5m': +(n.os.cpu.percent / 27).toFixed(2), '15m': +(n.os.cpu.percent / 30).toFixed(2) };
      n.process.cpu.percent = Math.max(1, n.os.cpu.percent - 3);
      // Heap: sawtooth between young GCs, slowly drifting with load.
      const saw = (t / (kind === 'hot' ? 90 : 240) + h) % 1;
      n.jvm.mem.heap_used_percent = Math.round(32 + 30 * saw + 10 * busy);
      n.jvm.mem.heap_used_in_bytes = Math.round((n.jvm.mem.heap_max_in_bytes * n.jvm.mem.heap_used_percent) / 100);
      n.jvm.uptime_in_millis += shift;
      for (const [gc, c] of Object.entries(n.jvm.gc.collectors)) {
        const per = gc === 'young' ? (kind === 'hot' ? 90 : 240) : 7200;
        c.collection_count += Math.floor(t / per);
        c.collection_time_in_millis += Math.floor(t / per) * (gc === 'young' ? 14 : 180);
      }
      n.thread_pool.write.active = kind === 'hot' ? clamp(Math.round(2 + 3 * (1 + noise(`${id}w`, t))), 0, 8) : 0;
      n.thread_pool.write.queue = kind === 'hot' ? Math.max(0, Math.round(noise(`${id}wq`, t) * 6)) : 0;
      // One hot node occasionally rejects writes during peaks.
      if (kind === 'hot' && h > 0.6) n.thread_pool.write.rejected += Math.floor(Math.max(0, integral(1, t, ph) - t * 0.9) / 40);
      n.thread_pool.search.active = Math.max(0, Math.round(sr / 15 + noise(`${id}s`, t)));
      n.thread_pool.search.queue = 0;
      // Ingest pipelines run on ingest (hot) nodes: split this node's docs
      // across the pipelines that have ever been used.
      const used = Object.entries(n.ingest?.pipelines ?? {}).filter(([, pl]) => pl.count > 0);
      if (used.length && idx) {
        const docs = integral(ir, t, ph);
        // Shares follow the captured counts, so nested pipelines stay smaller than their callers.
        const base = used.reduce((m, [, pl]) => Math.max(m, pl.count), 1);
        used.forEach(([name, pl]) => {
          const share = pl.count / base;
          const c = Math.round(docs * share);
          pl.count += c;
          pl.time_in_millis += Math.round(c * (name.includes('geoip') ? 0.02 : 0.004));
          pl.current = Math.max(0, Math.round(noise(`${id}${name}`, t) * 3));
        });
      }
      // ingest.total counts documents entering ingest once (a nested pipeline
      // call isn't counted again) — in the fixture that's the busiest pipeline.
      if (n.ingest?.pipelines) {
        const pls = Object.values(n.ingest.pipelines);
        const top = pls.reduce((a, b) => (b.count > (a?.count ?? -1) ? b : a), null);
        n.ingest.total = {
          count: top?.count ?? 0,
          time_in_millis: top?.time_in_millis ?? 0,
          failed: pls.reduce((s, p) => s + (p.failed ?? 0), 0),
          current: top?.current ?? 0,
        };
      }
      n.timestamp = at;
    }
  }

  if (name === 'indexStats') {
    // Write indices take index ops; a few big streams take searches.
    const newest = new Map();
    for (const idx of Object.keys(data.indices ?? {})) {
      const fam = idx.replace(/-\d{4}\.\d{2}\.\d{2}-\d+$|-\d{6}$/, '');
      if (fam !== idx && (!newest.has(fam) || newest.get(fam) < idx)) newest.set(fam, idx);
    }
    for (const [idx, st] of Object.entries(data.indices ?? {})) {
      const h = hash(idx);
      const isWrite = [...newest.values()].includes(idx) && h >= 0.15;
      const forcedRate = (meta.mockGrowth ?? {})[idx];
      const ops = typeof forcedRate === 'number' ? integral(2 * forcedRate, t, 0) : isWrite ? integral(2 * (h < 0.5 ? 2 + 20 * h : 80 + 900 * h), t, h * P1) : 0;
      const q = h > 0.55 ? integral(0.05 + 2 * (h - 0.55), t, h * P1 + 900) : 0;
      if (st.total?.indexing) {
        st.total.indexing.index_total += Math.round(ops);
        st.total.indexing.index_time_in_millis += Math.round(ops * (0.08 + 0.1 * h));
      }
      if (st.total?.search) {
        st.total.search.query_total += Math.round(q);
        st.total.search.query_time_in_millis += Math.round(q * (3 + 40 * h));
      }
    }
  }

  if (name === 'indices') {
    // The newest generation of each data stream / rollover alias is the write index.
    const newest = new Map();
    for (const i of data) {
      const fam = i.index.replace(/-\d{4}\.\d{2}\.\d{2}-\d+$|-\d{6}$/, '');
      if (fam !== i.index && (!newest.has(fam) || newest.get(fam).index < i.index)) newest.set(fam, i);
    }
    const forced = meta.mockGrowth ?? {};
    for (const i of data) {
      if (typeof forced[i.index] !== 'number') continue;
      const tc = 7 * 86400;
      const docs = Math.max(-Number(i['docs.count']), Math.round(integral(forced[i.index], t, 0) - integral(forced[i.index], tc, 0)));
      const per = Number(i['docs.count']) ? Number(i['pri.store.size']) / Number(i['docs.count']) : 900;
      i['docs.count'] = String(Number(i['docs.count']) + docs);
      i['pri.store.size'] = String(Math.round(Number(i['pri.store.size']) + docs * per));
      i['store.size'] = String(Math.round(Number(i['store.size']) + docs * per * (1 + Number(i.rep))));
    }
    for (const i of newest.values()) {
      const h = hash(i.index);
      if (h < 0.15 || typeof forced[i.index] === 'number') continue; // some streams are idle
      // Docs added since the fixture was captured (negative when backfilling the past).
      const r = h < 0.5 ? 2 + 20 * h : 80 + 900 * h;
      const tc = 7 * 86400;
      const docs = Math.max(-Number(i['docs.count']), Math.round(integral(r, t, h * P1) - integral(r, tc, h * P1)));
      i['docs.count'] = String(Number(i['docs.count']) + docs);
      i['pri.store.size'] = String(Number(i['pri.store.size']) + docs * 420);
      i['store.size'] = String(Number(i['store.size']) + docs * 420 * (1 + Number(i.rep)));
    }
    for (const i of data) if (i['creation.date']) i['creation.date'] = String(Number(i['creation.date']) + shift);
  }

  if (name === 'dataStreamStats') {
    for (const ds of data.data_streams ?? []) if (ds.maximum_timestamp) ds.maximum_timestamp += shift;
  }
  if (name === 'ilm') {
    for (const i of Object.values(data.indices ?? {})) if (i.lifecycle_date_millis) i.lifecycle_date_millis += shift;
  }
  // Per-copy counters for _cat/shards, consistent with the indexStats rates:
  // a write index's ops split evenly over its started copies.
  if (name === 'shards' && Array.isArray(data)) {
    const newest = new Map();
    const copies = new Map();
    for (const s of data) {
      const fam = s.index.replace(/-\d{4}\.\d{2}\.\d{2}-\d+$|-\d{6}$/, '');
      if (fam !== s.index && (!newest.has(fam) || newest.get(fam) < s.index)) newest.set(fam, s.index);
      copies.set(s.index, (copies.get(s.index) ?? 0) + 1);
    }
    const writes = new Set(newest.values());
    for (const s of data) {
      const h = hash(s.index);
      const n = copies.get(s.index);
      // Uneven shards: routing and node speed make copies of one index differ a little.
      const tilt = 0.8 + 0.4 * hash(`${s.index}${s.shard}${s.prirep}`);
      const ir = writes.has(s.index) && h >= 0.15 ? ((h < 0.5 ? 2 + 20 * h : 80 + 900 * h) * 2 * tilt) / n : 0;
      const qr = h > 0.55 ? ((0.05 + 2 * (h - 0.55)) * tilt) / Math.max(1, n / 2) : 0;
      s['indexing.index_total'] = String(Math.round(integral(ir, t, h * P1)));
      s['search.query_total'] = String(Math.round(integral(qr, t, h * P1 + 900)));
    }
  }

  // ES_MOCK_SHARD_TROUBLE=1: a yellow cluster with two unassigned replicas,
  // one replica being rebuilt and one primary moving between warm nodes.
  if (process.env.ES_MOCK_SHARD_TROUBLE && name === 'health') {
    Object.assign(data, { status: 'yellow', unassigned_shards: 2, initializing_shards: 1, relocating_shards: 1, active_shards: data.active_shards - 3 });
    data.active_shards_percent_as_number = +((100 * data.active_shards) / (data.active_shards + 3)).toFixed(1);
  }
  if (process.env.ES_MOCK_SHARD_TROUBLE && name === 'shards') {
    const used = new Set();
    const take = (fn) => {
      const s = data.find((x) => x.state === 'STARTED' && x.index.startsWith('.ds-logs-app') && !used.has(x.index) && fn(x));
      if (s) used.add(s.index);
      return s;
    };
    const iso = (ago) => new Date(at - ago).toISOString();
    const a = take((x) => x.prirep === 'r' && x.node.includes('warm'));
    if (a) Object.assign(a, { state: 'UNASSIGNED', node: null, store: null, 'unassigned.reason': 'NODE_LEFT', 'unassigned.at': iso(14 * 60_000), 'unassigned.details': 'node_left [Xq3lJ8m2Qe6wQd0f1Yp9Zw]' });
    const b = take((x) => x.prirep === 'r' && x.node.includes('warm'));
    if (b)
      Object.assign(b, {
        state: 'UNASSIGNED',
        node: null,
        store: null,
        'unassigned.reason': 'ALLOCATION_FAILED',
        'unassigned.at': iso(3 * 3600_000),
        'unassigned.details': 'failed shard on node [warm-zone2-0]: failed recovery, failure RecoveryFailedException[...]; nested: ShardLockObtainFailedException[...] [5 failed attempts]',
      });
    const c = take((x) => x.prirep === 'r' && x.node.includes('hot') && Number(x.store) > 1e8);
    if (c) Object.assign(c, { state: 'INITIALIZING', node: 'elasticsearch-cluster-es-hot-zone3-1' });
    const d = take((x) => x.prirep === 'p' && x.node.includes('warm-zone2-1'));
    if (d) Object.assign(d, { state: 'RELOCATING', node: `${d.node} -> 10.0.0.1 kP2xYvQ9R1yWm4dTn7sB0A elasticsearch-cluster-es-warm-zone1-0` });
    meta.troubleShards = { c, d };
  }
  if (name === 'recovery') {
    const tr = process.env.ES_MOCK_SHARD_TROUBLE ? meta.troubleShards : null;
    const prog = (period, off) => (((t + off) % period) / period) * 100;
    const row = (s, target, source, type, period) =>
      s && {
        index: s.index,
        shard: s.shard,
        time: String(Math.round(((t % period) / period) * period * 1000)),
        type,
        stage: prog(period, 0) < 92 ? 'index' : 'translog',
        source_node: source,
        target_node: target,
        files_percent: `${Math.min(100, prog(period, 0) * 1.05).toFixed(1)}%`,
        bytes_percent: `${prog(period, 0).toFixed(1)}%`,
        bytes_total: s.store,
        translog_ops_percent: prog(period, 0) < 92 ? '0.0%' : '64.0%',
      };
    return tr ? [row(tr.c, 'elasticsearch-cluster-es-hot-zone3-1', 'elasticsearch-cluster-es-hot-zone3-0', 'peer', 900), row(tr.d, 'elasticsearch-cluster-es-warm-zone1-0', 'elasticsearch-cluster-es-warm-zone2-1', 'peer', 300)].filter(Boolean) : [];
  }
  if (name === 'slm') {
    for (const p of Object.values(data)) {
      for (const k of ['last_success', 'last_failure']) if (p[k]?.time) p[k].time += shift;
      if (p.next_execution_millis) p.next_execution_millis += shift;
    }
  }
  return data;
}

function clamp(v, lo, hi) {
  return Math.min(hi, Math.max(lo, v));
}
