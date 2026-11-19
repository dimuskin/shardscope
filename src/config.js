// All configuration comes from env vars so the same image runs locally
// (kubectl port-forward to the ES http service) and in k8s (in-cluster service).

function int(name, fallback, { min = -Infinity, max = Infinity } = {}) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number.parseInt(raw, 10);
  if (Number.isNaN(n)) throw new Error(`${name} must be an integer, got "${raw}"`);
  if (n < min || n > max) throw new Error(`${name} must be between ${min} and ${max}, got ${n}`);
  return n;
}

function bool(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  return /^(1|true|yes|on)$/i.test(raw);
}

export function loadConfig() {
  const cfg = buildConfig();
  // The loops build on each other: slow data is joined to fast samples, rates
  // need at least two samples inside their window.
  if (cfg.slowPollSeconds < cfg.pollSeconds) throw new Error(`SLOW_POLL_SECONDS (${cfg.slowPollSeconds}) must be >= POLL_SECONDS (${cfg.pollSeconds})`);
  if (cfg.metaPollSeconds < cfg.slowPollSeconds) throw new Error(`META_POLL_SECONDS (${cfg.metaPollSeconds}) must be >= SLOW_POLL_SECONDS (${cfg.slowPollSeconds})`);
  if (cfg.indexRateWindowSeconds < 2 * cfg.pollSeconds) throw new Error(`INDEX_RATE_WINDOW_SECONDS (${cfg.indexRateWindowSeconds}) must be at least 2 x POLL_SECONDS (${cfg.pollSeconds})`);
  if (cfg.historyMinutes * 60 < 2 * cfg.pollSeconds) throw new Error('HISTORY_MINUTES must hold at least two samples');
  return cfg;
}

function buildConfig() {
  return {
    port: int('PORT', 8080),
    // Locally: kubectl -n elastic-system port-forward svc/elasticsearch-cluster-es-http 19200:9200
    // In-cluster: https://elasticsearch-cluster-es-http.elastic-system.svc:9200
    esUrl: (process.env.ES_URL || 'https://localhost:19200').replace(/\/+$/, ''),
    // Either an API key (preferred — see README for the read-only role) or basic auth.
    apiKey: process.env.ES_API_KEY || '',
    username: process.env.ES_USERNAME || '',
    password: process.env.ES_PASSWORD || '',
    // ECK serves a self-signed CA. Mount the `<cluster>-es-http-certs-public`
    // secret's ca.crt and point ES_CA_FILE at it; ES_TLS_INSECURE is for
    // local port-forwards only.
    caFile: process.env.ES_CA_FILE || '',
    tlsInsecure: bool('ES_TLS_INSECURE', false),
    requestTimeoutMs: int('ES_TIMEOUT_MS', 10000),

    // Fast loop: health, node stats, cat indices — the counters rates are
    // derived from. Runs in the background whether or not anyone has the page
    // open, because rates and history need consecutive samples. It's the same
    // load Metricbeat's ES module puts on a cluster (it polls every 10s).
    pollSeconds: int('POLL_SECONDS', 20, { min: 5, max: 600 }),
    // Slow loop: health report, shards, ILM, data streams, SLM, license,
    // settings — things that change slowly or are heavier to compute.
    slowPollSeconds: int('SLOW_POLL_SECONDS', 60, { min: 10, max: 3600 }),
    // Meta loop: ingest pipeline definitions, index/component templates,
    // default_pipeline per index, per-processor stats of running pipelines.
    metaPollSeconds: int('META_POLL_SECONDS', 300, { min: 30, max: 86400 }),
    // In-memory history kept for the charts. Lost on restart (no storage).
    historyMinutes: int('HISTORY_MINUTES', 180, { min: 1, max: 1440 }),
    // Window over which per-index ingest rate is averaged.
    indexRateWindowSeconds: int('INDEX_RATE_WINDOW_SECONDS', 300),
    // Window the capacity forecast averages ingest over. Longer = smoother but
    // needs that much uptime first; it's capped by what history holds.
    forecastWindowMinutes: int('FORECAST_WINDOW_MINUTES', 60),

    // Thresholds for issues the dashboard derives itself (on top of _health_report).
    heapWarnPercent: int('HEAP_WARN_PERCENT', 85),
    // Old gen / heap, 5-min average. Elastic Cloud warns at 75%.
    memoryPressureWarnPercent: int('MEMORY_PRESSURE_WARN_PERCENT', 75),
    // An ILM index sitting in one step (other than waiting for rollover) this long is "not progressing".
    ilmStuckHours: int('ILM_STUCK_HOURS', 24),
    cpuWarnPercent: int('CPU_WARN_PERCENT', 90),
    // A data stream with writes in the last 24h but none for this long is "went quiet".
    dataStreamQuietMinutes: int('DATA_STREAM_QUIET_MINUTES', 60),
    // Shard sizing guidance: Elastic recommends 10–50 GB per shard.
    shardLargeGb: int('SHARD_LARGE_GB', 50),
    shardSmallMb: int('SHARD_SMALL_MB', 1024),
    licenseWarnDays: int('LICENSE_WARN_DAYS', 30),
    // An ignore_failure processor failing on more than this % of the docs it sees
    // is listed (info): the pipeline reports 0 failures, but the field is missing.
    ingestSilentFailPercent: int('INGEST_SILENT_FAIL_PERCENT', 1),

    // When set, read JSON fixtures from this directory instead of calling ES.
    mockDir: process.env.ES_MOCK_DIR || '',
    // Kibana base URL for deep links (optional, cosmetic).
    kibanaUrl: (process.env.KIBANA_URL || '').replace(/\/+$/, ''),
  };
}
