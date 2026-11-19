// Snapshot every endpoint the dashboard uses into a fixtures directory, so the
// UI can be developed/run offline against a real cluster's shape:
//
//   ES_URL=https://localhost:19200 ES_API_KEY=... ES_TLS_INSECURE=1 \
//     node scripts/capture.js mock-real [--details] [--scrub]
//   ES_MOCK_DIR=mock-real npm start
//
// --details  also capture one sample per detail drawer (busiest hot node,
//            biggest ILM-managed index, busiest ingest pipeline) into detail/
// --scrub    replace private IPv4 addresses (10.x, 172.16-31.x, 192.168.x)
//            with stable fake ones — what the committed mock/ uses
//
// Fixtures contain index/node names from a real cluster — `mock-real/` is
// gitignored; commit to mock/ only scrubbed captures.
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { loadConfig } from '../src/config.js';
import { createEsClient, ENDPOINTS } from '../src/es.js';

const args = process.argv.slice(2);
const out = args.find((a) => !a.startsWith('--')) || 'mock-real';
const withDetails = args.includes('--details');
const scrub = args.includes('--scrub');

const config = { ...loadConfig(), mockDir: '' };
const es = createEsClient(config);
await mkdir(path.join(out, 'detail'), { recursive: true });

const ipMap = new Map();
const PRIVATE_IP = /\b(10\.\d{1,3}\.\d{1,3}\.\d{1,3}|172\.(1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3})\b/g;
function clean(text) {
  if (!scrub) return text;
  return text.replace(PRIVATE_IP, (ip) => {
    if (!ipMap.has(ip)) ipMap.set(ip, `10.0.${Math.floor(ipMap.size / 250)}.${(ipMap.size % 250) + 1}`);
    return ipMap.get(ip);
  });
}
async function save(file, body) {
  const text = typeof body === 'string' ? body : JSON.stringify(body, null, 1);
  await writeFile(path.join(out, file), clean(text));
  console.log(`ok   ${file}  (${text.length} bytes)`);
}

const got = {};
for (const name of Object.keys(ENDPOINTS)) {
  try {
    got[name] = await es.get(name);
    await save(`${name}.json`, got[name]);
  } catch (err) {
    console.log(`fail ${name}: ${err.message}`);
  }
}

if (withDetails) {
  const nodes = Object.entries(got.nodesStats?.nodes ?? {});
  const [nodeId] = nodes.sort((a, b) => (b[1].indices?.indexing?.index_total ?? 0) - (a[1].indices?.indexing?.index_total ?? 0))[0] ?? [];
  const managed = new Set(Object.values(got.ilm?.indices ?? {}).filter((i) => i.managed).map((i) => i.index));
  const index = (got.indices ?? []).filter((i) => managed.has(i.index)).sort((a, b) => Number(b['store.size']) - Number(a['store.size']))[0]?.index;
  const pipes = {};
  for (const [, n] of nodes) for (const [p, s] of Object.entries(n.ingest?.pipelines ?? {})) pipes[p] = (pipes[p] ?? 0) + (s.count ?? 0);
  const pipeline = Object.entries(pipes).sort((a, b) => b[1] - a[1])[0]?.[0];
  const plan = {
    nodeStats: nodeId, nodeInfo: nodeId, hotThreads: nodeId,
    indexSettings: index, indexMapping: index, indexStats: index, indexShards: index, indexIlm: index,
    pipeline, pipelineStats: pipeline, pipelineUsage: null, ilmPolicies: null,
    shardStats: { index, shard: 0 }, shardRecovery: { index },
  };
  for (const [kind, arg] of Object.entries(plan)) {
    try {
      const text = kind === 'hotThreads';
      await save(`detail/${kind}.${text ? 'txt' : 'json'}`, await es.detail(kind, arg, { text }));
    } catch (err) {
      console.log(`fail detail/${kind}: ${err.message}`);
    }
  }
  console.log(`samples: node ${nodeId}, index ${index}, pipeline ${pipeline}`);
}

await save('_meta.json', { capturedAt: Date.now(), source: `${es.describe()}${scrub ? ' (private IPs scrubbed)' : ''}` });
