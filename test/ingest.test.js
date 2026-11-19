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
