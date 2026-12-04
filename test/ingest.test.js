import assert from 'node:assert/strict';
import { test } from 'node:test';

import { buildIngest, pipelineSettings, templatePipelines, walkProcessors } from '../src/ingest.js';

test('pipelineSettings reads nested and flat settings, ignores _none', () => {
  assert.deepEqual(pipelineSettings({ index: { default_pipeline: 'a', final_pipeline: '_none' } }), { default: 'a', final: null });
  assert.deepEqual(pipelineSettings({ 'index.final_pipeline': 'f' }), { default: null, final: 'f' });
  assert.deepEqual(pipelineSettings(undefined), { default: null, final: null });
});

test('templatePipelines: own setting wins, else the last component that sets it', () => {
  const it = {
    index_templates: [
      { name: 'own', index_template: { index_patterns: ['a-*'], composed_of: ['c1'], template: { settings: { index: { default_pipeline: 'p-own' } } }, data_stream: {} } },
      { name: 'inherit', index_template: { index_patterns: ['b-*'], composed_of: ['c1', 'c2'] } },
      { name: 'none', index_template: { index_patterns: ['c-*'] } },
    ],
  };
  const ct = {
    component_templates: [
      { name: 'c1', component_template: { template: { settings: { index: { default_pipeline: 'p1', final_pipeline: 'fin' } } } } },
      { name: 'c2', component_template: { template: { settings: { index: { default_pipeline: 'p2' } } } } },
    ],
  };
  const out = templatePipelines(it, ct);
  const pick = (t, as) => out.find((x) => x.template === t && x.as === as);
  assert.equal(pick('own', 'default').pipeline, 'p-own');
  assert.equal(pick('own', 'default').via, null);
  assert.equal(pick('own', 'final').pipeline, 'fin');
  assert.equal(pick('inherit', 'default').pipeline, 'p2');
  assert.equal(pick('inherit', 'default').via, 'c2');
  assert.equal(out.some((x) => x.template === 'none'), false);
});

test('walkProcessors visits on_failure and foreach bodies', () => {
  const seen = [];
  walkProcessors(
    [{ set: { field: 'a', on_failure: [{ pipeline: { name: 'err' } }] } }, { foreach: { field: 'xs', processor: { pipeline: { name: 'each' } } } }],
    (type, cfg, ctx) => seen.push(`${type}${cfg.name ? `:${cfg.name}` : ''}${ctx.onFailure ? '!' : ''}`),
  );
  assert.deepEqual(seen, ['set', 'pipeline:err!', 'foreach', 'pipeline:each']);
});

function fixture() {
  return {
    raw: {
      ingestPipelines: {
        main: { processors: [{ geoip: { field: 'ip', ignore_failure: true } }, { pipeline: { name: 'child', if: 'ctx.x != null' } }, { pipeline: { name: 'gone' } }, { pipeline: { name: '{{ctx.dyn}}' } }] },
        child: { processors: [{ set: { field: 'y', value: 1 } }] },
        'logs@builtin': { processors: [], _meta: { managed: true } },
      },
      ingestProcessors: {
        nodes: {
          n1: {
            name: 'hot-1',
            ingest: {
              pipelines: {
                main: {
                  count: 1000,
                  failed: 0,
                  processors: [
                    { geoip: { type: 'geoip', stats: { count: 1000, failed: 200 } } },
                    { 'pipeline:child': { type: 'pipeline', stats: { count: 400, failed: 0 } } },
                    { 'pipeline:gone': { type: 'pipeline', stats: { count: 0, failed: 0 } } },
                    { pipeline: { type: 'pipeline', stats: { count: 0, failed: 0 } } },
                  ],
                },
              },
            },
          },
        },
      },
      pipelineUsage: {
        '.ds-logs-a-000002': { settings: { 'index.default_pipeline': 'main' } },
        '.ds-logs-a-000001': { settings: { 'index.default_pipeline': 'old' } },
        plain: { settings: { 'index.default_pipeline': 'nope' } },
      },
      nodesStats: { nodes: { n1: { name: 'hot-1', roles: ['ingest', 'data_hot'], ingest: { total: { count: 1000, time_in_millis: 50, failed: 0, current: 0 } } } } },
    },
    ctx: {
      pipelineAgg: [
        { name: 'main', count: 1000, timeMs: 50, failed: 0, current: 0, rate: 100, msPerDoc: 0.05, failedRecent: 0, failedRatio: 0 },
        { name: 'child', count: 400, timeMs: 5, failed: 0, current: 0, rate: 40, msPerDoc: 0.01, failedRecent: 0, failedRatio: 0 },
      ],
      dataStreams: [{ name: 'logs-a', backingIndices: ['.ds-logs-a-000001', '.ds-logs-a-000002'], writeIndex: '.ds-logs-a-000002', rate: 100 }],
      indices: [{ name: 'plain', rate: 5 }],
      nodeRates: { n1: { pipeRate: 100, pipeLatency: 0.05 } },
      config: { ingestSilentFailPercent: 1 },
    },
  };
}

test('buildIngest: entry points, call graph, silent failures', () => {
  const { raw, ctx } = fixture();
  const g = buildIngest(raw, ctx);
  const main = g.pipelines.find((p) => p.name === 'main');
  const child = g.pipelines.find((p) => p.name === 'child');
  // Only the write index counts; the old generation's pipeline is history.
  assert.deepEqual(main.usedBy.dataStreams.map((d) => d.name), ['logs-a']);
  assert.equal(g.pipelines.some((p) => p.name === 'old'), false);
  assert.equal(g.dsPipelines.get('logs-a').default, 'main');
  assert.equal(main.entry, 'index');
  assert.deepEqual(child.calledBy, ['main']);
  assert.equal(child.entry, 'pipeline');
  const toChild = main.calls.find((c) => c.name === 'child');
  assert.equal(toChild.share, 0.4);
  assert.equal(toChild.conditional, 'ctx.x != null');
  assert.equal(main.calls.find((c) => c.name === 'gone').exists, false);
  assert.equal(main.calls.find((c) => c.dynamic).exists, true); // templated name: can't know, don't flag
  assert.equal(main.silent.length, 1);
  assert.equal(main.silent[0].pct, 20);
  assert.equal(g.pipelines.find((p) => p.name === 'logs@builtin').managed, true);
  assert.equal(g.totals.active, 2);
  assert.equal(g.totals.rate, 100);
});

test('buildIngest: missing pipelines become problems with the right severity', () => {
  const { raw, ctx } = fixture();
  const g = buildIngest(raw, ctx);
  const t = (re) => g.problems.find((p) => re.test(p.title));
  // A written index pointing at a missing pipeline rejects every write.
  assert.equal(t(/Missing ingest pipeline: nope/).severity, 'critical');
  assert.equal(t(/calls a missing pipeline: main → gone/).severity, 'warning');
  assert.equal(t(/failing silently: main #1/).severity, 'info');
  assert.equal(g.problems.some((p) => p.title.includes('{{')), false);
});

test('buildIngest without definitions: no missing-pipeline guesses', () => {
  const { raw, ctx } = fixture();
  delete raw.ingestPipelines;
  const g = buildIngest(raw, ctx);
  assert.equal(g.available.definitions, false);
  assert.equal(g.problems.some((p) => /missing/i.test(p.title)), false);
  assert.equal(g.pipelines.find((p) => p.name === 'nope'), undefined);
});

test('geoipTargetClashes: same default target is a clash, distinct targets are not', async () => {
  const { geoipTargetClashes } = await import('../src/ingest.js');
  const c = geoipTargetClashes([
    { geoip: { field: 'a' } },
    { set: { field: 'x', value: 1 } },
    { geoip: { field: 'b' } },
    { geoip: { field: 'c', target_field: 'c.geo' } },
    { geoip: { field: 'c', target_field: 'c.as', database_file: 'GeoLite2-ASN.mmdb' } },
  ]);
  assert.equal(c.length, 1);
  assert.equal(c[0].target, 'geoip');
  assert.deepEqual(c[0].processors.map((x) => x.index), [1, 3]);
  assert.equal(c[0].defaultTarget, true);
  assert.deepEqual(geoipTargetClashes([{ geoip: { field: 'a', target_field: 't' } }, { ip_location: { field: 'b' } }]), []);
});

test('buildGeoip: cache hit ratio, expired and missing databases', async () => {
  const { buildGeoip } = await import('../src/ingest.js');
  const nodes = [{ id: 'n1', name: 'hot-0', rate: 100 }, { id: 'n2', name: 'hot-1', rate: 50 }];
  const pipelines = [{ name: 'p', status: 'active' }];
  const defs = { p: { processors: [{ geoip: { field: 'ip' } }, { geoip: { field: 'ip', target_field: 'as', database_file: 'GeoLite2-ASN.mmdb' } }] } };
  const raw = {
    stats: { successful_downloads: 3, failed_downloads: 0, databases_count: 3, expired_databases: 1 },
    nodes: {
      n1: { databases: [{ name: 'GeoLite2-City.mmdb' }, { name: 'GeoLite2-ASN.mmdb' }], cache_stats: { count: 1000, hits: 6_000_000, misses: 4_000_000, evictions: 3_900_000, hits_time_in_millis: 1, misses_time_in_millis: 7_200_000 } },
      n2: { databases: [{ name: 'GeoLite2-City.mmdb' }], cache_stats: { count: 10, hits: 99, misses: 1, evictions: 0 } },
    },
  };
  const g = buildGeoip(raw, { nodes, pipelines, defs });
  assert.deepEqual(g.needed, ['GeoLite2-ASN.mmdb', 'GeoLite2-City.mmdb']);
  assert.equal(g.nodes[0].name, 'hot-0');
  assert.equal(Math.round(g.nodes[0].cache.hitPct), 60);
  const titles = g.problems.map((p) => p.title);
  assert.ok(titles.some((t) => /1 GeoIP database has expired/.test(t)));
  assert.ok(titles.some((t) => /GeoIP database missing: GeoLite2-ASN.mmdb/.test(t)), titles.join('|'));
  assert.ok(titles.some((t) => /GeoIP cache hit ratio 60% on 1 node/.test(t)));
  assert.equal(buildGeoip(undefined), null);
});
