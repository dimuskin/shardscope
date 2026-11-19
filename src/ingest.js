// Ingest model: how documents get into each pipeline, what each pipeline
// calls, how fast it runs, and what is broken. Works on any cluster — every
// input is optional and a missing one just hides the parts that need it:
//
//   ingestPipelines     GET _ingest/pipeline              definitions → graph, managed, descriptions
//   ingestProcessors    _nodes/stats/ingest (filtered)    per-processor counters → silent failures
//   pipelineUsage       index.default/final_pipeline      which data streams / indices use it now
//   indexTemplates      _index_template                   which templates give it to new indices
//   componentTemplates  _component_template               settings inherited via composed_of
//   nodesStats          ingest.total + pipelines.*         per-node load, per-pipeline counters
import { describeProcessor } from './detail.js';

// Visit every processor, including on_failure handlers and foreach bodies.
export function walkProcessors(list, fn, ctx = {}) {
  for (const p of list ?? []) {
    const [type, cfg = {}] = Object.entries(p ?? {})[0] ?? [];
    if (!type) continue;
    fn(type, cfg ?? {}, ctx);
    if (Array.isArray(cfg?.on_failure)) walkProcessors(cfg.on_failure, fn, { ...ctx, onFailure: true });
    if (type === 'foreach' && cfg.processor) walkProcessors([cfg.processor], fn, { ...ctx, foreach: true });
  }
}

// Template / index settings come nested ({index: {default_pipeline}}) or flat.
export function pipelineSettings(settings) {
  const ix = settings?.index ?? {};
  const pick = (k) => ix[k] ?? settings?.[`index.${k}`] ?? null;
  const norm = (v) => (v && v !== '_none' ? v : null);
  return { default: norm(pick('default_pipeline')), final: norm(pick('final_pipeline')) };
}

// Effective pipelines of each index template: its own settings win, otherwise
// the last component in composed_of that sets one (later components override).
export function templatePipelines(indexTemplates, componentTemplates) {
  const comp = new Map((componentTemplates?.component_templates ?? []).map((c) => [c.name, pipelineSettings(c.component_template?.template?.settings)]));
  const out = [];
  for (const t of indexTemplates?.index_templates ?? []) {
    const it = t.index_template ?? {};
    const own = pipelineSettings(it.template?.settings);
    for (const as of ['default', 'final']) {
      let name = own[as];
      let via = null;
      if (!name) {
        for (const c of it.composed_of ?? []) {
          const v = comp.get(c)?.[as];
          if (v) {
            name = v;
            via = c;
          }
        }
      }
      if (name) out.push({ template: t.name, pipeline: name, as, via, patterns: it.index_patterns ?? [], dataStream: Boolean(it.data_stream), managed: Boolean(it._meta?.managed), priority: it.priority ?? 0 });
    }
  }
  return out;
}

// Per-processor counters summed over nodes, by position in the pipeline.
export function sumProcessorStats(nodes, name) {
  const perProc = [];
  let count = 0;
  let failed = 0;
  let seen = false;
  for (const node of Object.values(nodes ?? {})) {
    const pl = node.ingest?.pipelines?.[name];
    if (!pl) continue;
    seen = true;
    count += pl.count ?? 0;
    failed += pl.failed ?? 0;
    (pl.processors ?? []).forEach((entry, i) => {
      const [label, v] = Object.entries(entry ?? {})[0] ?? [];
      if (!label) return;
      const acc = (perProc[i] ??= { label, type: v?.type ?? label, count: 0, failed: 0, timeMs: 0 });
      acc.count += v?.stats?.count ?? 0;
      acc.failed += v?.stats?.failed ?? 0;
      acc.timeMs += v?.stats?.time_in_millis ?? 0;
    });
  }
  return seen ? { count, failed, processors: perProc } : null;
}

const isManaged = (name, def) => Boolean(def?._meta?.managed || def?._meta?.managed_by || def?._meta?.package) || String(name).startsWith('.');

export function buildIngest(raw, ctx) {
  const { pipelineAgg = [], dataStreams = [], indices = [], nodeRates = {}, config = {} } = ctx;
  const defs = raw.ingestPipelines ?? null;
  const procNodes = raw.ingestProcessors?.nodes ?? null;
  const usage = raw.pipelineUsage ?? null;
  const templates = raw.indexTemplates ? templatePipelines(raw.indexTemplates, raw.componentTemplates) : null;
  const silentPct = config.ingestSilentFailPercent ?? 1;

  // ---- who sends documents into which pipeline ----
  const dsByBacking = new Map();
  for (const ds of dataStreams) for (const b of ds.backingIndices ?? []) dsByBacking.set(b, ds);
  const idxByName = new Map(indices.map((i) => [i.name, i]));
  const refs = new Map(); // pipeline → { dataStreams: [], indices: [], templates: [] }
  const ref = (name) => {
    if (!refs.has(name)) refs.set(name, { dataStreams: [], indices: [], templates: [] });
    return refs.get(name);
  };
  const dsPipelines = new Map();
  for (const [index, v] of Object.entries(usage ?? {})) {
    const st = pipelineSettings(v.settings);
    for (const as of ['default', 'final']) {
      const name = st[as];
      if (!name) continue;
      const ds = dsByBacking.get(index);
      if (ds) {
        // Only the write index decides where today's documents go.
        if (index !== ds.writeIndex) continue;
        ref(name).dataStreams.push({ name: ds.name, as, rate: ds.rate ?? null, hidden: Boolean(ds.hidden) });
        const p = dsPipelines.get(ds.name) ?? { default: null, final: null };
        p[as] = name;
        dsPipelines.set(ds.name, p);
      } else {
        const i = idxByName.get(index);
        ref(name).indices.push({ name: index, as, rate: i?.rate ?? null, system: Boolean(i?.system), orphan: Boolean(i?.orphan) });
      }
    }
  }
  for (const t of templates ?? []) ref(t.pipeline).templates.push(t);

  // ---- graph between pipelines ----
  const graph = new Map(); // name → { calls, reroutes, types, processorCount }
  for (const [name, def] of Object.entries(defs ?? {})) {
    const calls = [];
    const reroutes = [];
    const types = {};
    let n = 0;
    const visit = (type, cfg, c) => {
      n++;
      types[type] = (types[type] ?? 0) + 1;
      if (type === 'pipeline' && cfg.name) {
        calls.push({ name: cfg.name, dynamic: /\{\{/.test(cfg.name), ignoreMissing: Boolean(cfg.ignore_missing_pipeline), conditional: cfg.if ?? null, onFailure: Boolean(c.onFailure) });
      }
      if (type === 'reroute') reroutes.push(cfg.destination ?? `${[].concat(cfg.dataset ?? '{data_stream.dataset}').join('|')} / ${[].concat(cfg.namespace ?? '{data_stream.namespace}').join('|')}`);
    };
    walkProcessors(def.processors, visit);
    walkProcessors(def.on_failure, visit, { onFailure: true });
    graph.set(name, { calls, reroutes, types, processorCount: n });
  }
  const calledBy = new Map();
  for (const [from, g] of graph) for (const c of g.calls) if (!c.dynamic) calledBy.set(c.name, [...(calledBy.get(c.name) ?? []), from]);

  // ---- per-node load ----
  const statsNodes = raw.nodesStats?.nodes ?? {};
  const nodes = Object.entries(statsNodes)
    .map(([id, n]) => {
      const t = n.ingest?.total ?? {};
      const r = nodeRates[id] ?? {};
      return {
        id,
        name: n.name,
        ingestRole: (n.roles ?? []).includes('ingest'),
        count: t.count ?? 0,
        failed: t.failed ?? 0,
        current: t.current ?? 0,
        timeMs: t.time_in_millis ?? 0,
        rate: r.pipeRate ?? null,
        msPerDoc: r.pipeLatency ?? (t.count ? t.time_in_millis / t.count : null),
      };
    })
    .filter((n) => n.ingestRole || n.count > 0)
    .sort((a, b) => (b.rate ?? 0) - (a.rate ?? 0) || b.count - a.count);
  const totalTime = nodes.reduce((s, n) => s + n.timeMs, 0);

  // ---- pipelines ----
  const aggBy = new Map(pipelineAgg.map((p) => [p.name, p]));
  // With definitions loaded, referenced-but-missing pipelines get a row too (marked missing).
  const names = new Set([...Object.keys(defs ?? {}), ...aggBy.keys(), ...(defs ? refs.keys() : [])]);
  const problems = [];
  const pipelines = [...names].map((name) => {
    const def = defs?.[name] ?? null;
    const a = aggBy.get(name) ?? { count: 0, timeMs: 0, failed: 0, current: 0, rate: null, msPerDoc: null, failedRecent: 0, failedRatio: 0 };
    const g = graph.get(name) ?? { calls: [], reroutes: [], types: {}, processorCount: def?.processors?.length ?? 0 };
    const r = refs.get(name) ?? { dataStreams: [], indices: [], templates: [] };
    const by = calledBy.get(name) ?? [];

    // Processor stats line up with the top-level processors of the definition.
    const ps = procNodes ? sumProcessorStats(procNodes, name) : null;
    const procDefs = (def?.processors ?? []).map((p) => Object.entries(p)[0] ?? []);
    const silent = [];
    let handled = 0;
    const edges = {};
    (ps?.processors ?? []).forEach((st, i) => {
      const [type, cfg = {}] = procDefs[i] ?? [st.type, {}];
      if (st.failed > 0 && cfg.ignore_failure) {
        silent.push({ index: i + 1, type: st.type ?? type, summary: describeProcessor(st.type ?? type, cfg), failed: st.failed, count: st.count, pct: st.count ? (st.failed / st.count) * 100 : 0 });
      } else if (st.failed > 0 && Array.isArray(cfg.on_failure) && cfg.on_failure.length) handled += st.failed;
      if ((st.type ?? type) === 'pipeline' && cfg.name) edges[cfg.name] = { count: st.count, share: ps.count ? st.count / ps.count : null };
    });

    const entry =
      r.dataStreams.length || r.indices.length ? 'index' : by.length ? 'pipeline' : r.templates.length ? 'template' : a.count > 0 ? 'request' : 'none';
    return {
      name,
      description: def?.description ?? null,
      version: def?.version ?? null,
      managed: isManaged(name, def),
      managedBy: def?._meta?.managed_by ?? def?._meta?.package?.name ?? null,
      deprecated: def?.deprecated === true,
      defined: def ? true : defs ? false : null,
      processorCount: g.processorCount,
      types: g.types,
      onFailure: Array.isArray(def?.on_failure) && def.on_failure.length > 0,
      calls: g.calls.map((c) => ({ ...c, exists: defs ? c.dynamic || Boolean(defs[c.name]) : null, ...(edges[c.name] ?? {}) })),
      calledBy: by,
      reroutes: g.reroutes,
      usedBy: r,
      entry,
      status: a.rate > 0 || a.current > 0 ? 'active' : a.count > 0 ? 'idle' : 'unused',
      count: a.count,
      rate: a.rate,
      msPerDoc: a.msPerDoc,
      timeMs: a.timeMs,
      timeShare: totalTime ? a.timeMs / totalTime : null,
      failed: a.failed,
      failedRecent: a.failedRecent,
      failedRatio: a.failedRatio,
      current: a.current,
      silent,
      handledFailures: handled,
    };
  });

  // ---- problems (need the definitions to know what exists) ----
  if (defs) {
    for (const [name, r] of refs) {
      if (defs[name]) continue;
      const live = [...r.dataStreams, ...r.indices];
      if (live.length) {
        const writing = live.some((x) => x.rate > 0) || r.dataStreams.length > 0;
        const list = live.map((x) => x.name);
        problems.push({
          severity: writing ? 'critical' : 'warning',
          title: `Missing ingest pipeline: ${name}`,
          detail: `index.${live[0].as}_pipeline of ${list.length} ${list.length === 1 ? 'index/data stream' : 'indices/data streams'} (${list.slice(0, 3).join(', ')}${list.length > 3 ? ', …' : ''}) points to a pipeline that does not exist — every write to them is rejected`,
          pipeline: name,
        });
      } else if (r.templates.length) {
        const ts = r.templates.map((t) => t.template);
        problems.push({ severity: 'warning', title: `Template uses a missing pipeline: ${name}`, detail: `Index template ${ts.slice(0, 3).join(', ')}${ts.length > 3 ? ', …' : ''} sets index.${r.templates[0].as}_pipeline to it — new indices from it will reject writes`, pipeline: name });
      }
    }
    for (const p of pipelines) {
      for (const c of p.calls) {
        if (c.exists === false && !c.ignoreMissing) problems.push({ severity: p.status === 'active' ? 'warning' : 'info', title: `Pipeline calls a missing pipeline: ${p.name} → ${c.name}`, detail: `A pipeline processor in ${p.name} names ${c.name}, which does not exist${c.conditional ? ' (only when its if-condition matches)' : ''} — those documents fail`, pipeline: p.name });
      }
      if (p.deprecated && (p.status === 'active' || p.usedBy.dataStreams.length || p.usedBy.indices.length)) problems.push({ severity: 'info', title: `Deprecated pipeline in use: ${p.name}`, detail: 'The pipeline is marked deprecated: true', pipeline: p.name });
    }
  }
  for (const p of pipelines) {
    for (const s of p.silent) {
      if (s.pct < silentPct) continue;
      problems.push({
        severity: 'info',
        title: `Processor failing silently: ${p.name} #${s.index} ${s.type}`,
        detail: `${s.type} ${s.summary} fails on ${s.pct.toFixed(1)}% of documents but has ignore_failure — the pipeline reports no failures, the documents just miss what it adds`,
        pipeline: p.name,
      });
    }
  }

  const active = pipelines.filter((p) => p.status === 'active');
  const rate = nodes.some((n) => n.rate != null) ? nodes.reduce((s, n) => s + (n.rate ?? 0), 0) : null;
  const weighted = nodes.filter((n) => n.rate && n.msPerDoc != null);
  return {
    available: { definitions: Boolean(defs), processors: Boolean(procNodes), usage: Boolean(usage), templates: Boolean(templates) },
    totals: {
      rate,
      msPerDoc: weighted.length ? weighted.reduce((s, n) => s + n.rate * n.msPerDoc, 0) / weighted.reduce((s, n) => s + n.rate, 0) : null,
      // Top-level failures only: a doc failing in a nested pipeline fails its caller too.
      failedRecent: pipelines.filter((p) => !p.calledBy.length).reduce((s, p) => s + (p.failedRecent ?? 0), 0),
      defined: defs ? Object.keys(defs).length : null,
      active: active.length,
      custom: pipelines.filter((p) => !p.managed).length,
      silent: pipelines.reduce((s, p) => s + p.silent.filter((x) => x.pct >= silentPct).length, 0),
      ingestNodes: nodes.filter((n) => n.ingestRole).length,
      receivingNodes: nodes.filter((n) => n.rate > 0).length,
    },
    pipelines: pipelines.sort((a, b) => (b.rate ?? 0) - (a.rate ?? 0) || b.count - a.count || a.name.localeCompare(b.name)),
    nodes,
    problems,
    dsPipelines,
  };
}
