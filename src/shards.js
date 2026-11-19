// Shards that are not STARTED: unassigned, initializing, relocating.

const num = (v) => (v == null || v === '' ? null : Number(v));
const pct = (v) => (v == null || v === '' || v === 'n/a' ? null : Number(String(v).replace('%', '')));

// unassigned.reason → plain words (ES UnassignedInfo.Reason).
export const UNASSIGNED_REASONS = {
  INDEX_CREATED: 'index just created',
  CLUSTER_RECOVERED: 'full cluster restart',
  INDEX_REOPENED: 'index reopened',
  DANGLING_INDEX_IMPORTED: 'dangling index imported',
  NEW_INDEX_RESTORED: 'restoring from snapshot (new index)',
  EXISTING_INDEX_RESTORED: 'restoring from snapshot',
  REPLICA_ADDED: 'replica added',
  ALLOCATION_FAILED: 'allocation failed',
  NODE_LEFT: 'its node left the cluster',
  NODE_RESTARTING: 'its node is restarting',
  REROUTE_CANCELLED: 'reroute cancelled',
  REINITIALIZED: 'shard reinitialized',
  REALLOCATED_REPLICA: 'replica moved to a better node',
  PRIMARY_FAILED: 'its primary failed',
  FORCED_EMPTY_PRIMARY: 'forced empty primary',
  MANUAL_ALLOCATION: 'manual allocation',
  INDEX_CLOSED: 'index closed',
};

// "node-a -> 10.0.0.5 abc123 node-b" → { from: 'node-a', to: 'node-b' }
export function parseRelocation(node) {
  const m = /^(\S+)\s+->\s+(?:\S+\s+\S+\s+)?(\S+)$/.exec(String(node ?? ''));
  return m ? { from: m[1], to: m[2] } : null;
}

export function buildNotStarted(shards, recovery, now) {
  const rec = new Map();
  for (const r of Array.isArray(recovery) ? recovery : []) rec.set(`${r.index}|${r.shard}|${r.target_node}`, r);
  return shards
    .filter((s) => s.state !== 'STARTED')
    .map((s) => {
      const reloc = s.state === 'RELOCATING' ? parseRelocation(s.node) : null;
      const target = reloc?.to ?? (s.state === 'INITIALIZING' ? s.node : null);
      const r = target ? rec.get(`${s.index}|${s.shard}|${target}`) : null;
      const at = s['unassigned.at'] ? Date.parse(s['unassigned.at']) : NaN;
      return {
        index: s.index,
        shard: Number(s.shard),
        primary: s.prirep === 'p',
        state: s.state,
        node: reloc ? reloc.from : s.state === 'UNASSIGNED' ? null : s.node,
        target,
        bytes: num(s.store),
        reason: s['unassigned.reason'] ?? null,
        reasonText: UNASSIGNED_REASONS[s['unassigned.reason']] ?? null,
        details: s['unassigned.details'] ?? null,
        sinceMs: Number.isFinite(at) ? Math.max(0, now - at) : null,
        recovery: r
          ? {
              type: r.type,
              stage: r.stage,
              source: r.source_node && r.source_node !== 'n/a' ? r.source_node : null,
              bytesPercent: pct(r.bytes_percent),
              filesPercent: pct(r.files_percent),
              translogPercent: pct(r.translog_ops_percent),
              bytesTotal: num(r.bytes_total),
              timeMs: num(r.time),
            }
          : null,
      };
    })
    .sort((a, b) => STATE_ORDER[a.state] - STATE_ORDER[b.state] || Number(b.primary) - Number(a.primary) || a.index.localeCompare(b.index) || a.shard - b.shard);
}
const STATE_ORDER = { UNASSIGNED: 0, INITIALIZING: 1, RELOCATING: 2 };

// _cluster/allocation/explain for one shard copy → what the drawer shows.
// transport addresses and node attributes are dropped on purpose.
export function buildShardDetail(ex, { recovery } = {}) {
  const ui = ex.unassigned_info ?? null;
  const nodes = (ex.node_allocation_decisions ?? [])
    .map((n) => ({
      name: n.node_name,
      id: n.node_id,
      roles: n.roles ?? [],
      decision: n.node_decision,
      weightRanking: n.weight_ranking ?? null,
      store: n.store ? { inSync: n.store.in_sync ?? null, matchingBytes: n.store.matching_size_in_bytes ?? null, found: n.store.found ?? null, error: n.store.store_exception ?? null } : null,
      deciders: (n.deciders ?? []).filter((d) => d.decision !== 'YES').map((d) => ({ decider: d.decider, decision: d.decision, explanation: d.explanation })),
    }))
    .sort((a, b) => (a.weightRanking ?? 1e9) - (b.weightRanking ?? 1e9) || a.name.localeCompare(b.name));
  // Which deciders block, and on which nodes. Ordered by the best-ranked node
  // they block: a tier filter on nodes the shard was never meant for sinks.
  const blockers = {};
  for (const n of nodes)
    for (const d of n.deciders) {
      const b = (blockers[d.decider] ??= { decider: d.decider, decision: d.decision, nodes: [], explanation: d.explanation, bestRank: Infinity });
      b.nodes.push(n.name);
      b.bestRank = Math.min(b.bestRank, n.weightRanking ?? Infinity);
    }
  return {
    index: ex.index,
    shard: ex.shard,
    primary: ex.primary,
    state: String(ex.current_state ?? '').toUpperCase(),
    node: ex.current_node?.name ?? null,
    unassigned: ui
      ? {
          reason: ui.reason,
          reasonText: UNASSIGNED_REASONS[ui.reason] ?? null,
          at: ui.at ?? null,
          details: ui.details ?? null,
          failedAttempts: ui.failed_allocation_attempts ?? null,
          lastStatus: ui.last_allocation_status ?? null,
          delayed: ui.delayed ?? false,
        }
      : null,
    canAllocate: ex.can_allocate ?? null,
    allocateExplanation: ex.allocate_explanation ?? null,
    remainingDelayMs: ex.remaining_delay_in_millis ?? null,
    canRemain: ex.can_remain_on_current_node ?? null,
    canRebalance: ex.can_rebalance_cluster ?? null,
    canRebalanceToOther: ex.can_rebalance_to_other_node ?? null,
    explanation: ex.allocate_explanation ?? ex.move_explanation ?? ex.rebalance_explanation ?? null,
    blockers: Object.values(blockers)
      .sort((a, b) => a.bestRank - b.bestRank || b.nodes.length - a.nodes.length)
      .map(({ bestRank, ...b }) => b),
    nodes,
    recovery: recovery ?? null,
  };
}

// ---------- per-copy load ----------
// _cat/shards counters (indexing.index_total, search.query_total) by copy.
// The key includes the node: a copy that moved starts its counters again.
export const copyKey = (s) => `${s.index}|${s.shard}|${s.prirep}|${s.node}`;
export function shardCounters(rows) {
  const out = new Map();
  for (const s of Array.isArray(rows) ? rows : []) {
    if (s.state !== 'STARTED') continue;
    const idx = num(s['indexing.index_total']);
    const q = num(s['search.query_total']);
    if (idx == null && q == null) continue;
    out.set(copyKey(s), { idx: idx ?? 0, q: q ?? 0 });
  }
  return out;
}
// ops/s per copy between two samples; a counter that went down was reset.
export function shardRates(prev, cur, dtSeconds) {
  const out = new Map();
  if (!prev || !dtSeconds || dtSeconds <= 0) return out;
  for (const [k, c] of cur) {
    const p = prev.get(k);
    if (!p) continue;
    const di = c.idx - p.idx;
    const dq = c.q - p.q;
    if (di < 0 || dq < 0) continue;
    out.set(k, { index: di / dtSeconds, search: dq / dtSeconds });
  }
  return out;
}

// Top copies by indexing and by search, with their share of the cluster total.
export function busiestShards(rows, rates, limit = 10) {
  if (!rates?.size) return null;
  const list = [];
  for (const s of rows) {
    const r = rates.get(copyKey(s));
    if (r) list.push({ index: s.index, shard: Number(s.shard), primary: s.prirep === 'p', node: s.node, bytes: num(s.store), indexRate: r.index, searchRate: r.search });
  }
  const totalIndex = list.reduce((t, x) => t + x.indexRate, 0);
  const totalSearch = list.reduce((t, x) => t + x.searchRate, 0);
  const top = (key, tot) =>
    list
      .filter((x) => x[key] > 0)
      .sort((a, b) => b[key] - a[key])
      .slice(0, limit)
      .map((x) => ({ ...x, share: tot ? x[key] / tot : null }));
  // Per node: the share of all shard-level indexing and search it carries.
  const byNode = {};
  for (const x of list) {
    const n = (byNode[x.node] ??= { node: x.node, indexRate: 0, searchRate: 0, copies: 0 });
    n.indexRate += x.indexRate;
    n.searchRate += x.searchRate;
    n.copies++;
  }
  return {
    indexing: top('indexRate', totalIndex),
    search: top('searchRate', totalSearch),
    totalIndex,
    totalSearch,
    nodes: Object.values(byNode)
      .map((n) => ({ ...n, indexShare: totalIndex ? n.indexRate / totalIndex : null, searchShare: totalSearch ? n.searchRate / totalSearch : null }))
      .sort((a, b) => b.indexRate - a.indexRate),
  };
}

// ---------- one shard's copies, from /<index>/_stats?level=shards + _recovery ----------
const avg = (time, count) => (count ? time / count : null);
const hitPct = (c) => (c && c.hit_count + c.miss_count ? (100 * c.hit_count) / (c.hit_count + c.miss_count) : null);

export function buildShardCopies({ stats, recovery }, { index = null, shard, nodeNames = {}, rates = null, now = Date.now() }) {
  const idx = Object.values(stats?.indices ?? {})[0];
  const copies = idx?.shards?.[String(shard)] ?? [];
  const recs = (Object.values(recovery ?? {})[0]?.shards ?? []).filter((r) => Number(r.id) === Number(shard));
  const primaryLocal = copies.find((c) => c.routing?.primary)?.seq_no?.local_checkpoint ?? null;
  return copies
    .map((c) => {
      const node = nodeNames[c.routing?.node] ?? c.routing?.node ?? null;
      const ix = c.indexing ?? {};
      const se = c.search ?? {};
      const rec = recs.find((r) => r.target?.name === node) ?? null;
      const live = rates?.get(`${index ?? Object.keys(stats.indices)[0]}|${shard}|${c.routing?.primary ? 'p' : 'r'}|${node}`) ?? null;
      return {
        primary: Boolean(c.routing?.primary),
        state: c.routing?.state ?? null,
        node,
        relocatingTo: c.routing?.relocating_node ? nodeNames[c.routing.relocating_node] ?? c.routing.relocating_node : null,
        live,
        docs: c.docs?.count ?? null,
        deleted: c.docs?.deleted ?? null,
        bytes: c.store?.size_in_bytes ?? null,
        segments: c.segments?.count ?? null,
        indexing: { total: ix.index_total ?? 0, avgMs: avg(ix.index_time_in_millis, ix.index_total), failed: ix.index_failed ?? 0, current: ix.index_current ?? 0, throttledMs: ix.throttle_time_in_millis ?? 0 },
        search: { query: se.query_total ?? 0, queryAvgMs: avg(se.query_time_in_millis, se.query_total), fetch: se.fetch_total ?? 0, fetchAvgMs: avg(se.fetch_time_in_millis, se.fetch_total), scrolls: se.scroll_current ?? 0 },
        get: c.get?.total ?? 0,
        merges: { total: c.merges?.total ?? 0, timeMs: c.merges?.total_time_in_millis ?? 0, bytes: c.merges?.total_size_in_bytes ?? 0, current: c.merges?.current ?? 0 },
        refresh: { total: c.refresh?.total ?? 0, avgMs: avg(c.refresh?.total_time_in_millis, c.refresh?.total) },
        flush: c.flush?.total ?? 0,
        translog: { ops: c.translog?.operations ?? null, bytes: c.translog?.size_in_bytes ?? null, uncommittedOps: c.translog?.uncommitted_operations ?? null, uncommittedBytes: c.translog?.uncommitted_size_in_bytes ?? null },
        queryCacheHit: hitPct(c.query_cache),
        requestCacheHit: hitPct(c.request_cache),
        seqNo: c.seq_no ? { max: c.seq_no.max_seq_no, local: c.seq_no.local_checkpoint, global: c.seq_no.global_checkpoint } : null,
        // Replica only: operations the primary has processed and this copy hasn't yet.
        lag: !c.routing?.primary && primaryLocal != null && c.seq_no ? Math.max(0, primaryLocal - c.seq_no.local_checkpoint) : null,
        lastRecovery: rec
          ? {
              type: String(rec.type ?? '').toLowerCase().replace(/_/g, ' '),
              stage: String(rec.stage ?? '').toLowerCase(),
              source: rec.source?.name ?? rec.source?.repository ?? null,
              snapshot: rec.source?.snapshot ?? null,
              agoMs: rec.stop_time_in_millis ? Math.max(0, now - rec.stop_time_in_millis) : null,
              tookMs: rec.total_time_in_millis ?? null,
              bytes: rec.index?.size?.total_in_bytes ?? null,
              reusedBytes: rec.index?.size?.reused_in_bytes ?? null,
              translogOps: rec.translog?.recovered ?? null,
            }
          : null,
      };
    })
    .sort((a, b) => Number(b.primary) - Number(a.primary) || String(a.node).localeCompare(String(b.node)));
}
