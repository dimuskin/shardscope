// Seeds the dev OpenSearch cluster (docker-compose.yml here) and keeps writing to it.
//   node dev/opensearch/seed.js [--once]
const URL_ = process.env.OS_URL || 'http://localhost:9201';
const call = async (method, path, body, nd) => {
  const r = await fetch(URL_ + path, { method, headers: { 'content-type': nd ? 'application/x-ndjson' : 'application/json' }, body: body == null ? undefined : nd ? body : JSON.stringify(body) });
  const t = await r.text();
  if (!r.ok && r.status !== 404) console.warn(method, path, r.status, t.slice(0, 200));
  return t ? JSON.parse(t) : null;
};

const POLICY = {
  policy: {
    description: 'hot → warm after 10m → delete after 2h',
    default_state: 'hot',
    states: [
      { name: 'hot', actions: [{ rollover: { min_size: '50mb', min_index_age: '10m' } }], transitions: [{ state_name: 'warm', conditions: { min_rollover_age: '10m' } }] },
      { name: 'warm', actions: [{ allocation: { require: { temp: 'warm' }, wait_for: false } }, { replica_count: { number_of_replicas: 0 } }], transitions: [{ state_name: 'delete', conditions: { min_index_age: '2h' } }] },
      { name: 'delete', actions: [{ delete: {} }], transitions: [] },
    ],
    ism_template: [{ index_patterns: ['logs-shop-*'], priority: 100 }],
  },
};

const STREAMS = ['logs-shop-access', 'logs-shop-orders', 'logs-shop-errors'];

async function setup() {
  await call('PUT', '/_cluster/settings', { persistent: { 'plugins.index_state_management.job_interval': 1 } });
  await call('DELETE', '/_plugins/_ism/policies/shop-logs');
  await call('PUT', '/_plugins/_ism/policies/shop-logs', POLICY);
  await call('PUT', '/_ingest/pipeline/shop-enrich', {
    description: 'enrich shop logs',
    processors: [
      { set: { field: 'ingested_at', value: '{{_ingest.timestamp}}' } },
      { lowercase: { field: 'method', ignore_missing: true } },
      { convert: { field: 'bytes', type: 'integer', ignore_failure: true } }, // fails on "n/a"
      { pipeline: { name: 'shop-geo', if: "ctx.client_ip != null" } },
    ],
  });
  await call('PUT', '/_ingest/pipeline/shop-geo', { processors: [{ set: { field: 'geo.region', value: 'eu' } }] });
  await call('PUT', '/_component_template/shop-settings', { template: { settings: { number_of_shards: 2, number_of_replicas: 1, 'index.routing.allocation.require.temp': 'hot', default_pipeline: 'shop-enrich' } } });
  await call('PUT', '/_index_template/logs-shop', { index_patterns: ['logs-shop-*'], data_stream: {}, composed_of: ['shop-settings'], priority: 200 });
  for (const s of STREAMS) await call('PUT', `/_data_stream/${s}`);
  // a plain index without ISM, and one with a missing pipeline reference
  await call('PUT', '/catalog', { settings: { number_of_shards: 1, number_of_replicas: 1 } });
  await call('PUT', '/legacy-import', { settings: { number_of_shards: 1, number_of_replicas: 0, default_pipeline: 'does-not-exist' } });
}

const pick = (a) => a[Math.floor(Math.random() * a.length)];
async function writeLoop() {
  for (;;) {
    let body = '';
    for (let i = 0; i < 300; i++) {
      const s = pick(STREAMS);
      body += JSON.stringify({ create: { _index: s } }) + '\n';
      body += JSON.stringify({ '@timestamp': new Date().toISOString(), method: pick(['GET', 'POST']), path: pick(['/cart', '/checkout', '/item/1']), status: pick([200, 200, 200, 404, 500]), bytes: Math.random() < 0.2 ? 'n/a' : String(Math.floor(Math.random() * 5000)), client_ip: '10.1.2.3', msg: 'x'.repeat(200) }) + '\n';
    }
    await call('POST', '/_bulk', body, true);
    if (Math.random() < 0.3) await call('POST', '/catalog/_doc', { name: 'item', price: 10 });
    await call('GET', `/${pick(STREAMS)}/_search?size=1`);
    await new Promise((r) => setTimeout(r, 1000));
  }
}

await setup();
console.log('seeded');
if (!process.argv.includes('--once')) await writeLoop();
