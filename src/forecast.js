// Retention per data stream (from ILM policies) and a steady-state disk
// forecast per tier. Pure functions; inputs come from model.js.
//
// The forecast in one sentence: each data stream writes B bytes/day (current
// ingest docs/s × its average doc size incl. replicas); its ILM policy says
// how many days that data stays on each tier (rollover + phase min_ages, up to
// delete); so at steady state each tier holds Σ B × days. Data with no delete
// phase (or a growing index with no lifecycle) is "unbounded" — it grows
// forever and eventually hits the low watermark.

const DAY = 86_400_000;

// "90d" / "2h" / "0ms" / "30s" → ms; null if unparseable.
export function parseDuration(str) {
  const m = /^\s*(\d+(?:\.\d+)?)\s*(nanos|micros|ms|s|m|h|d)?\s*$/.exec(String(str ?? ''));
  if (!m) return null;
  const mult = { nanos: 1e-6, micros: 1e-3, ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: DAY }[m[2] || 'ms'];
  return Number(m[1]) * mult;
}

function parseSize(str) {
  const m = /^\s*([\d.]+)\s*(b|kb|mb|gb|tb|pb)?\s*$/i.exec(String(str ?? ''));
  if (!m) return null;
  return Number(m[1]) * { b: 1, kb: 1024, mb: 1024 ** 2, gb: 1024 ** 3, tb: 1024 ** 4, pb: 1024 ** 5 }[(m[2] || 'b').toLowerCase()];
}

const PHASE_ORDER = ['hot', 'warm', 'cold', 'frozen', 'delete'];

/** ILM phases → { rollover: {maxAgeMs, maxPrimaryShardBytes, maxDocs}, phases: [{name, minAgeMs, replicas}], deleteAfterMs } */
export function summarizePolicy(phases = {}) {
  const ro = phases.hot?.actions?.rollover ?? null;
  const rollover = ro
    ? {
        maxAgeMs: parseDuration(ro.max_age),
        maxPrimaryShardBytes: parseSize(ro.max_primary_shard_size),
        maxSizeBytes: parseSize(ro.max_size),
        maxDocs: ro.max_docs ?? ro.max_primary_shard_docs ?? null,
      }
    : null;
  const list = PHASE_ORDER.filter((p) => phases[p] && p !== 'delete').map((p) => ({
    name: p,
    minAgeMs: parseDuration(phases[p].min_age ?? '0ms') ?? 0,
    replicas: phases[p].actions?.allocate?.number_of_replicas ?? null,
    forcemerge: Boolean(phases[p].actions?.forcemerge),
  }));
  const deleteAfterMs = phases.delete ? parseDuration(phases.delete.min_age ?? '0ms') : null;
  return { rollover, phases: list, deleteAfterMs };
}

export function describePolicy(sum) {
  const parts = [];
  if (sum.rollover) {
    const c = [];
    if (sum.rollover.maxAgeMs) c.push(fmtDays(sum.rollover.maxAgeMs));
    if (sum.rollover.maxPrimaryShardBytes) c.push(`${fmtSize(sum.rollover.maxPrimaryShardBytes)}/shard`);
    if (sum.rollover.maxSizeBytes) c.push(fmtSize(sum.rollover.maxSizeBytes));
    if (sum.rollover.maxDocs) c.push(`${sum.rollover.maxDocs} docs`);
    parts.push(`rollover ${c.join(' / ') || '?'}`);
  }
  for (const p of sum.phases) if (p.name !== 'hot') parts.push(`${p.name} after ${fmtDays(p.minAgeMs)}`);
  parts.push(sum.deleteAfterMs != null ? `delete after ${fmtDays(sum.deleteAfterMs)}` : 'never deleted');
  return parts.join(' → ');
}

// 50 GB, 512 MB — whole units, as policies are written.
const fmtSize = (b) => (b >= 1024 ** 3 ? `${+(b / 1024 ** 3).toFixed(1)} GB` : `${Math.round(b / 1024 ** 2)} MB`);

export function fmtDays(ms) {
  if (ms == null) return '∞';
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)}m`;
  if (ms < DAY) return `${+(ms / 3_600_000).toFixed(1)}h`;
  return `${+(ms / DAY).toFixed(1)}d`;
}

/**
 * Days each tier holds a stream's data, from rollover to delete.
 * Returns [{ tier, days (Infinity = never leaves), replicasFactor }].
 */
export function residency(sum, { bytesPerDay, pri, rep, tiersPresent }) {
  // How long the write index lives: the first rollover condition to be met.
  let rolloverDays = Infinity;
  if (sum.rollover) {
    const priBytesPerDay = bytesPerDay / (1 + rep);
    const c = [];
    if (sum.rollover.maxAgeMs) c.push(sum.rollover.maxAgeMs / DAY);
    if (sum.rollover.maxPrimaryShardBytes && priBytesPerDay > 0) c.push((sum.rollover.maxPrimaryShardBytes * pri) / priBytesPerDay);
    if (sum.rollover.maxSizeBytes && priBytesPerDay > 0) c.push(sum.rollover.maxSizeBytes / priBytesPerDay);
    if (c.length) rolloverDays = Math.min(...c);
  }
  // min_age is measured from rollover. Phases map to tiers; a missing tier
  // (no warm nodes) keeps data where it was.
  const phases = sum.phases.length ? sum.phases : [{ name: 'hot', minAgeMs: 0, replicas: null }];
  const end = sum.deleteAfterMs != null ? sum.deleteAfterMs / DAY : Infinity;
  const out = [];
  let tier = 'hot';
  phases.forEach((p, i) => {
    if (p.name !== 'hot' && tiersPresent.has(p.name)) tier = p.name;
    const start = p.name === 'hot' ? 0 : p.minAgeMs / DAY;
    const next = i + 1 < phases.length ? phases[i + 1].minAgeMs / DAY : end;
    let days = Math.max(0, next - start);
    if (p.name === 'hot') days += rolloverDays; // the write index fills on hot first
    const replicasFactor = p.replicas == null ? 1 : (1 + p.replicas) / (1 + rep);
    const prev = out.find((o) => o.tier === tier);
    if (prev) prev.days += days;
    else out.push({ tier, days, replicasFactor });
  });
  return { rolloverDays, tiers: out };
}

/**
 * dataStreams: model rows (+ backing index names); indices: model rows;
 * nodes: model rows; policies: raw _ilm/policy; rates: { span, rates: index → docs/s }
 */
export function buildForecast({ dataStreams, indices, nodes, policies, rates, now }) {
  const byName = new Map(indices.map((i) => [i.name, i]));
  // Frozen-only tiers are skipped: their disk is a cache, and their data lives
  // in the snapshot repository, which has no watermark.
  const dataTiers = [...new Set(nodes.filter((n) => n.isData && !n.disk?.cache).map((n) => n.tier))];
  const tiersPresent = new Set(dataTiers);
  const contributors = new Map(dataTiers.map((t) => [t, []]));
  const add = (tier, c) => {
    if (!contributors.has(tier)) contributors.set(tier, []);
    contributors.get(tier).push(c);
  };
  const r = rates?.rates ?? {};
  const covered = new Set();
  const streams = {};

  for (const ds of dataStreams) {
    const backing = ds.backingIndices ?? [];
    backing.forEach((b) => covered.add(b));
    const rows = backing.map((b) => byName.get(b)).filter(Boolean);
    const docs = rows.reduce((s, i) => s + i.docs, 0);
    // sizeBytes: frozen backing indices count their docs, so count their bytes too.
    const bytes = rows.reduce((s, i) => s + (i.sizeBytes ?? i.storeBytes), 0);
    const docsPerSec = backing.reduce((s, b) => s + (r[b] ?? 0), 0);
    const avgDocBytes = docs > 0 ? bytes / docs : 0;
    const bytesPerDay = docsPerSec * 86400 * avgDocBytes;
    const write = byName.get(ds.writeIndex) ?? rows.at(-1);
    const pri = write?.pri ?? 1;
    const rep = write?.rep ?? 1;
    // Bytes of this stream per tier right now (from shard placement).
    const nowByTier = {};
    for (const i of rows) for (const t of i.tiers) nowByTier[t] = (nowByTier[t] ?? 0) + i.storeBytes / i.tiers.length;

    let tiers;
    let rolloverDays = null;
    let policyText = null;
    let deleteAfterMs = null;
    if (ds.ilmPolicy && policies?.[ds.ilmPolicy]) {
      const sum = summarizePolicy(policies[ds.ilmPolicy].policy?.phases);
      ({ tiers, rolloverDays } = residency(sum, { bytesPerDay, pri, rep, tiersPresent }));
      policyText = describePolicy(sum);
      deleteAfterMs = sum.deleteAfterMs;
    } else if (ds.managedBy === 'Data stream lifecycle') {
      const ret = parseDuration(ds.retention);
      const tier = write?.tiers?.[0] ?? 'hot';
      tiers = [{ tier, days: ret == null ? Infinity : ret / DAY, replicasFactor: 1 }];
      policyText = ret == null ? 'DSL, no retention' : `DSL, keep ${fmtDays(ret)}`;
      deleteAfterMs = ret;
    } else {
      const tier = write?.tiers?.[0] ?? 'hot';
      tiers = [{ tier, days: Infinity, replicasFactor: 1 }];
      policyText = 'no lifecycle';
    }

    streams[ds.name] = { bytesPerDay, docsPerSec, avgDocBytes, policyText, deleteAfterMs, rolloverDays };
    for (const t of tiers) {
      const perDay = bytesPerDay * t.replicasFactor;
      const current = nowByTier[t.tier] ?? 0;
      const unbounded = !Number.isFinite(t.days);
      const steady = unbounded ? null : perDay * t.days;
      add(t.tier, {
        name: ds.name,
        kind: 'data stream',
        perDay,
        days: t.days,
        current,
        steady,
        unbounded,
        // Still filling up to its retention window → net growth on this tier.
        filling: !unbounded && current < steady * 0.95,
      });
    }
  }

  // Indices outside data streams: static unless they grow (no lifecycle → unbounded).
  for (const i of indices) {
    if (covered.has(i.name) || !i.tiers.length) continue;
    const docsPerSec = r[i.name] ?? 0;
    const perDay = i.docs > 0 ? docsPerSec * 86400 * (i.storeBytes / i.docs) : 0;
    const tier = i.tiers[0];
    if (perDay > 1024 ** 2 && !i.ilm) {
      add(tier, { name: i.name, kind: i.orphan ? 'orphan index' : 'index', perDay, days: Infinity, current: i.storeBytes, steady: null, unbounded: true, filling: false });
    } else {
      add(tier, { name: i.name, kind: 'static', perDay: 0, days: null, current: i.storeBytes, steady: i.storeBytes, unbounded: false, filling: false, static: true });
    }
  }

  const tiers = dataTiers.map((tier) => {
    const tn = nodes.filter((n) => n.isData && n.tier === tier);
    const total = tn.reduce((s, n) => s + n.disk.total, 0);
    const used = tn.reduce((s, n) => s + (n.disk.total - n.disk.available), 0);
    const indexBytes = tn.reduce((s, n) => s + n.storeBytes, 0);
    const lowCap = tn.reduce((s, n) => s + (n.disk.total * (n.disk.low ?? 85)) / 100, 0);
    const overhead = Math.max(0, used - indexBytes); // translog, OS, anything not index data
    const cs = contributors.get(tier) ?? [];
    const steadyIndexBytes = cs.reduce((s, c) => s + (c.unbounded ? c.current : c.steady), 0);
    const projected = overhead + steadyIndexBytes;
    const unboundedPerDay = cs.filter((c) => c.unbounded).reduce((s, c) => s + c.perDay, 0);
    const fillingPerDay = cs.filter((c) => c.filling).reduce((s, c) => s + c.perDay, 0);
    const growthPerDay = unboundedPerDay + fillingPerDay;
    // Days until the low watermark. If everything bounded fits, only
    // unbounded growth moves usage past the steady state.
    let daysToLow = null;
    if (used >= lowCap) daysToLow = 0;
    else if (growthPerDay > 0) {
      const toSteady = fillingPerDay > 0 ? Math.max(0, projected - used) : 0;
      if (projected >= lowCap) daysToLow = (lowCap - used) / growthPerDay;
      else if (unboundedPerDay > 0) daysToLow = toSteady / growthPerDay + (lowCap - Math.max(used, projected)) / unboundedPerDay;
    }
    return {
      tier,
      nodes: tn.length,
      total,
      used,
      lowCap,
      overhead,
      projected,
      growthPerDay,
      unboundedPerDay,
      fillingPerDay,
      daysToLow,
      fits: projected < lowCap,
      contributors: cs
        .filter((c) => !c.static || c.current > 0)
        .sort((a, b) => (b.unbounded ? b.current : b.steady) - (a.unbounded ? a.current : a.steady)),
    };
  });

  return { windowSeconds: rates?.span ?? 0, generatedAt: now, tiers, streams };
}
