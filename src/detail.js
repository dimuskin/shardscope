// Shapes the on-demand detail responses (node / index / pipeline / ILM) into
// what the detail drawers render. Pure functions, no I/O.

import { describePolicy, summarizePolicy } from './forecast.js';

const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const ratio = (a, b) => (b ? a / b : null);

// ---------- node ----------
export function buildNodeDetail(statsResp, infoResp) {
  const [id, n] = Object.entries(statsResp?.nodes ?? {})[0] ?? [];
  if (!n) return null;
  const info = Object.values(infoResp?.nodes ?? {})[0] ?? {};
  const pools = n.jvm?.mem?.pools ?? {};
  const heapMax = n.jvm?.mem?.heap_max_in_bytes ?? null;
  const old = pools.old ?? {};

  const gc = Object.entries(n.jvm?.gc?.collectors ?? {}).map(([name, c]) => ({
    name,
    count: c.collection_count ?? 0,
    timeMs: c.collection_time_in_millis ?? 0,
    avgMs: ratio(c.collection_time_in_millis ?? 0, c.collection_count ?? 0),
  }));

  // Only pools that ever did something — ES has ~45, most idle.
  const threadPools = Object.entries(n.thread_pool ?? {})
    .map(([name, p]) => ({ name, threads: p.threads ?? 0, active: p.active ?? 0, queue: p.queue ?? 0, rejected: p.rejected ?? 0, largest: p.largest ?? 0, completed: p.completed ?? 0 }))
    .filter((p) => p.completed > 0 || p.active > 0 || p.queue > 0 || p.rejected > 0)
    .sort((a, b) => b.rejected - a.rejected || b.queue - a.queue || b.completed - a.completed);

  const breakers = Object.entries(n.breakers ?? {})
    .map(([name, b]) => ({ name, estimated: b.estimated_size_in_bytes ?? 0, limit: b.limit_size_in_bytes ?? 0, pct: ratio(b.estimated_size_in_bytes ?? 0, b.limit_size_in_bytes ?? 0) * 100, overhead: b.overhead ?? null, tripped: b.tripped ?? 0 }))
    .filter((b) => b.limit > 0)
    .sort((a, b) => b.pct - a.pct);

  const ix = n.indices ?? {};
  const qc = ix.query_cache ?? {};
  const rc = ix.request_cache ?? {};
  const ip = n.indexing_pressure?.memory ?? {};
  const io = n.fs?.io_stats?.total ?? null;

  return {
    id,
    name: n.name,
    roles: n.roles ?? [],
    host: n.host ?? null,
    attributes: n.attributes ?? {},
    memory: {
      heapUsed: n.jvm?.mem?.heap_used_in_bytes ?? null,
      heapMax,
      heapPct: n.jvm?.mem?.heap_used_percent ?? null,
      oldUsed: old.used_in_bytes ?? null,
      oldMax: old.max_in_bytes || heapMax,
      // What survives GC as a share of heap: Elastic Cloud's "memory pressure".
      pressurePct: old.used_in_bytes != null && (old.max_in_bytes || heapMax) ? (old.used_in_bytes / (old.max_in_bytes || heapMax)) * 100 : null,
      oldPeak: old.peak_used_in_bytes ?? null,
      young: pools.young?.used_in_bytes ?? null,
      survivor: pools.survivor?.used_in_bytes ?? null,
      nonHeap: n.jvm?.mem?.non_heap_used_in_bytes ?? null,
      threads: n.jvm?.threads?.count ?? null,
    },
    gc,
    threadPools,
    breakers,
    caches: {
      query: { bytes: qc.memory_size_in_bytes ?? 0, hitRatio: ratio(qc.hit_count ?? 0, (qc.hit_count ?? 0) + (qc.miss_count ?? 0)), evictions: qc.evictions ?? 0, entries: qc.cache_count ?? 0 },
      request: { bytes: rc.memory_size_in_bytes ?? 0, hitRatio: ratio(rc.hit_count ?? 0, (rc.hit_count ?? 0) + (rc.miss_count ?? 0)), evictions: rc.evictions ?? 0 },
      fielddata: { bytes: ix.fielddata?.memory_size_in_bytes ?? 0, evictions: ix.fielddata?.evictions ?? 0 },
    },
    indexing: {
      current: ix.indexing?.index_current ?? 0,
      throttledMs: ix.indexing?.throttle_time_in_millis ?? 0,
      refreshes: ix.refresh?.total ?? 0,
      refreshAvgMs: ratio(ix.refresh?.total_time_in_millis ?? 0, ix.refresh?.total ?? 0),
      flushes: ix.flush?.total ?? 0,
      merges: ix.merges?.total ?? 0,
      mergeTimeMs: ix.merges?.total_time_in_millis ?? 0,
      mergeThrottledMs: ix.merges?.total_throttled_time_in_millis ?? 0,
      mergedBytes: ix.merges?.total_size_in_bytes ?? 0,
      translogBytes: ix.translog?.size_in_bytes ?? 0,
      translogUncommitted: ix.translog?.uncommitted_size_in_bytes ?? 0,
      openContexts: ix.search?.open_contexts ?? 0,
      scrolls: ix.search?.scroll_current ?? 0,
    },
    pressure: {
      current: ip.current?.all_in_bytes ?? 0,
      limit: ip.limit_in_bytes ?? null,
      rejections: (ip.total?.coordinating_rejections ?? 0) + (ip.total?.primary_rejections ?? 0) + (ip.total?.replica_rejections ?? 0),
      totalBytes: ip.total?.all_in_bytes ?? 0,
    },
    disk: {
      paths: (n.fs?.data ?? []).map((d) => ({ path: d.path, mount: d.mount, type: d.type, total: d.total_in_bytes, available: d.available_in_bytes })),
      io: io
        ? { readOps: io.read_operations, writeOps: io.write_operations, readBytes: (io.read_kilobytes ?? 0) * 1024, writeBytes: (io.write_kilobytes ?? 0) * 1024, ioTimeMs: io.io_time_in_millis ?? null }
        : null,
    },
    network: {
      transportOpen: n.transport?.server_open ?? null,
      rx: n.transport?.rx_size_in_bytes ?? null,
      tx: n.transport?.tx_size_in_bytes ?? null,
      httpOpen: n.http?.current_open ?? null,
      httpTotal: n.http?.total_opened ?? null,
    },
    process: {
      fds: n.process?.open_file_descriptors ?? null,
      maxFds: n.process?.max_file_descriptors ?? null,
      cgroupLimit: Number(n.os?.cgroup?.memory?.limit_in_bytes) || null,
      swapUsed: n.os?.swap?.used_in_bytes ?? null,
    },
    jvm: {
      version: info.jvm?.version ?? null,
      vm: info.jvm?.vm_name ?? null,
      args: info.jvm?.input_arguments ?? [],
      gcCollectors: info.jvm?.gc_collectors ?? [],
      processors: info.os?.available_processors ?? null,
      allocatedProcessors: info.os?.allocated_processors ?? null,
      os: info.os?.pretty_name ?? info.os?.name ?? null,
      arch: info.os?.arch ?? null,
      version_es: info.version ?? null,
    },
  };
}

// ---------- index ----------
// Every mapped field counts toward index.mapping.total_fields.limit —
// objects and multi-fields included.
export function countMappingFields(mapping) {
  let n = 0;
  const walk = (props) => {
    for (const v of Object.values(props ?? {})) {
      n++;
      if (v.properties) walk(v.properties);
      if (v.fields) n += Object.keys(v.fields).length;
    }
  };
  walk(mapping?.properties);
  n += Object.keys(mapping?.runtime ?? {}).length;
  return n;
}

export function buildIndexDetail({ settings, mapping, stats, shards, ilm }, { name, policies, now }) {
  const st = Object.values(settings ?? {})[0]?.settings ?? {};
  const mp = Object.values(mapping ?? {})[0]?.mappings ?? {};
  const s = Object.values(stats?.indices ?? {})[0] ?? {};
  const p = s.primaries ?? {};
  const t = s.total ?? {};
  const ex = Object.values(ilm?.indices ?? {})[0] ?? null;
  const fields = countMappingFields(mp);
  const limit = num(st['index.mapping.total_fields.limit']) || 1000;
  const docs = p.docs?.count ?? 0;
  const deleted = p.docs?.deleted ?? 0;

  let lifecycle = null;
  if (ex?.managed) {
    const sum = policies?.[ex.policy] ? summarizePolicy(policies[ex.policy].policy?.phases) : null;
    lifecycle = {
      policy: ex.policy,
      policyText: sum ? describePolicy(sum) : null,
      phase: ex.phase,
      action: ex.action,
      step: ex.step,
      ageMs: ex.lifecycle_date_millis ? now - ex.lifecycle_date_millis : null,
      inPhaseMs: ex.phase_time_millis ? now - ex.phase_time_millis : null,
      inStepMs: ex.step_time_millis ? now - ex.step_time_millis : null,
      deletesInMs: sum?.deleteAfterMs != null && ex.lifecycle_date_millis ? sum.deleteAfterMs - (now - ex.lifecycle_date_millis) : null,
      failedStep: ex.failed_step ?? null,
      retries: ex.failed_step_retry_count ?? 0,
      stepInfo: ex.step_info ?? null,
      phaseDefinition: ex.phase_execution?.phase_definition ?? null,
    };
  }

  return {
    name,
    settings: {
      refreshInterval: st['index.refresh_interval'] ?? '1s (default)',
      codec: st['index.codec'] ?? 'default',
      shards: num(st['index.number_of_shards']),
      replicas: num(st['index.number_of_replicas']),
      tierPreference: st['index.routing.allocation.include._tier_preference'] ?? null,
      defaultPipeline: st['index.default_pipeline'] ?? null,
      finalPipeline: st['index.final_pipeline'] ?? null,
      hidden: st['index.hidden'] === 'true',
      readOnly: st['index.blocks.read_only_allow_delete'] === 'true' || st['index.blocks.write'] === 'true',
      createdAt: num(st['index.creation_date']) || null,
      lifecycleName: st['index.lifecycle.name'] ?? null,
      raw: Object.fromEntries(Object.entries(st).filter(([k]) => !/uuid|version\.|provided_name|resize\.source/.test(k))),
    },
    mapping: { fields, limit, pct: (fields / limit) * 100, dynamic: mp.dynamic ?? 'true', sourceEnabled: mp._source?.enabled !== false },
    docs: { count: docs, deleted, deletedPct: docs + deleted ? (deleted / (docs + deleted)) * 100 : 0 },
    store: { primary: p.store?.size_in_bytes ?? 0, total: t.store?.size_in_bytes ?? 0 },
    segments: { count: t.segments?.count ?? 0, priCount: p.segments?.count ?? 0 },
    ops: {
      indexTotal: t.indexing?.index_total ?? 0,
      indexAvgMs: ratio(t.indexing?.index_time_in_millis ?? 0, t.indexing?.index_total ?? 0),
      indexFailed: t.indexing?.index_failed ?? 0,
      throttledMs: t.indexing?.throttle_time_in_millis ?? 0,
      deleteTotal: t.indexing?.delete_total ?? 0,
      queryTotal: t.search?.query_total ?? 0,
      queryAvgMs: ratio(t.search?.query_time_in_millis ?? 0, t.search?.query_total ?? 0),
      fetchAvgMs: ratio(t.search?.fetch_time_in_millis ?? 0, t.search?.fetch_total ?? 0),
      getTotal: t.get?.total ?? 0,
      refreshTotal: t.refresh?.total ?? 0,
      refreshAvgMs: ratio(t.refresh?.total_time_in_millis ?? 0, t.refresh?.total ?? 0),
      flushTotal: t.flush?.total ?? 0,
      mergeTotal: t.merges?.total ?? 0,
      mergeTimeMs: t.merges?.total_time_in_millis ?? 0,
      mergedBytes: t.merges?.total_size_in_bytes ?? 0,
      translogBytes: t.translog?.size_in_bytes ?? 0,
      translogOps: t.translog?.operations ?? 0,
    },
    shards: (Array.isArray(shards) ? shards : [])
      .map((x) => ({
        shard: num(x.shard),
        primary: x.prirep === 'p',
        state: x.state,
        node: x.node ?? null,
        bytes: num(x.store),
        docs: num(x.docs),
        segments: num(x['segments.count']),
        segmentsMemory: num(x['segments.memory']),
        unassignedReason: x['unassigned.reason'] ?? null,
      }))
      .sort((a, b) => a.shard - b.shard || Number(b.primary) - Number(a.primary)),
    lifecycle,
  };
}

// ---------- ingest pipeline ----------
// One-line summary of what a processor does, from its definition.
export function describeProcessor(type, cfg = {}) {
  const f = cfg.field ?? cfg.source_field ?? null;
  switch (type) {
    case 'rename':
      return `${cfg.field} → ${cfg.target_field}`;
    case 'set':
      return `${cfg.field} = ${cfg.copy_from ? `copy of ${cfg.copy_from}` : JSON.stringify(cfg.value ?? '').slice(0, 60)}`;
    case 'remove':
      return [].concat(cfg.field).join(', ');
    case 'script':
      return String(cfg.source ?? cfg.id ?? '').split('\n')[0].trim().slice(0, 90);
    case 'pipeline':
      return `→ ${cfg.name}`;
    case 'grok':
      return `${f}: ${[].concat(cfg.patterns ?? []).join(' | ').slice(0, 80)}`;
    case 'date':
      return `${f} (${[].concat(cfg.formats ?? []).join(', ')})${cfg.target_field ? ` → ${cfg.target_field}` : ''}`;
    case 'geoip':
      return `${f}${cfg.target_field ? ` → ${cfg.target_field}` : ''}`;
    default:
      return f ? String(f) : '';
  }
}

export function buildPipelineDetail({ definition, stats, usage }, { name, summary }) {
  const def = definition?.[name] ?? Object.values(definition ?? {})[0] ?? null;
  const procDefs = (def?.processors ?? []).map((p) => {
    const [type, cfg] = Object.entries(p)[0];
    return { type, cfg };
  });

  // Per-processor stats come back as an ordered list per node; sum by position.
  const perProc = [];
  const perNode = [];
  for (const node of Object.values(stats?.nodes ?? {})) {
    const pl = node.ingest?.pipelines?.[name];
    if (!pl) continue;
    perNode.push({ node: node.name, count: pl.count ?? 0, failed: pl.failed ?? 0, timeMs: pl.time_in_millis ?? 0 });
    (pl.processors ?? []).forEach((entry, i) => {
      const [label, v] = Object.entries(entry)[0];
      const acc = (perProc[i] ??= { label, type: v.type, count: 0, timeMs: 0, failed: 0, current: 0 });
      acc.count += v.stats?.count ?? 0;
      acc.timeMs += v.stats?.time_in_millis ?? 0;
      acc.failed += v.stats?.failed ?? 0;
      acc.current += v.stats?.current ?? 0;
    });
  }
  const total = perNode.reduce((s, n) => s + n.count, 0);

  const processors = perProc.map((st, i) => {
    const d = procDefs[i]?.cfg ?? {};
    const prevCount = i === 0 ? total : perProc[i - 1]?.count ?? total;
    return {
      index: i + 1,
      type: st.type ?? procDefs[i]?.type ?? st.label,
      summary: describeProcessor(st.type ?? procDefs[i]?.type, d),
      condition: d.if ?? null,
      ignoreFailure: Boolean(d.ignore_failure),
      onFailure: Array.isArray(d.on_failure) && d.on_failure.length > 0,
      tag: d.tag ?? null,
      count: st.count,
      timeMs: st.timeMs,
      msPerDoc: ratio(st.timeMs, st.count),
      failed: st.failed,
      failedPct: st.count ? (st.failed / st.count) * 100 : 0,
      share: total ? st.timeMs / Math.max(1, perProc.reduce((s, x) => s + x.timeMs, 0)) : 0,
      // Docs reached the pipeline but this processor never ran: an `if` that
      // never matches, or an earlier processor ending the pipeline.
      neverRan: st.count === 0 && total > 0,
      skippedPct: prevCount ? Math.max(0, (1 - st.count / total) * 100) : 0,
    };
  });

  const usedBy = [];
  for (const [idx, v] of Object.entries(usage ?? {})) {
    const s = v.settings ?? {};
    if (s['index.default_pipeline'] === name) usedBy.push({ index: idx, as: 'default' });
    if (s['index.final_pipeline'] === name) usedBy.push({ index: idx, as: 'final' });
  }

  return {
    name,
    description: def?.description ?? null,
    version: def?.version ?? null,
    onFailure: Array.isArray(def?.on_failure) && def.on_failure.length > 0,
    definitionAvailable: Boolean(def),
    total,
    rate: summary?.rate ?? null,
    failed: perNode.reduce((s, n) => s + n.failed, 0),
    processors,
    perNode: perNode.sort((a, b) => b.count - a.count),
    usedBy: usedBy.sort((a, b) => a.index.localeCompare(b.index)),
    definition: def,
  };
}

// ---------- ILM ----------
export function buildIlmDetail({ policies, status }, { indices }) {
  const byPolicy = new Map();
  for (const i of indices) {
    if (!i.ilm) continue;
    const arr = byPolicy.get(i.ilm.policy) ?? [];
    arr.push(i);
    byPolicy.set(i.ilm.policy, arr);
  }
  const list = Object.entries(policies ?? {})
    .map(([name, v]) => {
      const phases = v.policy?.phases ?? {};
      const sum = summarizePolicy(phases);
      const members = byPolicy.get(name) ?? [];
      const steps = {};
      for (const i of members) {
        const k = `${i.ilm.phase} / ${i.ilm.action} / ${i.ilm.step}`;
        steps[k] = (steps[k] ?? 0) + 1;
      }
      return {
        name,
        managed: Boolean(v.policy?._meta?.managed),
        describe: describePolicy(sum),
        phases: ['hot', 'warm', 'cold', 'frozen', 'delete']
          .filter((p) => phases[p])
          .map((p) => ({ name: p, minAge: phases[p].min_age ?? '0ms', actions: Object.entries(phases[p].actions ?? {}).map(([a, cfg]) => ({ name: a, cfg })) })),
        dataStreams: v.in_use_by?.data_streams ?? [],
        templates: v.in_use_by?.composable_templates ?? [],
        indexCount: members.length,
        steps: Object.entries(steps)
          .map(([k, n]) => ({ step: k, count: n }))
          .sort((a, b) => b.count - a.count),
        indices: members
          .map((i) => ({ name: i.name, phase: i.ilm.phase, action: i.ilm.action, step: i.ilm.step, ageMs: i.ilm.ageMs, inStepMs: i.ilm.inStepMs, stuck: i.ilm.stuck, retries: i.ilm.retries, error: i.ilm.error, deletesInMs: i.deletesInMs, bytes: i.storeBytes }))
          .sort((a, b) => Number(Boolean(b.error || b.stuck)) - Number(Boolean(a.error || a.stuck)) || (b.ageMs ?? 0) - (a.ageMs ?? 0)),
        definition: phases,
      };
    })
    // Policies actually used first, then Elastic's built-in ones.
    .sort((a, b) => b.indexCount - a.indexCount || a.name.localeCompare(b.name));
  return { status: status?.operation_mode ?? null, policies: list };
}

// ---------- data stream ----------
// Mostly model data (backing indices, ILM, forecast) plus the write index's
// settings + mapping, which are the only extra ES calls.
export function buildDataStreamDetail({ rawDs, ds, indices, policies, writeSettings, writeMapping }, { now }) {
  const byName = new Map(indices.map((i) => [i.name, i]));
  const managedBy = new Map((rawDs?.indices ?? []).map((i) => [i.index_name, i.managed_by ?? null]));
  const backing = (ds.backingIndices ?? []).map((name) => {
    const i = byName.get(name);
    return {
      name,
      exists: Boolean(i),
      generation: Number(/-(\d{6})$/.exec(name)?.[1] ?? 0) || null,
      tiers: i?.tiers ?? [],
      phase: i?.ilm?.phase ?? null,
      step: i?.ilm?.step ?? null,
      stuck: i?.ilm?.stuck ?? null,
      error: i?.ilm?.error ?? null,
      ageMs: i?.ilm?.ageMs ?? (i?.createdAt ? now - i.createdAt : null),
      createdAt: i?.createdAt ?? null,
      deletesInMs: i?.deletesInMs ?? null,
      docs: i?.docs ?? 0,
      bytes: i?.storeBytes ?? 0,
      priBytes: i?.priBytes ?? 0,
      pri: i?.pri ?? null,
      rep: i?.rep ?? null,
      maxShardBytes: i?.maxShardBytes ?? null,
      rate: i?.rate ?? null,
      managedBy: managedBy.get(name) ?? i?.managedBy ?? null,
      isWrite: name === ds.writeIndex,
    };
  });

  const sum = ds.ilmPolicy && policies?.[ds.ilmPolicy] ? summarizePolicy(policies[ds.ilmPolicy].policy?.phases) : null;
  const write = backing.find((b) => b.isWrite) ?? null;

  // Next rollover: whichever condition is reached first at the current rate.
  let rollover = null;
  if (sum?.rollover && write) {
    const ageMs = write.createdAt ? now - write.createdAt : null;
    const byAge = sum.rollover.maxAgeMs && ageMs != null ? { limit: sum.rollover.maxAgeMs, current: ageMs, pct: (ageMs / sum.rollover.maxAgeMs) * 100, etaMs: Math.max(0, sum.rollover.maxAgeMs - ageMs) } : null;
    let bySize = null;
    if (sum.rollover.maxPrimaryShardBytes && write.maxShardBytes != null) {
      const perShardBytesPerSec = write.rate && write.docs && write.pri ? (write.rate * (write.priBytes / write.docs)) / write.pri : 0;
      const left = Math.max(0, sum.rollover.maxPrimaryShardBytes - write.maxShardBytes);
      bySize = {
        limit: sum.rollover.maxPrimaryShardBytes,
        current: write.maxShardBytes,
        pct: (write.maxShardBytes / sum.rollover.maxPrimaryShardBytes) * 100,
        etaMs: perShardBytesPerSec > 0 ? (left / perShardBytesPerSec) * 1000 : null,
      };
    }
    const candidates = [byAge && { by: 'age', eta: byAge.etaMs }, bySize?.etaMs != null && { by: 'size', eta: bySize.etaMs }].filter(Boolean);
    const next = candidates.sort((a, b) => a.eta - b.eta)[0] ?? null;
    rollover = { byAge, bySize, next, emptyBlocks: write.docs === 0 };
  }

  const st = Object.values(writeSettings ?? {})[0]?.settings ?? {};
  const mp = Object.values(writeMapping ?? {})[0]?.mappings ?? null;
  const fields = mp ? countMappingFields(mp) : null;
  const limit = Number(st['index.mapping.total_fields.limit']) || 1000;

  return {
    name: ds.name,
    status: ds.status,
    hidden: ds.hidden,
    system: ds.system,
    template: ds.template,
    generation: ds.generation,
    writeIndex: ds.writeIndex,
    ilmPolicy: ds.ilmPolicy,
    policyText: sum ? describePolicy(sum) : null,
    managedBy: ds.managedBy,
    retention: ds.retention,
    deleteAfterMs: sum?.deleteAfterMs ?? (ds.retention ? parseDurationLoose(ds.retention) : null),
    phases: sum ? sum.phases.map((p) => ({ name: p.name, minAgeMs: p.minAgeMs })) : [],
    lastWriteAgoMs: ds.lastWriteAgoMs,
    maxTimestamp: ds.maxTimestamp,
    rate: ds.rate,
    storeBytes: ds.storeBytes,
    forecast: ds.forecast ?? null,
    failureStore: { enabled: Boolean(rawDs?.failure_store?.enabled), indices: (rawDs?.failure_store?.indices ?? []).length },
    timestampField: rawDs?.timestamp_field?.name ?? '@timestamp',
    indexMode: rawDs?.index_mode ?? null,
    rollover,
    backing,
    write: {
      shards: Number(st['index.number_of_shards']) || null,
      replicas: st['index.number_of_replicas'] != null ? Number(st['index.number_of_replicas']) : null,
      refreshInterval: st['index.refresh_interval'] ?? '1s (default)',
      codec: st['index.codec'] ?? 'default',
      defaultPipeline: st['index.default_pipeline'] ?? null,
      finalPipeline: st['index.final_pipeline'] ?? null,
      tierPreference: st['index.routing.allocation.include._tier_preference'] ?? null,
      fields,
      fieldLimit: limit,
      dynamic: mp?.dynamic ?? 'true',
    },
  };
}

function parseDurationLoose(s) {
  const m = /^(\d+(?:\.\d+)?)(ms|s|m|h|d)$/.exec(String(s ?? ''));
  return m ? Number(m[1]) * { ms: 1, s: 1e3, m: 6e4, h: 36e5, d: 864e5 }[m[2]] : null;
}
