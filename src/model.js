// Pure functions: raw ES responses (+ rates from history.js) → the JSON the
// page renders. No I/O here, so everything is unit-testable on fixtures.

import { mergeSmExplain } from './opensearch.js';
import { buildForecast, describePolicy, summarizePolicy } from './forecast.js';
import { buildIngest } from './ingest.js';
import { buildNotStarted, busiestShards } from './shards.js';

const GB = 1024 ** 3;

// ---------- small helpers ----------

// Node attributes that hold a tier where roles don't: OpenSearch, and
// Elasticsearch before 7.10 (hot/warm "box_type" setups).
const TIER_ATTRS = ['data', 'temp', 'box_type', 'tier', 'node_type', 'type'];
const TIER_VALUES = new Set(['hot', 'warm', 'cold', 'frozen', 'content']);
const TIER_ROLES = ['data_hot', 'data_warm', 'data_cold', 'data_frozen', 'data_content'];

// The attribute that splits data nodes into tiers, or null when roles already
// do (or no attribute looks like one). Every data node must carry it with a
// tier-like value, so e.g. a zone attribute ("box: zone1") is never mistaken.
export function tierAttribute(nodes) {
  const data = nodes.filter((n) => (n.roles ?? []).some((r) => r.startsWith('data')));
  if (!data.length || data.some((n) => n.roles.some((r) => TIER_ROLES.includes(r)))) return null;
  return TIER_ATTRS.find((k) => data.every((n) => TIER_VALUES.has(String(n.attributes?.[k] ?? '').toLowerCase()))) ?? null;
}

export function tierOf(roles = [], attributes = {}, tierAttr = null) {
  if (tierAttr && roles.some((r) => r.startsWith('data'))) {
    const v = String(attributes?.[tierAttr] ?? '').toLowerCase();
    if (TIER_VALUES.has(v)) return v;
  }
  if (roles.includes('data_hot') || roles.includes('data')) return 'hot';
  if (roles.includes('data_warm')) return 'warm';
  if (roles.includes('data_cold')) return 'cold';
  if (roles.includes('data_frozen')) return 'frozen';
  if (roles.includes('data_content')) return 'content';
  if (roles.includes('master')) return 'master';
  return 'coordinating';
}
export const TIER_ORDER = ['master', 'hot', 'content', 'warm', 'cold', 'frozen', 'coordinating'];

// "1.2gb" / "500mb" / "100GB" → bytes; null if it isn't a byte size.
export function parseBytes(str) {
  const m = /^\s*([\d.]+)\s*(b|kb|mb|gb|tb|pb)?\s*$/i.exec(String(str ?? ''));
  if (!m) return null;
  const mult = { b: 1, kb: 1024, mb: 1024 ** 2, gb: GB, tb: 1024 ** 4, pb: 1024 ** 5 }[(m[2] || 'b').toLowerCase()];
  return Number(m[1]) * mult;
}

// The used-% at which a disk watermark kicks in on a disk of `total` bytes.
// Percentage watermarks are capped by max_headroom: ES requires
// min(total × (100 − pct)%, headroom) free, so on big disks the effective
// threshold is much higher than the nominal percent (85% → ~98.6% on 14 TB).
// Absolute watermarks ("50gb") mean that much free space.
export function watermarkUsedPercent(value, headroom, total) {
  if (value == null || !total) return null;
  const s = String(value).trim();
  if (s.endsWith('%')) {
    const pct = Number(s.slice(0, -1));
    let free = (total * (100 - pct)) / 100;
    const h = parseBytes(headroom);
    if (h != null && h >= 0) free = Math.min(free, h);
    return 100 - (free / total) * 100;
  }
  const ratio = Number(s);
  if (!Number.isNaN(ratio) && ratio <= 1) return ratio * 100;
  const bytes = parseBytes(s);
  return bytes == null ? null : 100 - (bytes / total) * 100;
}

function readWatermarks(settings) {
  const pick = (scope) => settings?.[scope]?.cluster?.routing?.allocation?.disk?.watermark ?? {};
  // persistent > transient? ES precedence is transient > persistent > defaults.
  const merged = { ...pick('defaults'), ...pick('persistent'), ...pick('transient') };
  const flat = {};
  // Keys may arrive nested ({flood_stage: {...}}) or dotted ("flood_stage.max_headroom").
  (function walk(obj, prefix) {
    for (const [k, v] of Object.entries(obj)) {
      const key = prefix ? `${prefix}.${k}` : k;
      if (v && typeof v === 'object') walk(v, key);
      else flat[key] = v;
    }
  })(merged, '');
  return {
    low: flat.low ?? '85%',
    lowHeadroom: flat['low.max_headroom'],
    high: flat.high ?? '90%',
    highHeadroom: flat['high.max_headroom'],
    flood: flat.flood_stage ?? '95%',
    floodHeadroom: flat['flood_stage.max_headroom'],
    // Dedicated frozen nodes ignore low/high; only this one applies to them.
    floodFrozen: flat['flood_stage.frozen'] ?? '95%',
    floodFrozenHeadroom: flat['flood_stage.frozen.max_headroom'] ?? '20GB',
  };
}

function maxShardsPerNode(settings) {
  const v = settings?.persistent?.cluster?.max_shards_per_node ?? settings?.defaults?.cluster?.max_shards_per_node;
  return v == null ? 1000 : Number(v);
}

// logs-foo-2026.11.18-000012 → logs-foo; .ds-x-2026.11.18-000001 → x
export function familyOf(name) {
  return name
    .replace(/^\.ds-/, '')
    .replace(/-\d{4}\.\d{2}\.\d{2}-\d{6}$/, '')
    .replace(/[-_.]\d{4}[-.]\d{2}([-.]\d{2})?$/, '')
    .replace(/-\d{6}$/, '');
}

// A shard copy's size: `dataset` is the full size, also for a searchable
// snapshot on frozen where `store` is only ~0 of local files.
const shardSize = (s) => Math.max(num(s.store), num(s.dataset));

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

// ---------- main builder ----------

export function buildModel(raw, ctx) {
  const { now, config, nodeRates = {}, nodeAverages = {}, nodeEvents = {}, indexRates = {}, missingNodes = [], sourceErrors = {} } = ctx;
  const { forecastRates = null, indexOps = {}, pipelineRates = null, shardRates = null } = ctx;
  const policies = raw.ilmPolicies ?? null;
  const policySummaries = new Map(Object.entries(policies ?? {}).map(([k, v]) => [k, summarizePolicy(v.policy?.phases)]));
  const issues = [];
  const issue = (severity, title, detail, extra = {}) => issues.push({ severity, title, detail, ...extra });

  const health = raw.health ?? {};
  const statsNodes = raw.nodesStats?.nodes ?? {};
  const catNodes = raw.catNodes ?? [];
  const catById = new Map(catNodes.map((n) => [n.id, n]));
  const wm = readWatermarks(raw.settings);
  const shardLimit = maxShardsPerNode(raw.settings);

  // ---- shards ----
  const shards = Array.isArray(raw.shards) ? raw.shards : [];
  const shardsByNode = new Map();
  const shardStates = { STARTED: 0, RELOCATING: 0, INITIALIZING: 0, UNASSIGNED: 0 };
  const indexNodes = new Map(); // index → Set(node names)
  const indexMaxShard = new Map();
  for (const s of shards) {
    shardStates[s.state] = (shardStates[s.state] ?? 0) + 1;
    if (s.node) {
      // RELOCATING shows "src -> 1.2.3.4 id dst"; count it on the source.
      const node = String(s.node).split(' -> ')[0].trim();
      const e = shardsByNode.get(node) ?? { primaries: 0, replicas: 0, bytes: 0, dataset: 0 };
      if (s.prirep === 'p') e.primaries++;
      else e.replicas++;
      e.bytes += num(s.store);
      // Searchable snapshots: `dataset` is the full shard size in the
      // repository; on a frozen node `store` is ~0 (only cache is local).
      e.dataset += num(s.dataset);
      shardsByNode.set(node, e);
      if (!indexNodes.has(s.index)) indexNodes.set(s.index, new Set());
      indexNodes.get(s.index).add(node);
    }
    if (s.prirep === 'p') indexMaxShard.set(s.index, Math.max(indexMaxShard.get(s.index) ?? 0, shardSize(s)));
  }

  // ---- nodes ----
  const tierAttr = tierAttribute(Object.values(statsNodes));
  const nodes = Object.entries(statsNodes).map(([id, n]) => {
    const cat = catById.get(id) ?? {};
    const total = n.fs?.total?.total_in_bytes ?? 0;
    const avail = n.fs?.total?.available_in_bytes ?? 0;
    const usedPct = total ? ((total - avail) / total) * 100 : null;
    const tier = tierOf(n.roles, n.attributes, tierAttr);
    const sh = shardsByNode.get(n.name) ?? { primaries: 0, replicas: 0, bytes: 0, dataset: 0 };
    // A dedicated frozen node: its disk is the searchable-snapshot shared
    // cache, pre-allocated up front (~90% on Elastic Cloud), not index data.
    const dataRoles = (n.roles ?? []).filter((x) => x.startsWith('data'));
    const cacheOnly = dataRoles.length > 0 && dataRoles.every((x) => x === 'data_frozen');
    const r = nodeRates[id] ?? {};
    const avgs = nodeAverages[id] ?? {};
    const ev = nodeEvents[id] ?? {};
    const breakersTripped = Object.values(n.breakers ?? {}).reduce((s, b) => s + (b.tripped ?? 0), 0);
    const isData = (n.roles ?? []).some((x) => x.startsWith('data'));
    return {
      id,
      name: n.name,
      shortName: shortNodeName(n.name),
      tier,
      roles: n.roles ?? [],
      roleLetters: cat['node.role'] ?? '',
      isMaster: cat.master === '*',
      masterEligible: (n.roles ?? []).includes('master'),
      isData,
      version: cat.version ?? null,
      host: n.host ?? null,
      k8sNode: n.attributes?.k8s_node_name ?? null,
      zone: n.attributes?.zone ?? n.attributes?.k8s_node_name ?? null,
      cpu: n.os?.cpu?.percent ?? null,
      load1: n.os?.cpu?.load_average?.['1m'] ?? null,
      heapPct: n.jvm?.mem?.heap_used_percent ?? null,
      heapMax: n.jvm?.mem?.heap_max_in_bytes ?? null,
      // Old gen as a share of heap — what is left after GC ("memory pressure").
      memoryPressure: (() => {
        const o = n.jvm?.mem?.pools?.old;
        const max = o?.max_in_bytes || n.jvm?.mem?.heap_max_in_bytes;
        return o?.used_in_bytes != null && max ? (o.used_in_bytes / max) * 100 : null;
      })(),
      ramPct: n.os?.mem?.used_percent ?? null,
      ramTotal: n.os?.mem?.total_in_bytes ?? null,
      disk: {
        total,
        available: avail,
        usedPct,
        cache: cacheOnly,
        low: cacheOnly ? null : watermarkUsedPercent(wm.low, wm.lowHeadroom, total),
        high: cacheOnly ? null : watermarkUsedPercent(wm.high, wm.highHeadroom, total),
        flood: cacheOnly ? watermarkUsedPercent(wm.floodFrozen, wm.floodFrozenHeadroom, total) : watermarkUsedPercent(wm.flood, wm.floodHeadroom, total),
      },
      // Bytes of the searchable snapshots mounted here (lives in the repository).
      snapshotBytes: cacheOnly ? sh.dataset : 0,
      docs: n.indices?.docs?.count ?? 0,
      storeBytes: n.indices?.store?.size_in_bytes ?? 0,
      segments: n.indices?.segments?.count ?? 0,
      mergesCurrent: n.indices?.merges?.current ?? 0,
      queryCurrent: n.indices?.search?.query_current ?? 0,
      shards: { primaries: sh.primaries, replicas: sh.replicas, total: sh.primaries + sh.replicas, bytes: sh.bytes },
      uptimeMs: n.jvm?.uptime_in_millis ?? null,
      gc: {
        oldCount: n.jvm?.gc?.collectors?.old?.collection_count ?? 0,
        youngCount: n.jvm?.gc?.collectors?.young?.collection_count ?? 0,
        youngMsPerSec: r.gcYoungMsPerSec ?? null,
      },
      threadPool: {
        write: n.thread_pool?.write ?? {},
        search: n.thread_pool?.search ?? {},
      },
      breakersTripped,
      rates: {
        index: r.indexRate ?? null,
        search: r.searchRate ?? null,
        indexLatency: r.indexLatency ?? null,
        queryLatency: r.queryLatency ?? null,
      },
      recent: { heapAvg: avgs.heap ?? null, cpuAvg: avgs.cpu ?? null, pressureAvg: avgs.pressure ?? null, ...ev },
    };
  });
  nodes.sort((a, b) => TIER_ORDER.indexOf(a.tier) - TIER_ORDER.indexOf(b.tier) || a.name.localeCompare(b.name));
  const nodeTier = new Map(nodes.map((n) => [n.name, n.tier]));

  // ---- data streams ----
  const dsStats = new Map((raw.dataStreamStats?.data_streams ?? []).map((d) => [d.data_stream, d]));
  const backingOf = new Map(); // index → { ds, managedBy }
  const ilm = raw.ilm?.indices ?? {};
  const dataStreams = (raw.dataStreams?.data_streams ?? []).map((d) => {
    // OpenSearch doesn't name the policy on the stream; its write index's ISM policy does.
    const ilmPolicy = d.ilm_policy ?? ilm[d.indices?.at(-1)?.index_name]?.policy ?? null;
    for (const i of d.indices ?? []) backingOf.set(i.index_name, { ds: d.name, managedBy: i.managed_by ?? null, hidden: d.hidden });
    const st = dsStats.get(d.name) ?? {};
    const backing = (d.indices ?? []).map((i) => i.index_name);
    const maxTs = st.maximum_timestamp || null;
    return {
      name: d.name,
      status: String(d.status ?? '').toLowerCase(),
      template: d.template ?? null,
      ilmPolicy,
      managedBy: d.next_generation_managed_by ?? null,
      retention: d.lifecycle?.effective_retention ?? d.lifecycle?.data_retention ?? null,
      generation: d.generation ?? null,
      backingCount: backing.length,
      writeIndex: backing.at(-1) ?? null,
      storeBytes: st.store_size_bytes ?? null,
      maxTimestamp: maxTs,
      lastWriteAgoMs: maxTs ? now - maxTs : null,
      rate: backing.reduce((s, i) => s + (indexRates[i] ?? 0), 0),
      hidden: Boolean(d.hidden),
      system: Boolean(d.system),
      failureStore: Boolean(d.failure_store?.enabled),
      backingIndices: backing,
      policyText: ilmPolicy && policySummaries.has(ilmPolicy) ? describePolicy(policySummaries.get(ilmPolicy)) : null,
    };
  });
  const dsByName = new Map(dataStreams.map((d) => [d.name, d]));

  // ---- indices ----
  const indices = (Array.isArray(raw.indices) ? raw.indices : []).map((i) => {
    const name = i.index;
    const back = backingOf.get(name);
    const ex = ilm[name];
    const base = name.replace(/^\.ds-/, '');
    const tiers = [...new Set([...(indexNodes.get(name) ?? [])].map((n) => nodeTier.get(n)).filter(Boolean))];
    tiers.sort((a, b) => TIER_ORDER.indexOf(a) - TIER_ORDER.indexOf(b));
    let managedBy = back?.managedBy ?? (ex?.managed ? 'Index Lifecycle Management' : 'Unmanaged');
    if (managedBy === 'Index Lifecycle Management') managedBy = 'ILM';
    if (managedBy === 'Data stream lifecycle') managedBy = 'DSL';
    return {
      name,
      health: i.health ?? null,
      status: i.status ?? null,
      pri: num(i.pri),
      rep: num(i.rep),
      docs: num(i['docs.count']),
      storeBytes: num(i['store.size']),
      priBytes: num(i['pri.store.size']),
      // dataset.size = full size; equals store.size except for a partially
      // mounted searchable snapshot (frozen), where only cache is local.
      datasetBytes: num(i['dataset.size']),
      partial: num(i['dataset.size']) > 0 && num(i['store.size']) < num(i['dataset.size']) / 2,
      sizeBytes: Math.max(num(i['store.size']), num(i['dataset.size'])),
      createdAt: i['creation.date'] ? Number(i['creation.date']) : null,
      dataStream: back?.ds ?? null,
      isWriteIndex: back ? dsByName.get(back.ds)?.writeIndex === name : false,
      family: back?.ds ?? familyOf(name),
      // A .ds- index that no data stream claims: left over from a deleted /
      // renamed stream or a restore, and nothing will ever roll it over.
      orphan: !back && name.startsWith('.ds-'),
      system: base.startsWith('.') || Boolean(back?.hidden && back.ds.startsWith('.')),
      tiers,
      managedBy,
      ilm: ex?.managed
        ? {
            policy: ex.policy ?? null,
            phase: ex.phase ?? null,
            action: ex.action ?? null,
            step: ex.step ?? null,
            ageMs: ex.lifecycle_date_millis ? now - ex.lifecycle_date_millis : null,
            inStepMs: ex.step_time_millis ? now - ex.step_time_millis : null,
            retries: ex.failed_step_retry_count ?? 0,
            stuck: ilmStuck(ex, policySummaries.get(ex.policy), now, config.ilmStuckHours ?? 24, num(i['docs.count'])),
            error: ex.step === 'ERROR' ? { failedStep: ex.failed_step ?? null, reason: ex.step_info?.reason ?? ex.step_info?.type ?? null, retryable: ex.is_auto_retryable_error ?? null } : null,
          }
        : null,
      rate: indexRates[name] ?? null,
      maxShardBytes: indexMaxShard.get(name) ?? null,
      // ILM delete phase min_age is measured from the lifecycle date (rollover).
      deletesInMs: (() => {
        const sum = ex?.managed ? policySummaries.get(ex.policy) : null;
        if (!sum || sum.deleteAfterMs == null || !ex.lifecycle_date_millis) return null;
        return sum.deleteAfterMs - (now - ex.lifecycle_date_millis);
      })(),
      ops: indexOps[name]
        ? {
            index: indexOps[name].index,
            search: indexOps[name].query,
            indexLatency: indexOps[name].indexDelta ? indexOps[name].indexTimeDelta / indexOps[name].indexDelta : null,
            queryLatency: indexOps[name].queryDelta ? indexOps[name].queryTimeDelta / indexOps[name].queryDelta : null,
          }
        : null,
    };
  });

  // Data streams: add what their partially mounted (frozen) backing indices hold in snapshots.
  const idxByName = new Map(indices.map((i) => [i.name, i]));
  for (const d of dataStreams) {
    d.snapshotBytes = d.backingIndices.reduce((s, b) => s + (idxByName.get(b)?.partial ? idxByName.get(b).datasetBytes : 0), 0);
    d.sizeBytes = (d.storeBytes ?? 0) + d.snapshotBytes;
  }

  // ---- families (treemap) ----
  const famMap = new Map();
  const shardBytesByIndexTier = new Map();
  for (const s of shards) {
    if (!s.node) continue;
    const t = nodeTier.get(String(s.node).split(' -> ')[0].trim()) ?? 'unknown';
    const k = `${s.index}|${t}`;
    shardBytesByIndexTier.set(k, (shardBytesByIndexTier.get(k) ?? 0) + num(s.store));
  }
  for (const i of indices) {
    const f = famMap.get(i.family) ?? { name: i.family, bytes: 0, docs: 0, indices: 0, rate: 0, system: i.system, orphan: false, tiers: {} };
    f.bytes += i.storeBytes;
    f.docs += i.docs;
    f.indices++;
    f.rate += i.rate ?? 0;
    f.system &&= i.system;
    f.orphan ||= i.orphan;
    for (const t of i.tiers) f.tiers[t] = (f.tiers[t] ?? 0) + (shardBytesByIndexTier.get(`${i.name}|${t}`) ?? 0);
    famMap.set(i.family, f);
  }
  const families = [...famMap.values()].sort((a, b) => b.bytes - a.bytes);

  // ---- tiers ----
  const tierMap = new Map();
  for (const n of nodes) {
    const t = tierMap.get(n.tier) ?? { name: n.tier, nodes: 0, diskTotal: 0, diskAvailable: 0, cache: true, storeBytes: 0, snapshotBytes: 0, shards: 0, docs: 0, indexRate: 0, searchRate: 0, heap: [], cpu: [] };
    t.nodes++;
    t.diskTotal += n.disk.total;
    t.diskAvailable += n.disk.available;
    t.storeBytes += n.storeBytes;
    t.snapshotBytes += n.snapshotBytes;
    t.cache &&= n.disk.cache;
    t.shards += n.shards.total;
    t.docs += n.docs;
    t.indexRate += n.rates.index ?? 0;
    t.searchRate += n.rates.search ?? 0;
    t.heap.push(n.heapPct);
    t.cpu.push(n.cpu);
    tierMap.set(n.tier, t);
  }
  const tiers = [...tierMap.values()]
    .map((t) => ({ ...t, heap: mean(t.heap), cpu: mean(t.cpu) }))
    .sort((a, b) => TIER_ORDER.indexOf(a.name) - TIER_ORDER.indexOf(b.name));

  // ---- shard summary ----
  const BUCKETS = [
    { label: '< 10 MB', max: 10 * 1024 ** 2 },
    { label: '10–100 MB', max: 100 * 1024 ** 2 },
    { label: '0.1–1 GB', max: GB },
    { label: '1–10 GB', max: 10 * GB },
    { label: '10–50 GB', max: 50 * GB },
    { label: '> 50 GB', max: Infinity },
  ];
  const cacheNodes = new Set(nodes.filter((n) => n.disk.cache).map((n) => n.name));
  const histogram = BUCKETS.map((b) => ({ label: b.label, count: 0 }));
  const primaries = shards.filter((s) => s.prirep === 'p' && s.state !== 'UNASSIGNED');
  for (const s of primaries) {
    const b = BUCKETS.findIndex((x) => shardSize(s) < x.max);
    histogram[b].count++;
  }
  const largeShards = primaries
    // Frozen copies recover from the snapshot on demand, so size doesn't slow them down.
    .filter((s) => shardSize(s) > config.shardLargeGb * GB && !cacheNodes.has(String(s.node).split(' -> ')[0].trim()))
    .map((s) => ({ index: s.index, shard: s.shard, bytes: shardSize(s), node: s.node }))
    .sort((a, b) => b.bytes - a.bytes);
  const smallShards = primaries.filter((s) => shardSize(s) < config.shardSmallMb * 1024 ** 2).length;
  const unassigned = shards
    .filter((s) => s.state === 'UNASSIGNED')
    .map((s) => ({ index: s.index, shard: s.shard, prirep: s.prirep, reason: s['unassigned.reason'], for: s['unassigned.for'] }));
  const notStarted = buildNotStarted(shards, raw.recovery, now);

  // ---- ingest pipelines (summed over nodes) ----
  const pipeAgg = {};
  for (const n of Object.values(statsNodes)) {
    for (const [name, pl] of Object.entries(n.ingest?.pipelines ?? {})) {
      const a = (pipeAgg[name] ??= { name, count: 0, timeMs: 0, failed: 0, current: 0 });
      a.count += pl.count ?? 0;
      a.timeMs += pl.time_in_millis ?? 0;
      a.failed += pl.failed ?? 0;
      a.current += pl.current ?? 0;
    }
  }
  const pipelines = Object.values(pipeAgg)
    .map((a) => {
      const sh = pipelineRates?.short?.[a.name];
      return {
        ...a,
        rate: sh?.count ?? null,
        msPerDoc: sh?.countDelta ? sh.timeDelta / sh.countDelta : a.count ? a.timeMs / a.count : null,
        failedRecent: pipelineRates?.failed15m?.[a.name]?.failedDelta ?? 0,
        failedRatio: a.count ? a.failed / a.count : 0,
      };
    })
    .sort((a, b) => (b.rate ?? 0) - (a.rate ?? 0) || b.count - a.count);

  // ---- busiest indices ----
  const opsRows = indices.filter((i) => i.ops);
  const topIndexing = opsRows.filter((i) => i.ops.index > 0).sort((a, b) => b.ops.index - a.ops.index).slice(0, 8).map((i) => ({ name: i.name, dataStream: i.dataStream, tiers: i.tiers, rate: i.ops.index, latency: i.ops.indexLatency }));
  const topSearch = opsRows.filter((i) => i.ops.search > 0).sort((a, b) => b.ops.search - a.ops.search).slice(0, 8).map((i) => ({ name: i.name, dataStream: i.dataStream, tiers: i.tiers, rate: i.ops.search, latency: i.ops.queryLatency }));

  // ---- capacity forecast ----
  const forecast = forecastRates ? buildForecast({ dataStreams, indices, nodes, policies, rates: forecastRates, now }) : null;
  if (forecast) for (const d of dataStreams) Object.assign(d, { forecast: forecast.streams[d.name] ?? null });

  // ---- issues: Elasticsearch's own health report first ----
  const indicators = Object.entries(raw.healthReport?.indicators ?? {}).map(([name, v]) => ({
    name,
    status: v.status,
    symptom: v.symptom,
    impacts: (v.impacts ?? []).map((i) => i.description),
    diagnosis: (v.diagnosis ?? []).map((d) => ({ cause: d.cause, action: d.action, affected: d.affected_resources })),
  }));
  for (const ind of indicators) {
    if (ind.status === 'green' || ind.status === 'unknown') continue;
    const sev = ind.status === 'red' ? 'critical' : 'warning';
    const d = ind.diagnosis[0];
    issue(sev, `Health: ${ind.name.replace(/_/g, ' ')}`, ind.symptom, {
      source: 'health_report',
      hint: d ? `${d.cause} → ${d.action}` : ind.impacts[0] ?? null,
    });
  }
  if (!raw.healthReport && health.status && health.status !== 'green') {
    issue(health.status === 'red' ? 'critical' : 'warning', `Cluster is ${health.status}`, `${health.unassigned_shards} unassigned shards (${health.unassigned_primary_shards ?? '?'} primary)`, { source: 'health' });
  }

  // ---- issues the health report doesn't (or doesn't loudly) cover ----
  for (const m of missingNodes) {
    issue('critical', `Node left: ${shortNodeName(m.name)}`, `Last seen ${Math.round((now - m.lastSeen) / 60000)} min ago`, { source: 'nodes', node: m.name });
  }

  const repo = raw.healthReport?.indicators?.repository_integrity;
  const slmRaw = raw.smExplain ? mergeSmExplain(structuredClone(raw.slm ?? {}), raw.smExplain) : raw.slm;
  const slmPolicies = slmRaw && typeof slmRaw === 'object' ? Object.entries(slmRaw) : null;
  const noRepos = repo && (/no snapshot repositories/i.test(repo.symptom ?? '') || repo.details?.total_repositories === 0);
  if (noRepos) {
    issue('warning', 'No snapshot repository — no backups', 'Nothing is snapshotted; losing the cluster means losing the data. Configure a repository and an SLM policy.', { source: 'snapshots' });
  } else if (slmPolicies && slmPolicies.length === 0) {
    issue(
      'warning',
      'No snapshot policy',
      raw.healthReport ? 'A snapshot repository exists but no snapshot lifecycle policy runs against it.' : 'No snapshot policy runs, so nothing is backed up automatically.',
      { source: 'snapshots' },
    );
  }
  const slm = (slmPolicies ?? []).map(([id, p]) => ({
    id,
    repository: p.policy?.repository ?? null,
    schedule: p.policy?.schedule ?? null,
    lastSuccess: p.last_success?.time ?? null,
    lastFailure: p.last_failure?.time ?? null,
    lastFailureReason: p.last_failure?.details ?? null,
    nextRun: p.next_execution_millis ?? null,
    inProgress: Boolean(p.in_progress),
  }));
  for (const p of slm) {
    if (p.lastFailure && (!p.lastSuccess || p.lastFailure > p.lastSuccess)) {
      issue('critical', `Snapshot policy failing: ${p.id}`, truncate(p.lastFailureReason, 200), { source: 'snapshots' });
    }
  }

  for (const n of nodes) {
    const d = n.disk;
    if (d.usedPct != null && d.total) {
      const used = `${d.usedPct.toFixed(1)}% used, ${fmtGb(d.available)} free`;
      if (d.cache) {
        if (d.flood != null && d.usedPct >= d.flood) issue('critical', `Frozen flood stage on ${n.shortName}`, `${used} — above the frozen flood stage; the shared cache normally stays below it`, { source: 'disk', node: n.name });
      } else if (d.flood != null && d.usedPct >= d.flood) issue('critical', `Disk flood stage on ${n.shortName}`, `${used} — indices on it are read-only`, { source: 'disk', node: n.name });
      else if (d.high != null && d.usedPct >= d.high) issue('critical', `Disk high watermark on ${n.shortName}`, `${used} — shards are being moved off`, { source: 'disk', node: n.name });
      else if (d.low != null && d.usedPct >= d.low) issue('warning', `Disk low watermark on ${n.shortName}`, `${used} — no new shards allocated here`, { source: 'disk', node: n.name });
    }
    const mp = n.recent.pressureAvg ?? null;
    if (mp != null && mp >= (config.memoryPressureWarnPercent ?? 75)) issue('warning', `High memory pressure on ${n.shortName}`, `Old gen ${Math.round(mp)}% of heap on average over 5 min — little room left after GC`, { source: 'jvm', node: n.name });
    const heap = n.recent.heapAvg ?? null;
    if (heap != null && heap >= config.heapWarnPercent) issue('warning', `High JVM heap on ${n.shortName}`, `${Math.round(heap)}% average over 5 min`, { source: 'jvm', node: n.name });
    const cpu = n.recent.cpuAvg ?? null;
    if (cpu != null && cpu >= config.cpuWarnPercent) issue('warning', `High CPU on ${n.shortName}`, `${Math.round(cpu)}% average over 5 min`, { source: 'cpu', node: n.name });
    if (n.recent.writeRejected > 0 || n.recent.searchRejected > 0) {
      const parts = [];
      if (n.recent.writeRejected) parts.push(`${n.recent.writeRejected} write`);
      if (n.recent.searchRejected) parts.push(`${n.recent.searchRejected} search`);
      issue('warning', `Thread pool rejections on ${n.shortName}`, `${parts.join(', ')} rejected in the last 15 min — the node can't keep up`, { source: 'threadpool', node: n.name });
    }
    if (n.recent.breakersTripped > 0) issue('warning', `Circuit breaker tripped on ${n.shortName}`, `${n.recent.breakersTripped}× in the last 15 min — requests were refused to protect the heap`, { source: 'breakers', node: n.name });
    if (n.isData && n.shards.total > shardLimit * 0.8) issue('warning', `Many shards on ${n.shortName}`, `${n.shards.total} of max ${shardLimit} per node`, { source: 'shards', node: n.name });
  }

  const ilmErrors = indices.filter((i) => i.ilm?.error);
  if (ilmErrors.length) {
    const e = ilmErrors[0];
    issue('critical', `ILM error on ${ilmErrors.length} ${plural(ilmErrors.length, 'index', 'indices')}`, `${e.name}: ${e.ilm.error.failedStep ?? ''} — ${truncate(e.ilm.error.reason, 160)}`, { source: 'ilm', indices: ilmErrors.map((i) => i.name) });
  }
  const ilmStuckList = indices.filter((i) => i.ilm?.stuck && !i.ilm.error);
  if (ilmStuckList.length) {
    const e = ilmStuckList[0];
    issue('warning', `ILM not progressing on ${ilmStuckList.length} ${plural(ilmStuckList.length, 'index', 'indices')}`, `${e.name}: ${e.ilm.stuck}`, { source: 'ilm', indices: ilmStuckList.map((i) => i.name) });
  }
  const ilmMode = raw.ilmStatus?.operation_mode;
  if (ilmMode && ilmMode !== 'RUNNING') {
    issue('critical', `ILM is ${ilmMode.toLowerCase()}`, 'No rollovers, tier moves or deletes happen until it is started again (POST _ilm/start)', { source: 'ilm' });
  }

  for (const u of unassigned.slice(0, 1)) {
    const ex = raw.allocationExplain;
    if (ex) issue(u.prirep === 'p' ? 'critical' : 'warning', `Unassigned shard: ${ex.index ?? u.index}[${ex.shard ?? u.shard}]`, truncate(ex.allocate_explanation ?? ex.unassigned_info?.details ?? u.reason, 240), { source: 'allocation' });
  }

  // One copy only: losing the node holding a shard loses that data (and turns the cluster red).
  const noReplica = indices.filter((i) => i.rep === 0 && !i.system && !i.partial && i.storeBytes > GB && i.status === 'open');
  if (noReplica.length && dataNodesCount(statsNodes) > 1) {
    const bytes = noReplica.reduce((s, i) => s + i.storeBytes, 0);
    issue('warning', `${noReplica.length} ${plural(noReplica.length, 'index has', 'indices have')} no replica`, `${fmtGb(bytes)} with a single copy — one node failure loses it: ${noReplica.map((i) => i.name).slice(0, 3).join(', ')}`, { source: 'shards', indices: noReplica.map((i) => i.name) });
  }

  const orphans = indices.filter((i) => i.orphan);
  if (orphans.length) {
    const bytes = orphans.reduce((s, i) => s + i.storeBytes, 0);
    issue('warning', `${orphans.length} orphaned .ds- ${plural(orphans.length, 'index', 'indices')}`, `${fmtGb(bytes)} in backing indices no data stream owns — nothing rolls them over or deletes them`, { source: 'lifecycle', indices: orphans.map((i) => i.name) });
  }
  // A plain index without ILM is deliberately NOT an issue: reference /
  // search indices (e.g. `rt`) are meant to live forever. Only .ds- backing
  // indices that fell out of their data stream (orphans, above) are flagged.
  if (largeShards.length) {
    const s = largeShards[0];
    issue('warning', `${largeShards.length} ${plural(largeShards.length, 'shard', 'shards')} over ${config.shardLargeGb} GB`, `Largest: ${s.index}[${s.shard}] ${fmtGb(s.bytes)} — slow recovery/relocation; roll over earlier (max_primary_shard_size)`, { source: 'shards' });
  }
  if (primaries.length >= 50 && smallShards / primaries.length > 0.5) {
    issue('info', 'Many small shards', `${smallShards} of ${primaries.length} primary shards are under ${config.shardSmallMb >= 1024 ? `${config.shardSmallMb / 1024} GB` : `${config.shardSmallMb} MB`} — each costs heap; consider fewer, larger shards`, { source: 'shards' });
  }

  const quietMs = config.dataStreamQuietMinutes * 60_000;
  for (const d of dataStreams) {
    if (d.hidden || !d.lastWriteAgoMs) continue;
    if (d.lastWriteAgoMs > quietMs && d.lastWriteAgoMs < 86_400_000) {
      issue('info', `Data stream went quiet: ${d.name}`, `No new documents for ${Math.round(d.lastWriteAgoMs / 60000)} min, but it was written to in the last 24h`, { source: 'data_streams' });
    }
    if (d.lastWriteAgoMs < -5 * 60_000) issue('info', `Future timestamps in ${d.name}`, `Newest @timestamp is ${Math.round(-d.lastWriteAgoMs / 60000)} min ahead of now — check the shippers' clocks / time zones`, { source: 'data_streams' });
  }

  for (const pl of pipelines) {
    if (pl.failedRecent > 0) issue('warning', `Ingest pipeline failing: ${pl.name}`, `${pl.failedRecent} documents failed in the last 15 min (${pl.failed} since node start) — they are rejected or go to a failure store`, { source: 'ingest', pipeline: pl.name });
  }
  const { dsPipelines, problems: ingestProblems, ...ingest } = buildIngest(raw, { pipelineAgg: pipelines, dataStreams, indices, nodeRates, config });
  for (const ds of dataStreams) ds.pipeline = dsPipelines.get(ds.name) ?? null;
  for (const p of ingestProblems) issue(p.severity, p.title, p.detail, { source: 'ingest', pipeline: p.pipeline });
  // Need ≥10 min of samples before trusting GB/day.
  if (forecast && forecast.windowSeconds >= 600) {
    for (const t of forecast.tiers) {
      const unb = t.contributors.filter((c) => c.unbounded && c.perDay > 0).map((c) => c.name);
      if (t.daysToLow != null && t.daysToLow < 14) {
        issue(t.daysToLow < 3 ? 'critical' : 'warning', `${t.tier} tier reaches low watermark in ~${Math.max(0, Math.round(t.daysToLow))} days`, `Growing ${fmtGb(t.growthPerDay)}/day${unb.length ? `; never deleted: ${unb.slice(0, 3).join(', ')}` : ''}`, { source: 'forecast' });
      } else if (!t.fits) {
        issue('warning', `${t.tier} tier won't fit its retention`, `Steady state ~${fmtGb(t.projected)} vs ${fmtGb(t.lowCap)} up to the low watermark`, { source: 'forecast' });
      }
    }
  }

  const lic = raw.license?.license;
  if (lic?.expiry_date_in_millis) {
    const days = (lic.expiry_date_in_millis - now) / 86_400_000;
    if (days < config.licenseWarnDays) issue(days < 7 ? 'critical' : 'warning', 'License expiring', `${lic.type} license expires in ${Math.max(0, Math.round(days))} days`, { source: 'license' });
  }

  const SEV = { critical: 0, warning: 1, info: 2 };
  issues.sort((a, b) => SEV[a.severity] - SEV[b.severity]);

  // ---- cluster totals ----
  const cs = raw.clusterStats ?? {};
  const dataNodes = nodes.filter((n) => n.isData);
  const ilmPhases = {};
  for (const i of indices) {
    const k = i.ilm ? `${i.ilm.policy}|${i.ilm.phase}` : null;
    if (k) ilmPhases[k] = (ilmPhases[k] ?? 0) + 1;
  }
  const versions = [...new Set(nodes.map((n) => n.version).filter(Boolean))];

  return {
    cluster: {
      name: health.cluster_name ?? cs.cluster_name ?? raw.nodesStats?.cluster_name ?? 'elasticsearch',
      uuid: cs.cluster_uuid ?? null,
      status: health.status ?? null,
      versions,
      nodes: health.number_of_nodes ?? nodes.length,
      dataNodes: health.number_of_data_nodes ?? dataNodes.length,
      masterNode: nodes.find((n) => n.isMaster)?.name ?? null,
      indices: indices.length,
      dataStreams: dataStreams.length,
      docs: cs.indices?.docs?.count ?? indices.reduce((s, i) => s + i.docs, 0),
      deletedDocs: cs.indices?.docs?.deleted ?? null,
      storeBytes: cs.indices?.store?.size_in_bytes ?? indices.reduce((s, i) => s + i.storeBytes, 0),
      priBytes: indices.reduce((s, i) => s + i.priBytes, 0),
      // Frozen cache disks are pre-filled by design; counting them skews "disk used".
      diskTotal: dataNodes.filter((n) => !n.disk.cache).reduce((s, n) => s + n.disk.total, 0),
      diskAvailable: dataNodes.filter((n) => !n.disk.cache).reduce((s, n) => s + n.disk.available, 0),
      snapshotBytes: nodes.reduce((s, n) => s + n.snapshotBytes, 0),
      fields: cs.indices?.mappings?.total_field_count ?? null,
      segments: cs.indices?.segments?.count ?? null,
      shards: {
        active: health.active_shards ?? null,
        primaries: health.active_primary_shards ?? null,
        relocating: health.relocating_shards ?? shardStates.RELOCATING,
        initializing: health.initializing_shards ?? shardStates.INITIALIZING,
        unassigned: health.unassigned_shards ?? shardStates.UNASSIGNED,
        unassignedPrimary: health.unassigned_primary_shards ?? null,
        delayed: health.delayed_unassigned_shards ?? 0,
        activePercent: health.active_shards_percent_as_number ?? null,
        maxPerNode: shardLimit,
      },
      pendingTasks: health.number_of_pending_tasks ?? 0,
      license: lic ? { type: lic.type, status: lic.status, expiresAt: lic.expiry_date_in_millis ?? null } : null,
      watermarks: wm,
      heapAvg: mean(dataNodes.map((n) => n.heapPct)),
      cpuAvg: mean(dataNodes.map((n) => n.cpu)),
    },
    nodes,
    tiers,
    indices,
    dataStreams,
    families,
    shards: { states: shardStates, histogram, largeShards, smallShards, primaries: primaries.length, unassigned, notStarted, busiest: busiestShards(shards, shardRates), total: shards.length },
    ilm: {
      phases: Object.entries(ilmPhases)
        .map(([k, count]) => {
          const [policy, phase] = k.split('|');
          return { policy, phase, count };
        })
        .sort((a, b) => a.policy.localeCompare(b.policy) || PHASES.indexOf(a.phase) - PHASES.indexOf(b.phase)),
      // One row per policy: retention in words + how many indices sit in each phase.
      policies: (() => {
        const by = new Map();
        for (const i of indices) {
          if (!i.ilm) continue;
          const p = by.get(i.ilm.policy) ?? { policy: i.ilm.policy, total: 0, bytes: 0, phases: {}, stuck: 0, errors: 0 };
          p.total++;
          p.bytes += i.storeBytes;
          p.phases[i.ilm.phase] = (p.phases[i.ilm.phase] ?? 0) + 1;
          if (i.ilm.stuck) p.stuck++;
          if (i.ilm.error) p.errors++;
          by.set(i.ilm.policy, p);
        }
        return [...by.values()]
          .map((p) => ({ ...p, describe: policySummaries.has(p.policy) ? describePolicy(policySummaries.get(p.policy)) : null, phases: PHASES.filter((ph) => p.phases[ph]).map((ph) => ({ phase: ph, count: p.phases[ph] })) }))
          .sort((a, b) => b.bytes - a.bytes);
      })(),
      errors: ilmErrors.map((i) => ({ index: i.name, ...i.ilm.error, policy: i.ilm.policy, phase: i.ilm.phase })),
      managedCounts: countBy(indices, (i) => i.managedBy),
    },
    ilmStatus: raw.ilmStatus?.operation_mode ?? null,
    snapshots: { repositories: noRepos ? 0 : null, repoSymptom: repo?.symptom ?? null, slm },
    pipelines,
    ingest,
    busiest: { indexing: topIndexing, search: topSearch },
    forecast,
    healthIndicators: indicators,
    issues,
    sourceErrors,
  };
}

const PHASES = ['hot', 'warm', 'cold', 'frozen', 'delete'];

// Why an ILM-managed index looks stuck, or null. Waiting for rollover is
// normal up to max_age; anything else sitting in one step for a day is not.
export function ilmStuck(ex, sum, now, stuckHours, docs = null) {
  if (!ex?.step_time_millis || ex.step === 'complete' || ex.step === 'ERROR') return null;
  const inStep = now - ex.step_time_millis;
  const h = (ms) => (ms >= 86_400_000 ? `${(ms / 86_400_000).toFixed(1)}d` : `${Math.round(ms / 3_600_000)}h`);
  if (ex.step === 'check-rollover-ready') {
    // Rollover has an implicit min_docs: 1 (ES ≥ 8.4): an empty index never
    // rolls over on age alone, and that's fine (e.g. Kibana's unused alert indices).
    if (docs === 0) return null;
    const maxAge = sum?.rollover?.maxAgeMs;
    if (maxAge && inStep > maxAge * 1.5 + 3_600_000) return `waiting for rollover for ${h(inStep)} although max_age is ${h(maxAge)}`;
    return null;
  }
  if (inStep > stuckHours * 3_600_000) return `in ${ex.phase}/${ex.action}/${ex.step} for ${h(inStep)}${ex.failed_step_retry_count ? `, ${ex.failed_step_retry_count} retries` : ''}`;
  return null;
}

// "elasticsearch-cluster-es-hot-zone3-0" → "hot-zone3-0"
export function shortNodeName(name) {
  return String(name ?? '').replace(/^.*?-es-/, '');
}

function dataNodesCount(statsNodes) {
  return Object.values(statsNodes).filter((n) => (n.roles ?? []).some((r) => r.startsWith('data'))).length;
}

function mean(xs) {
  const v = xs.filter((x) => typeof x === 'number');
  return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null;
}
function countBy(xs, f) {
  const out = {};
  for (const x of xs) out[f(x)] = (out[f(x)] ?? 0) + 1;
  return out;
}
function plural(n, one, many) {
  return n === 1 ? one : many;
}
function truncate(s, n) {
  s = String(s ?? '');
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
}
function fmtGb(bytes) {
  if (bytes >= 1024 * GB) return `${(bytes / (1024 * GB)).toFixed(1)} TB`;
  return `${(bytes / GB).toFixed(1)} GB`;
}
