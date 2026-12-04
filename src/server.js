import http from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { loadConfig } from './config.js';
import { createEsClient } from './es.js';
import { createHistory } from './history.js';
import { setMockMeta } from './mock.js';
import { buildModel } from './model.js';
import { buildDataStreamDetail, buildIlmDetail, buildIndexDetail, buildNodeDetail, buildPipelineDetail } from './detail.js';
import { buildShardCopies, buildShardDetail, shardCounters, shardRates } from './shards.js';

const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/charts.js': ['charts.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
};

const FAST = ['health', 'nodesStats', 'catNodes', 'indices', 'indexStats'];
const SLOW = ['clusterStats', 'healthReport', 'shards', 'dataStreams', 'dataStreamStats', 'ilm', 'ilmPolicies', 'ilmStatus', 'slm', 'smExplain', 'settings', 'license'];
// Ingest topology: definitions, templates, index → pipeline settings. Rarely changes.
const META = ['ingestPipelines', 'pipelineUsage', 'indexTemplates', 'componentTemplates', 'geoipStats'];

const config = loadConfig();
const { version: APP_VERSION } = JSON.parse(await readFile(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'package.json'), 'utf8'));
const es = createEsClient(config);
const history = createHistory(config);

// Latest good response per endpoint, plus the last error per endpoint. One
// failing call (e.g. a missing privilege → 403 on _slm) degrades just its
// section; everything else keeps rendering.
const raw = {};
const fetchedAt = {};
const errors = {};
let lastFastAt = 0;

async function fetchAll(all, at, args = {}) {
  // Skip calls the product doesn't have (OpenSearch: no _health_report, _license, …).
  const names = all.filter((n) => es.supports(n));
  for (const n of all) if (!es.supports(n)) delete raw[n];
  const results = await Promise.allSettled(names.map((n) => es.get(n, at, args[n])));
  results.forEach((r, i) => {
    const name = names[i];
    if (r.status === 'fulfilled') {
      raw[name] = r.value;
      fetchedAt[name] = at ?? Date.now();
      delete errors[name];
    } else {
      errors[name] = r.reason.message;
      console.error(`[es] ${name}: ${r.reason.message}`);
    }
  });
  return results;
}

async function fastCycle(at = Date.now()) {
  const results = await fetchAll(FAST, at);
  const ok = (i) => results[i].status === 'fulfilled';
  history.record({ nodesStats: ok(1) ? raw.nodesStats : null, indices: ok(3) ? raw.indices : null, indexStats: ok(4) ? raw.indexStats : null }, at);
  lastFastAt = at;
  modelCache = null;
  firstFastDone();
}
let firstFastDone;
const firstFast = new Promise((r) => (firstFastDone = r));

// Per-copy ops/s from two consecutive _cat/shards samples.
let shardSample = null; // { at, counters, rows }
let copyRates = new Map();
function updateShardRates(at) {
  if (!Array.isArray(raw.shards) || shardSample?.rows === raw.shards) return;
  const counters = shardCounters(raw.shards);
  copyRates = shardSample ? shardRates(shardSample.counters, counters, (at - shardSample.at) / 1000) : new Map();
  shardSample = { at, counters, rows: raw.shards };
}

async function slowCycle() {
  const at = Date.now();
  await fetchAll(SLOW);
  updateShardRates(at);
  // Explain only exists while something is unassigned (it 400s otherwise).
  if ((raw.health?.unassigned_shards ?? 0) > 0) await fetchAll(['allocationExplain']);
  else delete raw.allocationExplain;
  // Recovery progress only while some copy is being built or moved.
  if (Array.isArray(raw.shards) && raw.shards.some((s) => s.state === 'INITIALIZING' || s.state === 'RELOCATING')) await fetchAll(['recovery']);
  else delete raw.recovery;
  modelCache = null;
}

async function metaCycle() {
  await firstFast;
  // Per-processor stats only for pipelines that have run (count > 0) on some node.
  const active = new Set();
  for (const n of Object.values(raw.nodesStats?.nodes ?? {})) for (const [name, p] of Object.entries(n.ingest?.pipelines ?? {})) if (p.count > 0) active.add(name);
  // The client splits long lists into several requests (~7 pipelines each),
  // so the cap only guards against a pathological cluster.
  const MAX_PROC_PIPELINES = 200;
  const names = [...active].slice(0, MAX_PROC_PIPELINES);
  if (active.size > MAX_PROC_PIPELINES) console.warn(`[ingest] ${active.size} active pipelines, per-processor stats only for the first ${MAX_PROC_PIPELINES}`);
  await fetchAll(names.length ? [...META, 'ingestProcessors'] : META, undefined, { ingestProcessors: names });
  if (!names.length) delete raw.ingestProcessors;
  modelCache = null;
}

function loop(fn, seconds) {
  let running = false;
  const tick = async () => {
    if (running) return; // never stack calls if ES is slow
    running = true;
    try {
      await fn();
    } catch (err) {
      console.error(`[loop] ${err.message}`);
    } finally {
      running = false;
    }
  };
  tick();
  setInterval(tick, seconds * 1000).unref();
}

// Per-node averages over the last 5 min (heap/cpu are sawtooth-y; one sample
// at the top of a GC cycle shouldn't raise an issue).
function nodeAverages(now) {
  const pts = history.points(now - 5 * 60_000);
  const acc = {};
  for (const p of pts) {
    for (const [id, n] of Object.entries(p.nodes)) {
      const a = (acc[id] ??= { heap: [], cpu: [], pressure: [] });
      if (n.pressure != null) a.pressure.push(n.pressure);
      if (n.heap != null) a.heap.push(n.heap);
      if (n.cpu != null) a.cpu.push(n.cpu);
    }
  }
  const avg = (xs) => (xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : null);
  return Object.fromEntries(Object.entries(acc).map(([id, a]) => [id, { heap: avg(a.heap), cpu: avg(a.cpu), pressure: avg(a.pressure) }]));
}

let modelCache = null;
function getModel() {
  if (modelCache) return modelCache;
  const now = lastFastAt || Date.now();
  const current = new Set(Object.values(raw.nodesStats?.nodes ?? {}).map((n) => n.name));
  modelCache = buildModel(raw, {
    now,
    config,
    nodeRates: history.nodeRates(),
    nodeAverages: nodeAverages(now),
    nodeEvents: history.recentNodeEvents(15 * 60_000, now),
    indexRates: history.indexRates(),
    forecastRates: history.forecastIndexRates(),
    indexOps: history.indexOps(),
    pipelineRates: history.pipelines(),
    shardRates: copyRates,
    missingNodes: errors.nodesStats ? [] : history.missingNodes(current, now),
    sourceErrors: { ...errors },
  });
  return modelCache;
}

// ---------- on-demand detail (click-only in the UI) ----------
// Each (kind, key) is fetched at most once per DETAIL_TTL and shared by
// concurrent requests. Only ids/names present in the current model are
// accepted, so the dashboard can't be used to call arbitrary ES paths.
const DETAIL_TTL = 15;

// One in-flight fetch shared by concurrent requests, reused for ttl seconds;
// on failure the last good value keeps being served, flagged with the error.
function cached(fetcher, ttlSeconds) {
  let cache = { at: 0, value: null, error: null };
  let inflight = null;
  return async () => {
    if (Date.now() - cache.at < ttlSeconds * 1000) return cache;
    inflight ??= fetcher()
      .then((value) => (cache = { at: Date.now(), value, error: null }))
      .catch((err) => {
        console.error(`[detail] ${err.message}`);
        cache = { at: Date.now(), value: cache.value, error: err.message };
      })
      .finally(() => (inflight = null));
    await inflight;
    return cache;
  };
}
const detailCaches = new Map();
function cachedDetail(key, ttl, fn) {
  if (!detailCaches.has(key)) {
    if (detailCaches.size > 300) detailCaches.clear();
    detailCaches.set(key, cached(fn, ttl));
  }
  return detailCaches.get(key)();
}

// Fetch several detail parts; one failing part (e.g. a 403) doesn't sink the rest.
async function parts(spec) {
  const entries = Object.entries(spec);
  const res = await Promise.allSettled(entries.map(([, [kind, arg, opts]]) => es.detail(kind, arg, opts)));
  const out = {};
  const errs = {};
  res.forEach((r, i) => {
    if (r.status === 'fulfilled') out[entries[i][0]] = r.value;
    else errs[entries[i][0]] = r.reason.message;
  });
  return { out, errs };
}

const DETAILS = {
  node: {
    validate: (m, id) => m.nodes.find((n) => n.id === id),
    ttl: DETAIL_TTL,
    async fetch(id) {
      const { out, errs } = await parts({ stats: ['nodeStats', id], info: ['nodeInfo', id] });
      if (!out.stats) throw new Error(errs.stats);
      return { ...buildNodeDetail(out.stats, out.info), errors: errs };
    },
  },
  hotThreads: {
    validate: (m, id) => m.nodes.find((n) => n.id === id),
    ttl: 10,
    fetch: async (id) => ({ text: await es.detail('hotThreads', id, { text: true }) }),
  },
  index: {
    validate: (m, name) => m.indices.find((i) => i.name === name),
    ttl: DETAIL_TTL,
    async fetch(name) {
      const { out, errs } = await parts({
        settings: ['indexSettings', name],
        mapping: ['indexMapping', name],
        stats: ['indexStats', name],
        shards: ['indexShards', name],
        ilm: ['indexIlm', name],
      });
      if (!out.settings && !out.stats) throw new Error(errs.settings ?? errs.stats);
      return { ...buildIndexDetail(out, { name, policies: raw.ilmPolicies, now: Date.now() }), errors: errs };
    },
  },
  pipeline: {
    validate: (m, name) => m.ingest.pipelines.find((p) => p.name === name),
    ttl: DETAIL_TTL,
    async fetch(name) {
      const { out, errs } = await parts({ definition: ['pipeline', name], stats: ['pipelineStats', name], usage: ['pipelineUsage', null] });
      if (!out.stats) throw new Error(errs.stats);
      const summary = getModel().ingest.pipelines.find((p) => p.name === name);
      return { ...buildPipelineDetail(out, { name, summary }), errors: errs };
    },
  },
  dataStream: {
    validate: (m, name) => m.dataStreams.find((d) => d.name === name),
    ttl: DETAIL_TTL,
    async fetch(name) {
      const model = getModel();
      const ds = model.dataStreams.find((d) => d.name === name);
      const { out, errs } = ds.writeIndex ? await parts({ writeSettings: ['indexSettings', ds.writeIndex], writeMapping: ['indexMapping', ds.writeIndex] }) : { out: {}, errs: {} };
      const rawDs = (raw.dataStreams?.data_streams ?? []).find((d) => d.name === name);
      return { ...buildDataStreamDetail({ rawDs, ds, indices: model.indices, policies: raw.ilmPolicies, ...out }, { now: Date.now() }), errors: errs };
    },
  },
  shard: {
    // key = "index|shard|p" or "index|shard|r"
    validate: (m, key) => {
      const [index, shard, pr] = String(key).split('|');
      return m.indices.some((i) => i.name === index) && /^\d+$/.test(shard ?? '') && (pr === 'p' || pr === 'r');
    },
    ttl: 10,
    async fetch(key) {
      const [index, shard, pr] = key.split('|');
      const model = getModel();
      const row = model.shards.notStarted.find((s) => s.index === index && s.shard === Number(shard) && s.primary === (pr === 'p'));
      const arg = { index, shard: Number(shard), primary: pr === 'p', started: !row }; // `started` only picks the mock sample
      const { out, errs } = await parts({ explain: ['shardExplain', arg], stats: ['shardStats', arg], recovery: ['shardRecovery', arg] });
      if (!out.explain && !out.stats) throw new Error(errs.explain ?? errs.stats);
      const nodeNames = Object.fromEntries(model.nodes.map((n) => [n.id, n.name]));
      return {
        ...buildShardDetail(out.explain ?? { index, shard: Number(shard), primary: pr === 'p', current_state: row ? row.state : 'started' }, { recovery: row?.recovery }),
        copies: out.stats ? buildShardCopies(out, { index, shard: Number(shard), nodeNames, rates: copyRates }) : [],
        errors: errs,
      };
    },
  },
  ilm: {
    validate: () => true,
    ttl: 30,
    async fetch() {
      const { out, errs } = await parts({ policies: ['ilmPolicies', null] });
      if (!out.policies) throw new Error(errs.policies);
      return { ...buildIlmDetail({ policies: out.policies, status: raw.ilmStatus }, { indices: getModel().indices }), errors: errs };
    },
  },
};

// Which indices make up the load charts of a detail panel.
const SERIES_NAMES = {
  index: (name) => [name],
  dataStream: (name) => getModel().dataStreams.find((d) => d.name === name)?.backingIndices ?? [],
};

async function sendDetail(res, kind, key) {
  const d = DETAILS[kind];
  if (!raw.nodesStats) return send(res, 503, { error: 'no data from Elasticsearch yet' });
  if (!d.validate(getModel(), key)) return send(res, 404, { error: `unknown ${kind} "${key}"` });
  const { value, error, at } = await cachedDetail(`${kind}|${key}`, d.ttl, () => d.fetch(key));
  if (!value) return send(res, 502, { error });
  // Write/read charts come from in-memory history, fresh on every open / refresh.
  const seriesOf = SERIES_NAMES[kind];
  const series = seriesOf ? { points: history.indexSeries(seriesOf(key)), pollSeconds: config.pollSeconds, maxMinutes: config.historyMinutes } : undefined;
  return send(res, 200, { ...value, series, fetchedAt: at / 1000, staleError: error });
}

function send(res, status, body, type = 'application/json; charset=utf-8') {
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  try {
    if (url.pathname === '/api/state') {
      if (!raw.health && !raw.nodesStats) return send(res, 502, { error: errors.health ?? errors.nodesStats ?? 'no data from Elasticsearch yet' });
      return send(res, 200, {
        ...getModel(),
        fetchedAt: lastFastAt / 1000,
        slowFetchedAt: (fetchedAt.healthReport ?? fetchedAt.shards ?? 0) / 1000,
        serverTime: Date.now() / 1000,
        source: es.describe(),
        product: es.product(),
        appVersion: APP_VERSION,
        mock: es.mock,
        pollSeconds: config.pollSeconds,
        slowPollSeconds: config.slowPollSeconds,
        metaPollSeconds: config.metaPollSeconds,
        kibanaUrl: config.kibanaUrl || null,
      });
    }
    if (url.pathname === '/api/history') {
      const minutes = Math.min(Number(url.searchParams.get('minutes')) || 60, config.historyMinutes);
      const since = (lastFastAt || Date.now()) - minutes * 60_000;
      return send(res, 200, { points: history.points(since), minutes, maxMinutes: config.historyMinutes, pollSeconds: config.pollSeconds });
    }
    const q = url.searchParams;
    if (url.pathname === '/api/node') return await sendDetail(res, 'node', q.get('id'));
    if (url.pathname === '/api/node/hot-threads') return await sendDetail(res, 'hotThreads', q.get('id'));
    if (url.pathname === '/api/index') return await sendDetail(res, 'index', q.get('name'));
    if (url.pathname === '/api/pipeline') return await sendDetail(res, 'pipeline', q.get('name'));
    if (url.pathname === '/api/shard') return await sendDetail(res, 'shard', `${q.get('index')}|${q.get('shard')}|${q.get('primary') === 'true' ? 'p' : 'r'}`);
    if (url.pathname === '/api/ilm') return await sendDetail(res, 'ilm', '');
    if (url.pathname === '/api/datastream') return await sendDetail(res, 'dataStream', q.get('name'));
    if (url.pathname === '/healthz') return send(res, 200, 'ok', 'text/plain');
    if (url.pathname === '/readyz') return raw.health ? send(res, 200, 'ok', 'text/plain') : send(res, 503, 'elasticsearch unreachable', 'text/plain');
    const asset = STATIC[url.pathname];
    if (asset && req.method === 'GET') return send(res, 200, await readFile(path.join(PUBLIC_DIR, asset[0])), asset[1]);
    send(res, 404, { error: 'not found' });
  } catch (err) {
    console.error(err);
    send(res, 500, { error: err.message });
  }
});

if (es.mock) {
  // Counters in mock mode are a function of time, so the charts can start
  // full: replay the last 90 minutes at the real poll interval.
  setMockMeta(JSON.parse(await readFile(path.join(config.mockDir, '_meta.json'), 'utf8')));
  const now = Date.now();
  for (let t = now - 90 * 60_000; t < now; t += config.pollSeconds * 1000) await fastCycle(t);
}

server.listen(config.port, () => {
  console.log(`shardscope on http://localhost:${config.port} — source: ${es.describe()}`);
});

// Elasticsearch or OpenSearch decides which endpoints the loops call.
for (;;) {
  try {
    const p = await es.detect();
    console.log(`[es] ${p.distribution}${p.version ? ` ${p.version}` : ''}`);
    break;
  } catch (err) {
    // An HTTP error (e.g. 403) won't go away by waiting: assume Elasticsearch.
    if (err.status) {
      console.error(`[es] GET /: ${err.message}; assuming Elasticsearch`);
      break;
    }
    console.error(`[es] GET /: ${err.message}; retrying in 5s`);
    await new Promise((r) => setTimeout(r, 5000));
  }
}

loop(fastCycle, config.pollSeconds);
loop(slowCycle, config.slowPollSeconds);
loop(metaCycle, config.metaPollSeconds);

for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => server.close(() => process.exit(0)));
// A bug in one request must not take the whole dashboard (and its in-memory
// history) down with it.
process.on('unhandledRejection', (err) => console.error('[unhandled]', err));
