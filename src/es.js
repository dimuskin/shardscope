import https from 'node:https';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { evolveFixture } from './mock.js';
import { adaptOpenSearch } from './opensearch.js';

// Every ES call the dashboard makes, by name. The name doubles as the fixture
// file name in mock mode (mock/<name>.json) and in scripts/capture.js.
// All are read-only GETs and are covered by the `monitor` cluster privilege
// plus `monitor`/`view_index_metadata` on indices, `read_slm` for SLM —
// see README "Read-only API key".
const NODE_STATS_FIELDS = [
  'name', 'host', 'ip', 'roles', 'timestamp', 'attributes',
  'os.cpu.percent', 'os.cpu.load_average', 'os.mem.used_percent', 'os.mem.total_in_bytes',
  'process.cpu.percent',
  'jvm.uptime_in_millis', 'jvm.mem.heap_used_percent', 'jvm.mem.heap_used_in_bytes', 'jvm.mem.heap_max_in_bytes',
  'jvm.gc.collectors.*.collection_count', 'jvm.gc.collectors.*.collection_time_in_millis',
  // Old-gen pool = "memory pressure" (what survives GC), steadier than heap %.
  'jvm.mem.pools.old.used_in_bytes', 'jvm.mem.pools.old.max_in_bytes',
  'fs.total',
  'indices.docs.count', 'indices.store.size_in_bytes',
  'indices.indexing.index_total', 'indices.indexing.index_time_in_millis',
  'indices.search.query_total', 'indices.search.query_time_in_millis', 'indices.search.query_current',
  'indices.segments.count', 'indices.merges.current',
  'thread_pool.write.active', 'thread_pool.write.queue', 'thread_pool.write.rejected',
  'thread_pool.search.active', 'thread_pool.search.queue', 'thread_pool.search.rejected',
  'breakers.*.tripped',
  // Per-pipeline counters only (not per-processor) — keeps the response small.
  'ingest.pipelines.*.count', 'ingest.pipelines.*.time_in_millis', 'ingest.pipelines.*.failed', 'ingest.pipelines.*.current',
  // Docs entering ingest on this node (top-level pipelines only, nested calls not double-counted).
  'ingest.total.count', 'ingest.total.time_in_millis', 'ingest.total.failed', 'ingest.total.current',
];

// filter_path splits on '.', so a pipeline name with dots/commas can't be
// named literally; '*' inside one segment matches them (and only them, modulo
// near-identical names).
const filterSeg = (name) => String(name).replace(/[.,*\s]/g, '*');
const PROC_FIELDS = ['count', 'failed', 'processors.*.type', 'processors.*.stats.count', 'processors.*.stats.failed', 'processors.*.stats.time_in_millis'];

// ES rejects a request line over 4096 bytes (http.max_initial_line_length).
// Keep each path well under it, measured URL-encoded as it goes on the wire.
const MAX_PATH_BYTES = 3500;
const PROC_PREFIX = '/_nodes/stats/ingest?filter_path=nodes.*.name';
const encodedLen = (s) => new URL(s, 'http://x').pathname.length + new URL(s, 'http://x').search.length;

// Per-processor stats paths for `names` (null → all pipelines), split so no
// path exceeds `maxBytes`. Always returns at least one path.
export function ingestProcessorPaths(names, maxBytes = MAX_PATH_BYTES) {
  if (!names) return [`${PROC_PREFIX},${PROC_FIELDS.map((f) => `nodes.*.ingest.pipelines.*.${f}`).join(',')}`];
  const paths = [];
  let cur = PROC_PREFIX;
  for (const n of names) {
    const part = PROC_FIELDS.map((f) => `nodes.*.ingest.pipelines.${filterSeg(n)}.${f}`).join(',');
    if (cur !== PROC_PREFIX && encodedLen(`${cur},${part}`) > maxBytes) {
      paths.push(cur);
      cur = PROC_PREFIX;
    }
    cur += `,${part}`; // a single over-long name still gets its own request
  }
  paths.push(cur);
  return paths;
}

// Deep-merge `_nodes/stats/ingest` responses: same node id → pipelines combined.
export function mergeNodeStats(bodies) {
  const nodes = {};
  for (const b of bodies) {
    for (const [id, n] of Object.entries(b?.nodes ?? {})) {
      const into = (nodes[id] ??= { name: n.name });
      if (n.ingest?.pipelines) Object.assign(((into.ingest ??= {}).pipelines ??= {}), n.ingest.pipelines);
    }
  }
  return { nodes };
}

export const ENDPOINTS = {
  // ---- fast loop ----
  health: '/_cluster/health',
  nodesStats:
    '/_nodes/stats/os,process,jvm,fs,indices,thread_pool,breaker,ingest?filter_path=cluster_name,' +
    NODE_STATS_FIELDS.map((f) => `nodes.*.${f}`).join(','),
  catNodes: '/_cat/nodes?format=json&h=id,name,version,master,node.role&full_id=true',
  indices:
    '/_cat/indices?format=json&bytes=b&expand_wildcards=all' +
    '&h=index,health,status,pri,rep,docs.count,store.size,pri.store.size,dataset.size,creation.date',
  // Per-index indexing/search counters → "busiest indices".
  indexStats:
    '/_stats/indexing,search?level=indices&expand_wildcards=all&filter_path=' +
    ['total.indexing.index_total', 'total.indexing.index_time_in_millis', 'total.search.query_total', 'total.search.query_time_in_millis']
      .map((f) => `indices.*.${f}`)
      .join(','),

  // ---- slow loop ----
  clusterStats:
    '/_cluster/stats?filter_path=cluster_name,cluster_uuid,status,indices.count,indices.shards.total,' +
    'indices.docs,indices.store.size_in_bytes,indices.mappings.total_field_count,indices.segments.count,' +
    'nodes.count,nodes.versions',
  healthReport: '/_health_report?verbose=true',
  shards:
    '/_cat/shards?format=json&bytes=b' +
    '&h=index,shard,prirep,state,node,store,dataset,docs,unassigned.reason,unassigned.for,unassigned.at,unassigned.details' +
    // Counters for per-copy rates (busiest shards).
    ',indexing.index_total,search.query_total',
  dataStreams: '/_data_stream?expand_wildcards=all',
  dataStreamStats: '/_data_stream/_stats?expand_wildcards=all',
  ilm:
    '/*/_ilm/explain?expand_wildcards=all&filter_path=indices.*.index,indices.*.managed,indices.*.policy,' +
    'indices.*.phase,indices.*.action,indices.*.step,indices.*.lifecycle_date_millis,indices.*.failed_step,' +
    'indices.*.step_info.type,indices.*.step_info.reason,indices.*.is_auto_retryable_error,' +
    'indices.*.step_time_millis,indices.*.phase_time_millis,indices.*.failed_step_retry_count',
  slm: '/_slm/policy',
  // OpenSearch only: last run of each Snapshot Management policy.
  smExplain: null,
  // Phases of every ILM policy → retention per data stream and the capacity forecast.
  ilmPolicies: '/_ilm/policy?filter_path=*.policy.phases,*.in_use_by.data_streams',
  settings:
    '/_cluster/settings?include_defaults=true&filter_path=' +
    ['persistent', 'transient', 'defaults'].map((s) => `${s}.cluster.routing.allocation.disk.watermark`).join(',') +
    ',defaults.cluster.max_shards_per_node,persistent.cluster.max_shards_per_node',
  license: '/_license',
  ilmStatus: '/_ilm/status',
  // ---- meta loop (META_POLL_SECONDS, default 5 min): ingest topology ----
  // Definitions and templates change rarely; none of these is polled fast.
  ingestPipelines: '/_ingest/pipeline',
  // Only the settings that route documents into a pipeline, per index.
  pipelineUsage: '/_all/_settings/index.default_pipeline,index.final_pipeline?expand_wildcards=all&flat_settings=true',
  indexTemplates:
    '/_index_template?filter_path=' +
    ['name', 'index_template.index_patterns', 'index_template.composed_of', 'index_template.priority', 'index_template.data_stream', 'index_template.template.settings.index.*_pipeline', 'index_template._meta.managed']
      .map((f) => `index_templates.${f}`)
      .join(','),
  componentTemplates:
    '/_component_template?filter_path=' +
    ['name', 'component_template.template.settings.index.*_pipeline', 'component_template._meta.managed'].map((f) => `component_templates.${f}`).join(','),
  // GeoIP databases per node, downloader counters and the lookup cache.
  geoipStats: '/_ingest/geoip/stats?filter_path=stats,nodes.*.databases.name,nodes.*.config_databases,nodes.*.cache_stats',
  // Per-processor counters — ONLY for the pipelines that are actually running
  // (all ~50 built-in ones would be ~250 KB per call). `names` = null → all
  // (scripts/capture.js only).
  // With many pipelines the filter_path outgrows ES's 4096-byte HTTP line
  // limit, so the client splits `names` with ingestProcessorPaths() and merges.
  ingestProcessors: (names) => ingestProcessorPaths(names)[0],

  // Only called while shards are unassigned (it 400s otherwise).
  allocationExplain: '/_cluster/allocation/explain?filter_path=index,shard,primary,current_state,unassigned_info,allocate_explanation,can_allocate',
  // Only called while some shard is initializing or relocating.
  recovery:
    '/_cat/recovery?active_only=true&format=json&bytes=b&time=ms' +
    '&h=index,shard,time,type,stage,source_node,target_node,files_percent,bytes_percent,bytes_total,translog_ops_percent',
};

// OpenSearch (a fork of Elasticsearch 7.10): same core APIs, different
// lifecycle and snapshot plugins. `null` = the API does not exist there, so the
// call is skipped instead of failing every cycle. Responses that need it are
// translated into the Elasticsearch shape by opensearch.js, so the model has
// one code path.
export const OPENSEARCH_ENDPOINTS = {
  healthReport: null,
  license: null,
  ilmStatus: null,
  slm: '/_plugins/_sm/policies',
  smExplain: '/_plugins/_sm/policies/*/_explain',
  dataStreams: '/_data_stream',
  dataStreamStats: '/_data_stream/_stats',
  ilm: '/_plugins/_ism/explain?size=10000',
  ilmPolicies: '/_plugins/_ism/policies?size=1000',
  // GeoIP downloader and its stats API came in Elasticsearch 7.13, after the fork.
  geoipStats: null,
};
export const OPENSEARCH_DETAIL = {
  indexIlm: (i) => `/_plugins/_ism/explain/${enc(i)}`,
  ilmPolicies: () => '/_plugins/_ism/policies?size=1000',
  // OpenSearch takes the shard only in the body (a GET with a body, still read-only).
  shardExplain: ({ index, shard, primary }) => ({ path: '/_cluster/allocation/explain', body: { index, shard: Number(shard), primary: Boolean(primary) } }),
};

// On-demand detail calls (click-only in the UI). `kind` doubles as the mock
// fixture name: mock/detail/<kind>.json (or .txt).
const SHARD_STAT_FIELDS = [
  'routing', 'docs', 'store.size_in_bytes', 'indexing', 'search', 'get.total', 'merges', 'refresh', 'flush.total',
  'segments.count', 'translog', 'query_cache', 'request_cache', 'seq_no',
];
const RECOVERY_FIELDS = [
  'id', 'type', 'stage', 'primary', 'start_time_in_millis', 'stop_time_in_millis', 'total_time_in_millis',
  'source.name', 'source.repository', 'source.snapshot', 'target.name', 'index.size', 'translog.recovered',
];
const NODE_DETAIL_FIELDS = [
  'name', 'roles', 'host', 'attributes', 'timestamp',
  'jvm.mem', 'jvm.gc', 'jvm.threads', 'jvm.uptime_in_millis',
  'thread_pool', 'breakers',
  'fs.total', 'fs.data', 'fs.io_stats.total',
  'indices.query_cache', 'indices.request_cache', 'indices.fielddata', 'indices.segments.count', 'indices.translog',
  'indices.refresh', 'indices.flush', 'indices.merges', 'indices.indexing', 'indices.search.open_contexts', 'indices.search.scroll_current', 'indices.docs', 'indices.store',
  'indexing_pressure.memory',
  'transport.server_open', 'transport.rx_size_in_bytes', 'transport.tx_size_in_bytes',
  'http.current_open', 'http.total_opened',
  'process.open_file_descriptors', 'process.max_file_descriptors', 'process.cpu',
  'os.cpu', 'os.mem', 'os.swap', 'os.cgroup.memory',
];
const enc = encodeURIComponent;
export const DETAIL = {
  nodeStats: (id) => `/_nodes/${enc(id)}/stats?filter_path=${NODE_DETAIL_FIELDS.map((f) => `nodes.*.${f}`).join(',')}`,
  nodeInfo: (id) =>
    `/_nodes/${enc(id)}?filter_path=` +
    ['jvm.version', 'jvm.vm_name', 'jvm.input_arguments', 'jvm.mem', 'jvm.gc_collectors', 'os.name', 'os.pretty_name', 'os.arch', 'os.available_processors', 'os.allocated_processors', 'process.mlockall', 'settings.node.attr', 'transport_address', 'build_flavor', 'version']
      .map((f) => `nodes.*.${f}`)
      .join(','),
  hotThreads: (id) => `/_nodes/${enc(id)}/hot_threads?threads=5&interval=500ms&ignore_idle_threads=true`,
  indexSettings: (i) => `/${enc(i)}/_settings?flat_settings=true`,
  indexMapping: (i) => `/${enc(i)}/_mapping`,
  indexStats: (i) => `/${enc(i)}/_stats?filter_path=indices.*.primaries,indices.*.total`,
  indexShards: (i) => `/_cat/shards/${enc(i)}?format=json&bytes=b&h=shard,prirep,state,node,store,docs,segments.count,segments.memory,unassigned.reason`,
  indexIlm: (i) => `/${enc(i)}/_ilm/explain`,
  // One shard copy: why it is (not) where it is, with every node's decision.
  // Every copy of one shard (level=shards, cut down to that shard number).
  shardStats: ({ index, shard }) =>
    `/${enc(index)}/_stats?level=shards&filter_path=${SHARD_STAT_FIELDS.map((f) => `indices.*.shards.${Number(shard)}.${f}`).join(',')}`,
  // Last recovery of every copy of the index; names only, no host/ip.
  shardRecovery: ({ index }) => `/${enc(index)}/_recovery?filter_path=${RECOVERY_FIELDS.map((f) => `*.shards.${f}`).join(',')}`,
  shardExplain: ({ index, shard, primary }) => `/_cluster/allocation/explain?index=${enc(index)}&shard=${Number(shard)}&primary=${primary ? 'true' : 'false'}`,
  pipeline: (name) => `/_ingest/pipeline/${enc(name)}`,
  pipelineStats: (name) => `/_nodes/stats/ingest?filter_path=nodes.*.name,nodes.*.ingest.pipelines.${filterSeg(name)}`,
  pipelineUsage: () => '/_all/_settings/index.default_pipeline,index.final_pipeline?expand_wildcards=all&flat_settings=true',
  ilmPolicies: () => '/_ilm/policy',
};

export function createEsClient(config) {
  if (config.mockDir) return createMockClient(config.mockDir);

  const url = new URL(config.esUrl);
  const transport = url.protocol === 'https:' ? https : http;
  const agent =
    url.protocol === 'https:'
      ? new https.Agent({
          keepAlive: true,
          maxSockets: 4,
          ca: config.caFile ? readFileSync(config.caFile) : undefined,
          rejectUnauthorized: !config.tlsInsecure,
        })
      : new http.Agent({ keepAlive: true, maxSockets: 4 });
  const headers = { Accept: 'application/json' };
  if (config.apiKey) headers.Authorization = `ApiKey ${config.apiKey}`;
  else if (config.username) {
    headers.Authorization = `Basic ${Buffer.from(`${config.username}:${config.password}`).toString('base64')}`;
  }

  function request(pathAndQuery, { text: asText = false, body = null } = {}) {
    if (typeof pathAndQuery === 'object') return request(pathAndQuery.path, { text: asText, body: pathAndQuery.body });
    const payload = body == null ? null : JSON.stringify(body);
    return new Promise((resolve, reject) => {
      const req = transport.request(
        new URL(pathAndQuery, config.esUrl),
        { method: 'GET', headers: payload ? { ...headers, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : headers, agent, timeout: config.requestTimeoutMs },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            if (asText && res.statusCode < 400) return resolve(text);
            let body;
            try {
              body = text ? JSON.parse(text) : {};
            } catch {
              return reject(new Error(`HTTP ${res.statusCode}: non-JSON response`));
            }
            if (res.statusCode >= 400) {
              const reason = body?.error?.reason || body?.error?.type || text.slice(0, 200);
              const err = new Error(`HTTP ${res.statusCode}: ${reason}`);
              err.status = res.statusCode;
              return reject(err);
            }
            resolve(body);
          });
        },
      );
      req.on('timeout', () => req.destroy(new Error(`timeout after ${config.requestTimeoutMs}ms`)));
      req.on('error', reject);
      req.end(payload ?? undefined);
    });
  }

  const product = { distribution: 'elasticsearch', version: null };
  const os = () => product.distribution === 'opensearch';
  const endpoint = (name) => (os() && name in OPENSEARCH_ENDPOINTS ? OPENSEARCH_ENDPOINTS[name] : ENDPOINTS[name]);
  const detailPath = (kind) => (os() && OPENSEARCH_DETAIL[kind]) || DETAIL[kind];
  const adapt = (name, body) => (os() ? adaptOpenSearch(name, body) : body);

  return {
    // GET / tells Elasticsearch from OpenSearch; called before the first cycle.
    detect: async () => {
      const r = await request('/');
      product.distribution = r?.version?.distribution === 'opensearch' ? 'opensearch' : 'elasticsearch';
      product.version = r?.version?.number ?? null;
      return { ...product };
    },
    product: () => ({ ...product }),
    supports: (name) => endpoint(name) != null,
    get: async (name, _at, arg) => {
      // Many running pipelines outgrow the 4096-byte request line: split and merge.
      if (name === 'ingestProcessors') {
        const paths = ingestProcessorPaths(arg ?? null);
        const bodies = [];
        for (const p of paths) bodies.push(await request(p)); // sequential: meta loop, no rush
        return adapt(name, paths.length === 1 ? bodies[0] : mergeNodeStats(bodies));
      }
      const ep = endpoint(name);
      return adapt(name, await request(typeof ep === 'function' ? ep(arg ?? null) : ep));
    },
    detail: async (kind, arg, opts) => adapt(`detail.${kind}`, await request(detailPath(kind)(arg), opts)),
    describe: () => `${url.origin}${config.apiKey ? ' (api key)' : config.username ? ` (user ${config.username})` : ''}`,
    mock: false,
  };
}

// Fixtures are read once; counters are then advanced as a pure function of
// time (see mock.js), so the mock behaves like a live cluster — rates, CPU
// and heap all move — and history can be backfilled by asking for the past.
function createMockClient(dir) {
  const cache = new Map();
  async function load(name) {
    if (!cache.has(name)) {
      cache.set(
        name,
        readFile(path.join(dir, `${name}.json`), 'utf8').then(JSON.parse, (err) => {
          if (err.code === 'ENOENT') {
            const e = new Error(`HTTP 404: no fixture ${name}.json`);
            e.status = 404;
            throw e;
          }
          throw err;
        }),
      );
    }
    return cache.get(name);
  }
  return {
    get: async (name, at = Date.now()) => evolveFixture(name, structuredClone(await load(name)), at),
    // Mock detail = one captured sample per kind, whatever id is asked for.
    detail: async (kind, _arg, opts = {}) => {
      try {
        const file = kind === 'shardExplain' && _arg?.started ? 'shardExplainStarted' : kind;
        const raw = await readFile(path.join(dir, 'detail', `${file}.${opts.text ? 'txt' : 'json'}`), 'utf8');
        if (opts.text) return raw;
        const body = JSON.parse(raw);
        // The explain sample answers for whichever shard was clicked.
        if (kind === 'shardExplain' && _arg) Object.assign(body, { index: _arg.index, shard: _arg.shard, primary: _arg.primary });
        return body;
      } catch (err) {
        if (err.code !== 'ENOENT') throw err;
        const e = new Error(`HTTP 404: no fixture detail/${kind}`);
        e.status = 404;
        throw e;
      }
    },
    detect: async () => ({ distribution: 'elasticsearch', version: null }),
    product: () => ({ distribution: 'elasticsearch', version: null }),
    supports: (name) => ENDPOINTS[name] != null,
    describe: () => `mock fixtures in ${dir}/`,
    mock: true,
  };
}
