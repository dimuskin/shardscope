import assert from 'node:assert/strict';
import { test } from 'node:test';

import { ENDPOINTS, ingestProcessorPaths, mergeNodeStats } from '../src/es.js';

test('ingestProcessorPaths: few pipelines → one path', () => {
  const paths = ingestProcessorPaths(['a', 'b']);
  assert.equal(paths.length, 1);
  assert.match(paths[0], /pipelines\.a\.count/);
  assert.match(paths[0], /pipelines\.b\.count/);
  assert.equal(ENDPOINTS.ingestProcessors(['a', 'b']), paths[0]);
});

test('ingestProcessorPaths: many pipelines are split under the byte limit, none lost', () => {
  const names = Array.from({ length: 40 }, (_, i) => `logs-some-integration.pipeline-number-${i}@custom`);
  const paths = ingestProcessorPaths(names);
  assert.ok(paths.length > 1);
  for (const p of paths) {
    const u = new URL(p, 'http://x');
    assert.ok(u.pathname.length + u.search.length <= 3500, `${p.length} bytes`);
    assert.ok(p.startsWith('/_nodes/stats/ingest?filter_path=nodes.*.name,'));
  }
  const all = paths.join(',');
  for (let i = 0; i < 40; i++) assert.ok(all.includes(`pipeline-number-${i}@custom.count`), `missing ${i}`);
});

test('ingestProcessorPaths: null → wildcard over all pipelines', () => {
  const [p, ...rest] = ingestProcessorPaths(null);
  assert.equal(rest.length, 0);
  assert.match(p, /pipelines\.\*\.count/);
});

test('mergeNodeStats combines pipelines per node', () => {
  const merged = mergeNodeStats([
    { nodes: { n1: { name: 'es-0', ingest: { pipelines: { a: { count: 1 } } } } } },
    { nodes: { n1: { name: 'es-0', ingest: { pipelines: { b: { count: 2 } } } }, n2: { name: 'es-1', ingest: { pipelines: { b: { count: 3 } } } } } },
    {},
  ]);
  assert.deepEqual(merged, {
    nodes: {
      n1: { name: 'es-0', ingest: { pipelines: { a: { count: 1 }, b: { count: 2 } } } },
      n2: { name: 'es-1', ingest: { pipelines: { b: { count: 3 } } } },
    },
  });
});
