// In-memory time series built from consecutive fast-loop samples. ES only
// exposes cumulative counters (index_total, query_total, rejected, ...), so
// every rate on the page is a delta between two samples taken here. Nothing
// is persisted: a restart starts the charts empty.

const NODE_COUNTERS = {
  indexTotal: (n) => n.indices?.indexing?.index_total,
  indexTime: (n) => n.indices?.indexing?.index_time_in_millis,
  queryTotal: (n) => n.indices?.search?.query_total,
  queryTime: (n) => n.indices?.search?.query_time_in_millis,
  writeRejected: (n) => n.thread_pool?.write?.rejected,
  searchRejected: (n) => n.thread_pool?.search?.rejected,
  breakersTripped: (n) => Object.values(n.breakers ?? {}).reduce((s, b) => s + (b.tripped ?? 0), 0),
  gcOldCount: (n) => n.jvm?.gc?.collectors?.old?.collection_count,
  gcYoungTime: (n) => n.jvm?.gc?.collectors?.young?.collection_time_in_millis,
  ingestTotal: (n) => n.ingest?.total?.count,
  ingestTime: (n) => n.ingest?.total?.time_in_millis,
  ingestFailed: (n) => n.ingest?.total?.failed,
};

// Δ of a cumulative counter; null across a reset (node restart → counter drops).
function delta(cur, prev) {
  if (cur == null || prev == null) return null;
  return cur >= prev ? cur - prev : null;
}

// Keeps recent samples of several cumulative counters per key (an index, a
// pipeline, ...) and turns them into rates. Reset-safe: an interval where a
// counter went down (node restart, index re-created) contributes nothing.
export function createCounterStore(windowMs) {
  const series = new Map(); // key → [{ t, v: { counter: value } }]
  let firstT = null;
  return {
    record(t, entries) {
      firstT ??= t;
      for (const [key, v] of Object.entries(entries)) {
        const arr = series.get(key) ?? [];
        arr.push({ t, v });
        while (arr.length > 2 && t - arr[0].t > windowMs) arr.shift();
        series.set(key, arr);
      }
      for (const key of series.keys()) if (!(key in entries)) series.delete(key);
    },
    // Σ positive deltas of `counter` over samples newer than `sinceT`.
    growth(key, counter, sinceT) {
      const arr = series.get(key);
      if (!arr) return 0;
      let g = 0;
      for (let i = 1; i < arr.length; i++) {
        if (arr[i - 1].t < sinceT) continue;
        const d = (arr[i].v[counter] ?? 0) - (arr[i - 1].v[counter] ?? 0);
        if (d > 0) g += d;
      }
      return g;
    },
    // Per-key rates over the key's own samples since `sinceT`: { counter: Δ/s }.
    rates(sinceT, counters) {
      const out = {};
      for (const [key, arr] of series) {
        const s = arr.filter((p) => p.t >= sinceT);
        if (s.length < 2) continue;
        const dt = (s.at(-1).t - s[0].t) / 1000;
        if (dt <= 0) continue;
        const r = {};
        for (const c of counters) {
          let g = 0;
          for (let i = 1; i < s.length; i++) {
            const d = (s[i].v[c] ?? 0) - (s[i - 1].v[c] ?? 0);
            if (d > 0) g += d;
          }
          r[c] = g / dt;
          r[`${c}Delta`] = g;
        }
        out[key] = r;
      }
      return out;
    },
    // How much time the store actually covers (for fixed-denominator rates).
    span: (now, windowMs2) => Math.max(0, Math.min(windowMs2, now - (firstT ?? now))),
    keys: () => series.keys(),
  };
}

export function createHistory({ historyMinutes, indexRateWindowSeconds, forecastWindowMinutes = 60 }) {
  const maxAgeMs = historyMinutes * 60_000;
  const points = [];
  let prevNodes = new Map(); // id → { t, counters }
  let latestNodeRates = new Map();
  const indexDocs = new Map(); // index → [{ t, docs }]
  const nodeSeen = new Map(); // name → { lastSeen, id }
  const forecastMs = Math.min(forecastWindowMinutes * 60_000, maxAgeMs);
  const shortMs = indexRateWindowSeconds * 1000;
  // Primary docs per index over the forecast window (ingest → GB/day).
  const docsStore = createCounterStore(forecastMs);
  // Indexing/search counters per index (busiest indices).
  const indexOpsStore = createCounterStore(shortMs + 60_000);
  // Ingest pipeline counters, summed over nodes.
  const pipelineStore = createCounterStore(Math.max(15 * 60_000, shortMs) + 60_000);
  let lastT = 0;
  let prevPipe = null;
  // Per-index op deltas for the detail-panel charts, over the whole history
  // window. Only samples where an index did something are kept, so the cost
  // follows the number of busy indices, not all of them (frozen/warm idle).
  const indexSeriesMap = new Map(); // name -> [[t, dtSec, dIndex, dIndexTime, dQuery, dQueryTime]]
  const indexSampleTimes = []; // t of every sample that could produce a delta
  let prevIndexCounters = null; // Map name -> [index, indexTime, query, queryTime]
  let prevIndexT = 0;

  function record({ nodesStats, indices, indexStats }, t) {
    lastT = t;
    const point = { t, nodes: {} };

    if (nodesStats?.nodes) {
      const nextPrev = new Map();
      const rates = new Map();
      let sum = { indexOps: 0, indexTime: 0, queryOps: 0, queryTime: 0, writeRejected: 0, searchRejected: 0, breakers: 0, dt: 0, pipeDocs: 0, pipeTime: 0, pipeDt: 0 };
      let anyRate = false;
      const heap = [];
      const cpu = [];

      for (const [id, n] of Object.entries(nodesStats.nodes)) {
        const counters = Object.fromEntries(Object.entries(NODE_COUNTERS).map(([k, f]) => [k, f(n)]));
        const ts = n.timestamp ?? t;
        nextPrev.set(id, { t: ts, counters });
        nodeSeen.set(n.name, { lastSeen: t, id });
        const isData = (n.roles ?? []).some((r) => r.startsWith('data'));
        if (isData) {
          heap.push(n.jvm?.mem?.heap_used_percent);
          cpu.push(n.os?.cpu?.percent);
        }

        const prev = prevNodes.get(id);
        let r = null;
        if (prev && ts > prev.t) {
          const dt = (ts - prev.t) / 1000;
          const d = Object.fromEntries(Object.keys(NODE_COUNTERS).map((k) => [k, delta(counters[k], prev.counters[k])]));
          r = {
            dt,
            indexRate: d.indexTotal == null ? null : d.indexTotal / dt,
            searchRate: d.queryTotal == null ? null : d.queryTotal / dt,
            indexLatency: d.indexTotal ? d.indexTime / d.indexTotal : null,
            queryLatency: d.queryTotal ? d.queryTime / d.queryTotal : null,
            writeRejected: d.writeRejected ?? 0,
            searchRejected: d.searchRejected ?? 0,
            breakersTripped: d.breakersTripped ?? 0,
            gcOld: d.gcOldCount ?? 0,
            gcYoungMsPerSec: d.gcYoungTime == null ? null : d.gcYoungTime / dt,
            // Documents through ingest pipelines on this node (it's the node
            // that received the bulk request, if it has the ingest role).
            pipeRate: d.ingestTotal == null ? null : d.ingestTotal / dt,
            pipeLatency: d.ingestTotal ? (d.ingestTime ?? 0) / d.ingestTotal : null,
            pipeFailed: d.ingestFailed ?? 0,
          };
          rates.set(id, r);
          if (d.indexTotal != null && d.queryTotal != null) {
            anyRate = true;
            sum.indexOps += d.indexTotal;
            sum.indexTime += d.indexTime ?? 0;
            sum.queryOps += d.queryTotal;
            sum.queryTime += d.queryTime ?? 0;
            sum.dt = Math.max(sum.dt, dt);
          }
          if (r.pipeRate != null) {
            sum.pipeDocs += d.ingestTotal;
            sum.pipeTime += d.ingestTime ?? 0;
            sum.pipeDt = Math.max(sum.pipeDt, dt);
          }
          sum.writeRejected += r.writeRejected;
          sum.searchRejected += r.searchRejected;
          sum.breakers += r.breakersTripped;
        }
        point.nodes[id] = {
          cpu: n.os?.cpu?.percent ?? null,
          heap: n.jvm?.mem?.heap_used_percent ?? null,
          pressure: (() => {
            const o = n.jvm?.mem?.pools?.old;
            const max = o?.max_in_bytes || n.jvm?.mem?.heap_max_in_bytes;
            return o?.used_in_bytes != null && max ? (o.used_in_bytes / max) * 100 : null;
          })(),
          load: n.os?.cpu?.load_average?.['1m'] ?? null,
          indexRate: r?.indexRate ?? null,
          searchRate: r?.searchRate ?? null,
          writeRejected: r?.writeRejected ?? 0,
          searchRejected: r?.searchRejected ?? 0,
          breakersTripped: r?.breakersTripped ?? 0,
          pipeRate: r?.pipeRate ?? null,
        };
      }
      prevNodes = nextPrev;
      latestNodeRates = rates;

      if (anyRate && sum.dt > 0) {
        point.indexRate = sum.indexOps / sum.dt;
        point.searchRate = sum.queryOps / sum.dt;
        point.indexLatency = sum.indexOps ? sum.indexTime / sum.indexOps : null;
        point.queryLatency = sum.queryOps ? sum.queryTime / sum.queryOps : null;
      }
      if (sum.pipeDt > 0) {
        point.pipeRate = sum.pipeDocs / sum.pipeDt;
        point.pipeLatency = sum.pipeDocs ? sum.pipeTime / sum.pipeDocs : null;
      }
      point.writeRejected = sum.writeRejected;
      point.searchRejected = sum.searchRejected;
      point.breakersTripped = sum.breakers;
      point.heapAvg = avg(heap);
      point.cpuAvg = avg(cpu);
    }

    if (Array.isArray(indices)) {
      // Primary docs ingested per second, summed over indices that grew.
      // Deletes/force-merges/ILM deletes make docs drop — clamp at 0 so a
      // whole index being deleted doesn't show as a huge negative "ingest".
      let grown = 0;
      let dtIdx = 0;
      const present = new Set();
      for (const i of indices) {
        const docs = Number(i['docs.count']);
        if (!Number.isFinite(docs)) continue;
        present.add(i.index);
        const arr = indexDocs.get(i.index) ?? [];
        const last = arr.at(-1);
        if (last && t > last.t) {
          grown += Math.max(0, docs - last.docs);
          dtIdx = (t - last.t) / 1000;
        }
        arr.push({ t, docs });
        while (arr.length > 2 && t - arr[0].t > indexRateWindowSeconds * 1000) arr.shift();
        indexDocs.set(i.index, arr);
      }
      for (const name of indexDocs.keys()) if (!present.has(name)) indexDocs.delete(name);
      if (dtIdx > 0) point.ingestRate = grown / dtIdx;
    }

    if (Array.isArray(indices)) {
      docsStore.record(t, Object.fromEntries(indices.map((i) => [i.index, { docs: Number(i['docs.count']) || 0 }])));
    }
    if (indexStats?.indices) {
      recordIndexSeries(indexStats.indices, t);
      indexOpsStore.record(
        t,
        Object.fromEntries(
          Object.entries(indexStats.indices).map(([name, s]) => [
            name,
            {
              index: s.total?.indexing?.index_total ?? 0,
              indexTime: s.total?.indexing?.index_time_in_millis ?? 0,
              query: s.total?.search?.query_total ?? 0,
              queryTime: s.total?.search?.query_time_in_millis ?? 0,
            },
          ]),
        ),
      );
    }
    if (nodesStats?.nodes) {
      const agg = {};
      let any = false;
      for (const n of Object.values(nodesStats.nodes)) {
        for (const [name, p] of Object.entries(n.ingest?.pipelines ?? {})) {
          any = true;
          const a = (agg[name] ??= { count: 0, time: 0, failed: 0, current: 0 });
          a.count += p.count ?? 0;
          a.time += p.time_in_millis ?? 0;
          a.failed += p.failed ?? 0;
          a.current += p.current ?? 0;
        }
      }
      if (any) {
        // Per-pipeline docs/s for the Ingest chart (only pipelines that moved).
        if (prevPipe && t > prevPipe.t) {
          const dt = (t - prevPipe.t) / 1000;
          const pipes = {};
          for (const [name, a] of Object.entries(agg)) {
            const d = delta(a.count, prevPipe.agg[name]?.count);
            if (d) pipes[name] = d / dt;
          }
          point.pipes = pipes;
        }
        prevPipe = { t, agg };
        pipelineStore.record(t, agg);
      }
    }

    points.push(point);
    while (points.length && t - points[0].t > maxAgeMs) points.shift();
  }

  function recordIndexSeries(statsIndices, t) {
    const next = new Map();
    const dt = prevIndexCounters ? (t - prevIndexT) / 1000 : 0;
    for (const [name, s] of Object.entries(statsIndices)) {
      const c = [s.total?.indexing?.index_total ?? 0, s.total?.indexing?.index_time_in_millis ?? 0, s.total?.search?.query_total ?? 0, s.total?.search?.query_time_in_millis ?? 0];
      next.set(name, c);
      const p = prevIndexCounters?.get(name);
      if (!p || dt <= 0) continue;
      // A counter that went down (index re-created, shard moved) yields nothing.
      const d = c.map((v, i) => (v >= p[i] ? v - p[i] : 0));
      if (!d[0] && !d[2]) continue;
      const arr = indexSeriesMap.get(name) ?? [];
      arr.push([t, dt, ...d]);
      indexSeriesMap.set(name, arr);
    }
    if (prevIndexCounters && dt > 0) indexSampleTimes.push(t);
    prevIndexCounters = next;
    prevIndexT = t;
    const cutoff = t - maxAgeMs;
    while (indexSampleTimes.length && indexSampleTimes[0] < cutoff) indexSampleTimes.shift();
    for (const [name, arr] of indexSeriesMap) {
      while (arr.length && arr[0][0] < cutoff) arr.shift();
      if (!arr.length) indexSeriesMap.delete(name);
    }
  }

  // Summed over `names` (an index, or a data stream's backing indices):
  // [[t, index ops/s, search q/s, ms per index op | null, ms per query | null]],
  // one row per sample, 0 where none of them did anything.
  function indexSeries(names) {
    const byT = new Map();
    for (const n of names) {
      for (const [t, dt, di, dit, dq, dqt] of indexSeriesMap.get(n) ?? []) {
        const a = byT.get(t) ?? { dt, i: 0, it: 0, q: 0, qt: 0 };
        a.i += di;
        a.it += dit;
        a.q += dq;
        a.qt += dqt;
        byT.set(t, a);
      }
    }
    const round = (v, p = 1000) => Math.round(v * p) / p;
    return indexSampleTimes.map((t) => {
      const a = byT.get(t);
      return a ? [t, round(a.i / a.dt), round(a.q / a.dt), a.i ? round(a.it / a.i) : null, a.q ? round(a.qt / a.q) : null] : [t, 0, 0, null, null];
    });
  }

  // Docs/s per key over the forecast window with ONE denominator for all
  // indices: summing per-index rates with per-index spans would double-count
  // across a rollover (old write index averaged + new one at full speed).
  function forecastIndexRates() {
    const span = docsStore.span(lastT, forecastMs) / 1000;
    const out = {};
    if (span < 60) return { span, rates: out };
    for (const key of docsStore.keys()) out[key] = docsStore.growth(key, 'docs', lastT - forecastMs) / span;
    return { span, rates: out };
  }

  function indexOps() {
    return indexOpsStore.rates(lastT - shortMs, ['index', 'indexTime', 'query', 'queryTime']);
  }

  function pipelines() {
    const short = pipelineStore.rates(lastT - shortMs, ['count', 'time']);
    const q15 = pipelineStore.rates(lastT - 15 * 60_000, ['failed']);
    return { short, failed15m: q15 };
  }

  // Average primary docs/s per index over the rate window.
  function indexRates() {
    const out = {};
    for (const [name, arr] of indexDocs) {
      if (arr.length < 2) continue;
      const a = arr[0];
      const b = arr.at(-1);
      out[name] = Math.max(0, b.docs - a.docs) / ((b.t - a.t) / 1000);
    }
    return out;
  }

  // Per node: rejections/trips summed over the last `windowMs` of history.
  function recentNodeEvents(windowMs, now) {
    const out = {};
    for (const p of points) {
      if (now - p.t > windowMs) continue;
      for (const [id, n] of Object.entries(p.nodes)) {
        const o = (out[id] ??= { writeRejected: 0, searchRejected: 0, breakersTripped: 0 });
        o.writeRejected += n.writeRejected;
        o.searchRejected += n.searchRejected;
        o.breakersTripped += n.breakersTripped;
      }
    }
    return out;
  }

  return {
    record,
    indexRates,
    forecastIndexRates,
    indexOps,
    indexSeries,
    pipelines,
    nodeRates: () => Object.fromEntries(latestNodeRates),
    // Nodes seen during the history window that are absent from the latest sample.
    missingNodes(currentNames, now) {
      const out = [];
      for (const [name, s] of nodeSeen) {
        if (currentNames.has(name)) continue;
        if (now - s.lastSeen > maxAgeMs) nodeSeen.delete(name);
        else out.push({ name, lastSeen: s.lastSeen });
      }
      return out;
    },
    // Sum of a per-sample cluster counter delta over a window.
    sumSince(field, sinceMs) {
      return points.filter((p) => p.t >= sinceMs).reduce((s, p) => s + (p[field] ?? 0), 0);
    },
    points: (sinceMs = 0) => points.filter((p) => p.t >= sinceMs),
    recentNodeEvents,
    size: () => points.length,
  };
}

function avg(xs) {
  const v = xs.filter((x) => typeof x === 'number');
  return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null;
}
