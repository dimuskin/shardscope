import { columns, h, hideTip, hoverTip, lineChart, meter, sparkline, treemap } from './charts.js';

const THEMES = { auto: '◐ Auto', dark: '☾ Dark', light: '☀ Light' };
const RANGES = { 15: '15m', 60: '1h', 180: '3h' };
const TIER_COLOR = { hot: '--tier-hot', warm: '--tier-warm', master: '--tier-master' };
const tierColor = (t) => TIER_COLOR[t] ?? '--tier-other';
const STATUS = {
  green: { label: 'Green', tone: 'ok', shape: '' },
  yellow: { label: 'Yellow', tone: 'warning', shape: 'square' },
  red: { label: 'Red', tone: 'critical', shape: 'diamond' },
  unknown: { label: 'Unknown', tone: 'none', shape: 'ring' },
};
const SEV = {
  critical: { label: 'Critical', tone: 'critical', shape: 'diamond' },
  warning: { label: 'Warning', tone: 'warning', shape: 'square' },
  info: { label: 'Info', tone: 'info', shape: 'ring' },
};
const PAGE = 200;

const $ = (id) => document.getElementById(id);
const store = {
  get(k, d) {
    try {
      const v = localStorage.getItem(`es-dash:${k}`);
      return v == null ? d : JSON.parse(v);
    } catch {
      return d;
    }
  },
  set(k, v) {
    try {
      localStorage.setItem(`es-dash:${k}`, JSON.stringify(v));
    } catch {
      /* private mode etc. */
    }
  },
};

const state = {
  data: null,
  hist: null,
  error: null,
  view: location.hash.slice(1) || store.get('view', 'overview'),
  theme: new URLSearchParams(location.search).get('theme') || store.get('theme', 'auto'),
  tv: new URLSearchParams(location.search).has('tv'),
  range: store.get('range', 60),
  idx: store.get('idxFilters', { q: '', system: false, problems: false, tier: '' }),
  idxSort: migrateSort(store.get('idxSort', { key: 'sizeBytes', dir: -1 })),
  idxShown: PAGE,
  ds: store.get('dsFilters', { q: '', hidden: false }),
  dsSort: migrateSort(store.get('dsSort', { key: 'sizeBytes', dir: -1 })),
  ing: store.get('ingFilters', { q: '', all: false }),
  ingSort: store.get('ingSort', { key: 'rate', dir: -1 }),
  focusNode: null,
};
if (!['overview', 'nodes', 'indices', 'streams', 'ingest', 'shards', 'lifecycle'].includes(state.view)) state.view = 'overview';

// ---------- formatting ----------
const fmtBytes = (b, d = 1) => {
  if (b == null) return '—';
  const u = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  let i = 0;
  let v = b;
  while (v >= 1024 && i < u.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(i === 0 ? 0 : v < 10 ? d : Math.max(0, d - 1))} ${u[i]}`;
};
const fmtNum = (n) => {
  if (n == null) return '—';
  const a = Math.abs(n);
  if (a >= 1e9) return `${(n / 1e9).toFixed(a >= 1e10 ? 0 : 1)}B`;
  if (a >= 1e6) return `${(n / 1e6).toFixed(a >= 1e7 ? 0 : 1)}M`;
  if (a >= 1e4) return `${(n / 1e3).toFixed(0)}k`;
  if (a >= 1e3) return `${(n / 1e3).toFixed(1)}k`;
  return String(Math.round(n));
};
const fmtRate = (r) => {
  if (r == null) return '—';
  if (r === 0) return '0';
  if (r < 0.1) return r.toFixed(2);
  if (r < 10) return r.toFixed(1);
  return fmtNum(r);
};
// Per-document times are often µs: 0.004 ms reads better as 4 µs.
const fmtPerDoc = (v) => (v == null ? '—' : v < 1 ? `${Math.round(v * 1000)} µs` : fmtMs(v));
const fmtMs = (v) => (v == null ? '—' : v < 1 ? `${v.toFixed(2)} ms` : v < 100 ? `${v.toFixed(1)} ms` : `${Math.round(v)} ms`);
const fmtPct = (v) => (v == null ? '—' : `${Math.round(v)}%`);
const fmtDur = (ms) => {
  if (ms == null) return '—';
  const s = Math.abs(ms) / 1000;
  if (s < 90) return `${Math.round(s)}s`;
  if (s < 5400) return `${Math.round(s / 60)}m`;
  if (s < 172800) return `${(s / 3600).toFixed(s < 36000 ? 1 : 0)}h`;
  return `${Math.round(s / 86400)}d`;
};
const fmtDate = (ms) => (ms ? new Date(ms).toLocaleDateString([], { year: '2-digit', month: 'short', day: 'numeric' }) : '—');
const short = (name) => String(name ?? '').replace(/^.*?-es-/, '');

function statusEl(s, text) {
  const st = STATUS[s] ?? STATUS.unknown;
  return h('span', { class: `status tone-${st.tone}` }, h('i', { class: `dot ${st.shape}` }), text ?? st.label);
}
function sevEl(sev) {
  const s = SEV[sev];
  return h('span', { class: `status tone-${s.tone}` }, h('i', { class: `dot ${s.shape}` }), s.label);
}
function tierChip(t) {
  return h('span', { class: 'tier-chip', style: { '--c': `var(${tierColor(t)})` } }, h('i'), t);
}
function usageTone(pct, warn = 75, crit = 90) {
  if (pct == null) return 'none';
  return pct >= crit ? 'critical' : pct >= warn ? 'warning' : 'ok';
}

// ---------- data ----------
async function load() {
  try {
    const [s, hi] = await Promise.all([fetch('/api/state'), fetch(`/api/history?minutes=${state.range}`)]);
    const body = await s.json();
    if (!s.ok) throw new Error(body.error || `HTTP ${s.status}`);
    state.data = body;
    state.hist = await hi.json();
    state.error = null;
  } catch (err) {
    state.error = err.message;
  }
  render();
}

// ---------- chrome ----------
function applyTheme() {
  if (state.theme === 'auto') document.documentElement.removeAttribute('data-theme');
  else document.documentElement.setAttribute('data-theme', state.theme);
  $('themeBtn').textContent = THEMES[state.theme];
}
function setView(v) {
  state.view = v;
  store.set('view', v);
  history.replaceState(null, '', `${location.search}#${v}`);
  hideTip();
  render();
  window.scrollTo({ top: 0 });
}
function favicon(status) {
  const c = document.createElement('canvas');
  c.width = c.height = 32;
  const g = c.getContext('2d');
  g.fillStyle = { green: '#0ca30c', yellow: '#fab219', red: '#d03b3b' }[status] ?? '#a3a39b';
  g.beginPath();
  g.arc(16, 16, 13, 0, Math.PI * 2);
  g.fill();
  g.fillStyle = '#fff';
  g.beginPath();
  g.arc(16, 16, 6, 0, Math.PI * 2);
  g.fill();
  $('favicon').href = c.toDataURL();
}

// Elasticsearch or OpenSearch (detected by the server from GET /).
const isOS = () => state.data?.product?.distribution === 'opensearch';
const PRODUCT = () => (isOS() ? 'OpenSearch' : 'Elasticsearch');
const LC = () => (isOS() ? 'ISM' : 'ILM');

function renderHeader() {
  const d = state.data;
  const banner = $('banner');
  if (state.error) {
    banner.hidden = false;
    banner.textContent = `Can't reach the dashboard API: ${state.error}${d ? ' — showing the last data' : ''}`;
  } else banner.hidden = true;
  if (!d) return;
  const c = d.cluster;
  const st = STATUS[c.status] ?? STATUS.unknown;
  $('logo').style.setProperty('--tone', `var(--${st.tone === 'ok' ? 'good' : st.tone === 'none' ? 'neutral' : st.tone})`);
  $('title').textContent = c.name;
  const age = Date.now() / 1000 - d.fetchedAt;
  $('meta').replaceChildren(
    `${PRODUCT()} ${c.versions.join(', ') || '?'} · elected ${isOS() ? 'cluster manager' : 'master'} ${short(c.masterNode) || '—'} · updated ${fmtDur(age * 1000)} ago`,
    d.mock ? ' · MOCK DATA' : '',
  );
  const bad = d.issues.filter((i) => i.severity !== 'info').length;
  document.title = `${bad ? `(${bad}) ` : ''}${c.name} · shardscope`;
  favicon(c.status);
  for (const b of $('views').querySelectorAll('button')) {
    b.setAttribute('aria-selected', String(b.dataset.view === state.view));
    b.querySelector('.badge')?.remove();
    if (b.dataset.view === 'overview' && bad) {
      const worst = d.issues.some((i) => i.severity === 'critical') ? 'critical' : 'warning';
      b.append(h('span', { class: `badge tone-${worst}` }, String(bad)));
    }
    const ing = d.issues.filter((i) => i.source === 'ingest' && i.severity !== 'info');
    if (b.dataset.view === 'ingest' && ing.length) b.append(h('span', { class: `badge tone-${ing.some((i) => i.severity === 'critical') ? 'critical' : 'warning'}` }, String(ing.length)));
    const lc = d.issues.filter((i) => LIFECYCLE_SOURCES.has(i.source) && i.severity !== 'info');
    if (b.dataset.view === 'lifecycle' && lc.length) b.append(h('span', { class: `badge tone-${lc.some((i) => i.severity === 'critical') ? 'critical' : 'warning'}` }, String(lc.length)));
  }
}

function render() {
  renderHeader();
  const main = $('main');
  if (!state.data) {
    main.replaceChildren(h('p', { class: 'empty' }, state.error ? `No data: ${state.error}` : 'Loading…'));
    return;
  }
  const keepScroll = window.scrollY;
  // A poll re-renders everything; keep the cursor in the filter box if it was there.
  const active = document.activeElement?.matches?.('.filters input[type="search"]') ? document.activeElement : null;
  const sel = active ? [active.selectionStart, active.selectionEnd] : null;
  const view = state.tv ? 'overview' : state.view;
  const fn = { overview: viewOverview, nodes: viewNodes, indices: viewIndices, streams: viewStreams, ingest: viewIngest, shards: viewShards, lifecycle: viewLifecycle }[view];
  main.replaceChildren(fn(state.data), footer(state.data));
  window.scrollTo({ top: keepScroll });
  if (active) {
    const again = main.querySelector('.filters input[type="search"]');
    again?.focus();
    if (again && sel[0] != null) again.setSelectionRange(Math.min(sel[0], again.value.length), Math.min(sel[1], again.value.length));
  }
}

function footer(d) {
  const errs = Object.entries(d.sourceErrors ?? {});
  return h(
    'p',
    { class: 'foot' },
    `Source: ${d.source}. The dashboard server samples ${PRODUCT()} every ${d.pollSeconds}s (shards, ${LC()}${isOS() ? '' : ', health report'} every ${d.slowPollSeconds ?? 60}s; pipelines and templates every ${d.metaPollSeconds ?? 300}s). Rates are deltas between samples; history lives in its memory and resets on restart.`,
    errs.length ? h('span', {}, ' Failed calls: ', errs.map(([k, v]) => h('code', {}, `${k}: ${v} `))) : '',
    h('span', { class: 'app-ver' }, h('a', { href: 'https://github.com/dimuskin/shardscope', target: '_blank', rel: 'noopener' }, `shardscope${d.appVersion ? ` v${d.appVersion}` : ''}`)),
  );
}

// ---------- overview ----------
function series(field, nodeId) {
  return (state.hist?.points ?? []).map((p) => ({ t: p.t, v: nodeId ? p.nodes?.[nodeId]?.[field] ?? null : p[field] ?? null }));
}
function lastVal(field) {
  const pts = state.hist?.points ?? [];
  for (let i = pts.length - 1; i >= 0; i--) if (pts[i][field] != null) return pts[i][field];
  return null;
}

function tile({ label, value, unit, sub, tone, spark, active }) {
  return h(
    'div',
    { class: `tile ${active ? 'active' : ''} ${tone ? `tone-${tone}` : ''}` },
    h('div', { class: 'label' }, label),
    h('div', { class: 'value' }, value, unit ? h('small', {}, unit) : ''),
    sub ? h('div', { class: 'sub' }, sub) : '',
    spark ?? '',
  );
}

function viewOverview(d) {
  const c = d.cluster;
  const st = STATUS[c.status] ?? STATUS.unknown;
  const tiers = d.tiers.map((t) => `${t.nodes} ${t.name}`).join(' · ');
  const diskUsed = c.diskTotal ? ((c.diskTotal - c.diskAvailable) / c.diskTotal) * 100 : null;
  const sh = c.shards;
  const shardTone = sh.unassignedPrimary ? 'critical' : sh.unassigned ? 'warning' : sh.relocating || sh.initializing ? 'info' : null;
  const tiles = h(
    'section',
    { class: 'tiles', 'aria-label': 'Cluster totals' },
    tile({ label: statusEl(c.status, 'Cluster health'), value: st.label, sub: `${fmtPct(sh.activePercent)} shards active · ${c.pendingTasks} pending tasks`, tone: st.tone, active: c.status !== 'green' }),
    tile({ label: 'Nodes', value: String(c.nodes), sub: tiers }),
    tile({ label: 'Indexing', value: fmtRate(lastVal('indexRate')), unit: 'ops/s', spark: sparkline(series('indexRate'), { color: '--series-2' }) }),
    tile({ label: 'Search', value: fmtRate(lastVal('searchRate')), unit: 'q/s', spark: sparkline(series('searchRate'), { color: '--series-1' }) }),
    tile({ label: 'Storage', value: fmtBytes(c.storeBytes), sub: `${fmtBytes(c.priBytes)} primary · disk ${fmtPct(diskUsed)} of ${fmtBytes(c.diskTotal, 0)}${c.snapshotBytes ? ` · +${fmtBytes(c.snapshotBytes)} frozen in snapshots` : ''}` }),
    tile({ label: 'Documents', value: fmtNum(c.docs), sub: `${c.indices} indices · ${c.dataStreams} data streams` }),
    tile({ label: 'Shards', value: String(sh.active ?? '—'), sub: `${sh.primaries} primary · ${sh.unassigned} unassigned${sh.relocating ? ` · ${sh.relocating} relocating` : ''}`, tone: shardTone, active: Boolean(shardTone && shardTone !== 'info') }),
    tile({ label: 'JVM heap (data nodes)', value: fmtPct(c.heapAvg), sub: `CPU ${fmtPct(c.cpuAvg)} avg`, spark: sparkline(series('heapAvg'), { color: '--series-3', max: 100 }) }),
  );

  return h(
    'div',
    {},
    tiles,
    issuesSection(d),
    healthReportSection(d),
    h('section', {}, h('div', { class: 'sec-head' }, h('h2', {}, 'Topology'), h('span', { class: 'summary' }, 'click a node for JVM, thread pools, breakers, caches, hot threads')), topology(d)),
    chartsSection(),
    forecastSection(d),
    h(
      'section',
      { class: 'grid-2' },
      h('div', {}, h('div', { class: 'sec-head' }, h('h2', {}, 'Storage by index family'), h('span', { class: 'summary' }, 'area = size on disk incl. replicas')), storagePanel(d)),
      h('div', {}, h('div', { class: 'sec-head' }, h('h2', {}, 'Disk per node'), h('span', { class: 'summary' }, 'ticks: low / high / flood watermarks')), diskPanel(d)),
    ),
    busiestSection(d),
  );
}

// _health_report as one compact line. Non-green indicators are already in
// Attention with their diagnosis; here the symptom is in the hover title.
function healthReportSection(d) {
  const list = d.healthIndicators ?? [];
  if (!list.length) return '';
  const bad = list.filter((i) => i.status !== 'green').length;
  return h(
    'section',
    {},
    h('div', { class: 'sec-head' }, h('h2', {}, 'Health report'), h('span', { class: 'summary' }, bad ? `${bad} of ${list.length} indicators not green · details in Attention` : `all ${list.length} indicators green`)),
    h('div', { class: 'panel health-ok' }, list.map((i) => h('span', { title: i.symptom ?? '' }, statusEl(i.status, i.name.replace(/_/g, ' '))))),
  );
}

function issuesSection(d, { title = 'Attention' } = {}) {
  const list = d.issues;
  const counts = { critical: 0, warning: 0, info: 0 };
  for (const i of list) counts[i.severity]++;
  const summary = Object.entries(counts)
    .filter(([, n]) => n)
    .map(([k, n]) => `${n} ${k === 'ILM' ? LC() : k}`)
    .join(' · ');
  return h(
    'section',
    {},
    h('div', { class: 'sec-head' }, h('h2', {}, title), h('span', { class: 'summary' }, summary || 'nothing to look at')),
    h(
      'div',
      { class: 'panel' },
      list.length
        ? h(
            'ul',
            { class: 'issues' },
            list.map((i) =>
              h(
                'li',
                { class: i.severity === 'critical' ? 'pulse' : '' },
                sevEl(i.severity),
                h('span', { class: 't' }, i.title),
                h('span', { class: 'd' }, i.detail),
                i.hint ? h('span', { class: 'hint' }, i.hint) : '',
              ),
            ),
          )
        : h('div', { class: 'all-clear' }, statusEl('green', ''), 'All health indicators green, no derived issues.'),
    ),
  );
}

function topology(d) {
  return h(
    'div',
    { class: 'topo' },
    d.tiers.map((t) => {
      const nodes = d.nodes.filter((n) => n.tier === t.name);
      const used = t.diskTotal ? ((t.diskTotal - t.diskAvailable) / t.diskTotal) * 100 : null;
      const sub = t.name === 'master' ? `${nodes.length} nodes · heap ${fmtPct(t.heap)}` : t.cache ? `${fmtBytes(t.snapshotBytes)} in snapshots · ${t.shards} shards · cache ${fmtPct(used)}` : `${fmtBytes(t.storeBytes)} · ${t.shards} shards · disk ${fmtPct(used)}`;
      return h(
        'div',
        { class: 'tier-col', style: { '--c': `var(${tierColor(t.name)})` } },
        h('div', { class: 'tier-head' }, h('b', {}, t.name), h('span', {}, sub)),
        h(
          'div',
          { class: 'tier-nodes' },
          nodes.map((n) => {
            const rate = n.isData ? `${fmtRate(n.rates.index)} idx/s · ${fmtRate(n.rates.search)} q/s` : n.isMaster ? 'elected master' : 'master-eligible';
            return h(
              'button',
              { class: 'mini', onclick: () => openDrawer('node', n.id), title: `${n.name} — click for details` },
              h('div', { class: 'row' }, h('span', { class: 'nm' }, n.isMaster ? h('span', { class: 'star', title: 'elected master' }, '★') : '', n.shortName), h('span', { class: 'rt' }, rate)),
              h(
                'div',
                { class: 'meters' },
                'CPU', meter(n.cpu, { tone: usageTone(n.cpu, 80, 95), label: 'CPU' }), h('span', { class: 'num' }, fmtPct(n.cpu)),
                'heap', meter(n.heapPct, { tone: usageTone(n.heapPct, 75, 85), label: 'heap' }), h('span', { class: 'num' }, fmtPct(n.heapPct)),
                n.disk.cache ? h('span', { title: CACHE_NOTE }, 'cache') : 'disk', meter(n.disk.usedPct, { tone: diskTone(n), thresholds: [{ at: n.disk.cache ? n.disk.flood : n.disk.low, label: n.disk.cache ? 'frozen flood stage' : 'low watermark' }], label: n.disk.cache ? 'cache' : 'disk' }), h('span', { class: 'num' }, fmtPct(n.disk.usedPct)),
              ),
            );
          }),
        ),
      );
    }),
  );
}
// Dedicated frozen node: the disk is the searchable-snapshot shared cache.
const CACHE_NOTE = 'Frozen node: this disk is the searchable-snapshot shared cache, allocated up front (~90% on Elastic Cloud), so a high "used" is normal. Low/high watermarks do not apply here; only the frozen flood stage does. The data itself lives in the snapshot repository.';
function cacheNote(n) {
  return h('p', { class: 'dr-note' }, CACHE_NOTE, n.snapshotBytes ? ` Mounted here: ${fmtBytes(n.snapshotBytes)} of snapshot data, ${fmtBytes(n.disk.total - n.disk.available, 0)} of it can be cached.` : '');
}
// Size columns moved from local store bytes to sizeBytes (incl. frozen snapshots).
function migrateSort(s) {
  return s?.key === 'storeBytes' ? { ...s, key: 'sizeBytes' } : s;
}
function diskTone(n) {
  const u = n.disk.usedPct;
  if (u == null) return 'none';
  if (n.disk.cache) return n.disk.flood != null && u >= n.disk.flood ? 'critical' : 'ok';
  if (n.disk.high != null && u >= n.disk.high) return 'critical';
  if (n.disk.low != null && u >= n.disk.low) return 'warning';
  return 'ok';
}

function rangeButtons() {
  return h(
    'div',
    { class: 'ranges', role: 'group', 'aria-label': 'Time range' },
    Object.entries(RANGES).map(([m, l]) =>
      h(
        'button',
        {
          class: 'range',
          'aria-pressed': String(Number(m) === state.range),
          onclick: () => {
            state.range = Number(m);
            store.set('range', state.range);
            load();
          },
        },
        l,
      ),
    ),
  );
}

function chartsSection() {
  const pts = state.hist?.points ?? [];
  const end = pts.at(-1)?.t ?? Date.now();
  const start = end - state.range * 60_000;
  const step = (state.hist?.pollSeconds ?? 20) * 1000;
  const chart = (title, sub, field, color, fmt, unit) =>
    h(
      'div',
      { class: 'panel chart-panel' },
      h('div', { class: 'chart-head' }, h('h3', {}, title), h('span', { class: 'now-v' }, fmt(lastVal(field)), h('small', {}, unit))),
      h('p', { class: 'chart-sub' }, sub),
      pts.length > 1 ? lineChart([{ key: field, label: title, color, values: series(field) }], { start, end, step, format: fmt, unit, label: title }) : h('p', { class: 'empty' }, 'Collecting samples…'),
    );
  return h(
    'section',
    {},
    h('div', { class: 'sec-head' }, h('h2', {}, 'Load'), h('span', { class: 'summary' }, `${pts.length} samples`), h('span', { class: 'spacer' }), rangeButtons()),
    h(
      'div',
      { class: 'grid-charts' },
      chart('Indexing rate', 'index operations per second, primaries + replicas, all nodes', 'indexRate', '--series-2', fmtRate, 'ops/s'),
      chart('Search rate', 'query phase executions per second (one per shard searched)', 'searchRate', '--series-1', fmtRate, 'q/s'),
      chart('Indexing latency', 'average time per index operation', 'indexLatency', '--series-2', (v) => (v == null ? '—' : v.toFixed(2)), 'ms'),
      chart('Search latency', 'average query-phase time per shard', 'queryLatency', '--series-1', (v) => (v == null ? '—' : v.toFixed(1)), 'ms'),
    ),
  );
}

let treemapObserver = null;
function storagePanel(d) {
  const wrap = h('div', { class: 'tm-wrap' });
  const groups = d.families
    .filter((f) => f.bytes > 0)
    .map((f) => {
      const parts = Object.entries(f.tiers)
        .filter(([, b]) => b > 0)
        .sort((a, b) => b[1] - a[1])
        .map(([t, b]) => ({ key: t, value: b, color: tierColor(t) }));
      return {
        name: f.name,
        value: f.bytes,
        parts: parts.length ? parts : [{ key: 'unknown', value: f.bytes, color: '--tier-master' }],
        subtitle: `${fmtBytes(f.bytes)}${f.rate ? ` · ${fmtRate(f.rate)}/s` : ''}`,
        tip: () => [
          f.name,
          `${fmtBytes(f.bytes)} on disk · ${fmtNum(f.docs)} docs`,
          `${f.indices} ${f.indices === 1 ? 'index' : 'indices'}${f.rate ? ` · ingest ${fmtRate(f.rate)} docs/s` : ''}`,
          ...parts.map((p) => `${p.key}: ${fmtBytes(p.value)}`),
          ...(f.orphan ? ['⚠ contains orphaned .ds- indices'] : []),
        ],
      };
    });
  const draw = () => {
    const w = wrap.clientWidth;
    if (!w) return;
    wrap.replaceChildren(
      treemap(groups, {
        width: w,
        height: wrap.clientHeight,
        onClick: (g) => {
          state.idx = { ...state.idx, q: g.name, system: true };
          setView('indices');
        },
      }),
    );
  };
  requestAnimationFrame(draw);
  treemapObserver?.disconnect();
  treemapObserver = new ResizeObserver(() => requestAnimationFrame(draw));
  treemapObserver.observe(wrap);
  const tiersPresent = [...new Set(d.families.flatMap((f) => Object.keys(f.tiers)))];
  return h(
    'div',
    { class: 'panel' },
    wrap,
    h('div', { class: 'legend' }, tiersPresent.map((t) => h('span', {}, h('i', { class: 'sq', style: { '--c': `var(${tierColor(t)})` } }), t)), h('span', { class: 'muted' }, 'click a block to list its indices')),
  );
}

function diskPanel(d) {
  const data = d.nodes.filter((n) => n.isData);
  return h(
    'div',
    { class: 'panel' },
    h(
      'div',
      { class: 'bars' },
      data.map((n) =>
        hoverTip(
          h(
            'div',
            { class: 'bar-row', style: { '--c': `var(${tierColor(n.tier)})` } },
            h('span', { class: 'nm' }, n.shortName, n.disk.cache ? h('span', { class: 'muted' }, ' · cache') : ''),
            meter(n.disk.usedPct, {
              thresholds: [
                { at: n.disk.low, label: 'low' },
                { at: n.disk.high, label: 'high' },
                { at: n.disk.flood, label: 'flood' },
              ],
              label: `${n.shortName} disk`,
            }),
            h('span', { class: 'v' }, `${fmtBytes(n.disk.total - n.disk.available, 0)} / ${fmtBytes(n.disk.total, 0)}`),
          ),
          () => [
            n.name,
            `${fmtPct(n.disk.usedPct)} used · ${fmtBytes(n.disk.available)} free`,
            n.disk.cache ? `frozen flood stage ${n.disk.flood?.toFixed(1)}% (low/high don't apply)` : `watermarks: low ${n.disk.low?.toFixed(1)}% · high ${n.disk.high?.toFixed(1)}% · flood ${n.disk.flood?.toFixed(1)}%`,
            n.disk.cache ? `${n.shards.total} shards · ${fmtBytes(n.snapshotBytes)} in snapshots · disk is shared cache` : `${n.shards.total} shards · ${fmtBytes(n.storeBytes)} index data`,
          ],
        ),
      ),
    ),
    h('div', { class: 'legend' }, [...new Set(data.map((n) => n.tier))].map((t) => h('span', {}, h('i', { class: 'sq', style: { '--c': `var(${tierColor(t)})` } }), t))),
  );
}

// ---------- nodes ----------
function viewNodes(d) {
  const pts = state.hist?.points ?? [];
  const start = pts[0]?.t;
  const end = pts.at(-1)?.t;
  const out = h('div', {});
  for (const t of d.tiers) {
    const nodes = d.nodes.filter((n) => n.tier === t.name);
    out.append(
      h(
        'section',
        {},
        h('div', { class: 'sec-head' }, tierChip(t.name), h('span', { class: 'summary' }, `${nodes.length} nodes${t.name !== 'master' ? ` · ${fmtBytes(t.storeBytes)} · ${t.shards} shards · ${fmtRate(t.indexRate)} idx/s` : ''}`)),
        h('div', { class: 'nodes-grid' }, nodes.map((n) => nodeCard(n, { start, end }))),
      ),
    );
  }
  out.append(h('section', {}, h('div', { class: 'sec-head' }, h('h2', {}, 'Shard balance'), h('span', { class: 'summary' }, 'primaries / replicas per data node')), shardBalance(d)));
  if (state.focusNode) {
    requestAnimationFrame(() => {
      document.getElementById(`node-${state.focusNode}`)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      state.focusNode = null;
    });
  }
  return out;
}

function nodeCard(n, win) {
  const tp = n.threadPool;
  const rej = (tp.write.rejected ?? 0) + (tp.search.rejected ?? 0);
  const kv = (k, v, bad) => h('div', {}, h('div', { class: 'k' }, k), h('div', { class: `v ${bad ? 'bad' : ''}` }, v));
  const cpuS = series('cpu', n.id);
  const heapS = series('heap', n.id);
  return h(
    'article',
    { class: `ncard ${state.focusNode === n.id ? 'focus' : ''}`, id: `node-${n.id}`, style: { '--c': `var(${tierColor(n.tier)})` }, onclick: () => openDrawer('node', n.id), title: 'Click for details' },
    h(
      'div',
      { class: 'head' },
      h('div', {}, h('div', { class: 'nm' }, n.isMaster ? h('span', { class: 'star', title: 'elected master' }, '★') : '', n.shortName), h('div', { class: 'sub' }, [n.version && `v${n.version}`, n.host, n.k8sNode && `on ${n.k8sNode}`].filter(Boolean).join(' · '))),
      h('div', { class: 'roles' }, n.roles.map((r) => h('span', { class: 'tag', title: r }, r.replace('data_', '')))),
    ),
    h(
      'div',
      { class: 'gauges' },
      h('span', { class: 'k' }, 'CPU'), meter(n.cpu, { tone: usageTone(n.cpu, 80, 95) }), h('span', { class: 'num' }, `${fmtPct(n.cpu)} · ${n.load1 ?? '—'}`),
      h('span', { class: 'k' }, 'Heap'), meter(n.heapPct, { tone: usageTone(n.heapPct, 75, 85) }), h('span', { class: 'num' }, `${fmtPct(n.heapPct)} of ${fmtBytes(n.heapMax)}`),
      h('span', { class: 'k', title: 'old gen / heap — what survives GC' }, 'Old gen'), meter(n.memoryPressure, { tone: usageTone(n.memoryPressure, 75, 85) }), h('span', { class: 'num' }, `${fmtPct(n.memoryPressure)} pressure`),
      h('span', { class: 'k' }, 'RAM'), meter(n.ramPct, { tone: 'ok' }), h('span', { class: 'num' }, `${fmtPct(n.ramPct)} of ${fmtBytes(n.ramTotal, 0)}`),
      h('span', { class: 'k', title: n.disk.cache ? CACHE_NOTE : null }, n.disk.cache ? 'Cache' : 'Disk'), meter(n.disk.usedPct, { tone: diskTone(n), thresholds: [{ at: n.disk.low }, { at: n.disk.high }, { at: n.disk.flood }] }), h('span', { class: 'num' }, `${fmtPct(n.disk.usedPct)} of ${fmtBytes(n.disk.total, 0)}`),
    ),
    n.disk.cache ? cacheNote(n) : '',
    h(
      'div',
      { class: 'sparks' },
      h('div', {}, h('div', { class: 'lbl' }, h('span', {}, 'CPU'), h('span', {}, `max ${fmtPct(Math.max(...cpuS.map((p) => p.v ?? 0)))}`)), sparkline(cpuS, { color: '--series-1', max: 100, ...win })),
      h('div', {}, h('div', { class: 'lbl' }, h('span', {}, 'Heap'), h('span', {}, `max ${fmtPct(Math.max(...heapS.map((p) => p.v ?? 0)))}`)), sparkline(heapS, { color: '--series-3', max: 100, ...win })),
    ),
    h(
      'div',
      { class: 'kv' },
      n.isData
        ? [
            kv('Shards', `${n.shards.primaries}p / ${n.shards.replicas}r`),
            kv('Docs', fmtNum(n.docs)),
            n.disk.cache ? kv('Snapshot data', fmtBytes(n.snapshotBytes)) : kv('Index data', fmtBytes(n.storeBytes)),
            kv('Indexing', `${fmtRate(n.rates.index)}/s`),
            kv('Search', `${fmtRate(n.rates.search)}/s`),
            kv('Idx / query', `${n.rates.indexLatency == null ? '—' : n.rates.indexLatency.toFixed(2)} / ${n.rates.queryLatency == null ? '—' : n.rates.queryLatency.toFixed(n.rates.queryLatency < 10 ? 1 : 0)} ms`),
            kv('Write pool', `${tp.write.active ?? 0}a ${tp.write.queue ?? 0}q`, tp.write.queue > 50),
            kv('Search pool', `${tp.search.active ?? 0}a ${tp.search.queue ?? 0}q`, tp.search.queue > 50),
            kv('Segments', `${fmtNum(n.segments)}${n.mergesCurrent ? ` · ${n.mergesCurrent} merging` : ''}`),
          ]
        : [kv('Role', n.isMaster ? 'elected master' : 'master-eligible'), kv('Heap max', fmtBytes(n.heapMax)), kv('Load 1m', String(n.load1 ?? '—'))],
      kv('Rejected', `${fmtNum(rej)} total`, n.recent.writeRejected > 0 || n.recent.searchRejected > 0),
      kv('Breakers', `${n.breakersTripped} tripped`, n.recent.breakersTripped > 0),
      kv('Uptime', fmtDur(n.uptimeMs)),
    ),
  );
}

function shardBalance(d) {
  const data = d.nodes.filter((n) => n.isData);
  const max = Math.max(...data.map((n) => n.shards.total), 1);
  return h(
    'div',
    { class: 'panel' },
    h(
      'div',
      { class: 'bars' },
      data.map((n) =>
        hoverTip(
          h(
            'div',
            { class: 'bar-row' },
            h('span', { class: 'nm' }, n.shortName),
            h(
              'div',
              { class: 'stack' },
              h('i', { style: { width: `${(n.shards.primaries / max) * 100}%`, '--c': 'var(--series-1)' } }),
              h('i', { style: { width: `${(n.shards.replicas / max) * 100}%`, '--c': 'var(--series-3)' } }),
            ),
            h('span', { class: 'v' }, `${n.shards.primaries}p + ${n.shards.replicas}r = ${n.shards.total}`),
          ),
          () => [n.name, `${n.shards.primaries} primaries · ${n.shards.replicas} replicas`, `${fmtBytes(n.shards.bytes)} in shards`, `limit ${d.cluster.shards.maxPerNode} per node`],
        ),
      ),
    ),
    h('div', { class: 'legend' }, h('span', {}, h('i', { class: 'sq', style: { '--c': 'var(--series-1)' } }), 'primaries'), h('span', {}, h('i', { class: 'sq', style: { '--c': 'var(--series-3)' } }), 'replicas')),
  );
}

// ---------- tables ----------
function sortable(cols, sort, onSort) {
  return h(
    'thead',
    {},
    h(
      'tr',
      {},
      cols.map((c) =>
        h(
          'th',
          {
            class: `${c.r ? 'r' : ''} ${sort.key === c.key ? 'sorted' : ''}`,
            'data-sort': c.key ? '' : null,
            onclick: c.key ? () => onSort(c.key) : null,
            title: c.title ?? null,
          },
          c.label,
          sort.key === c.key ? (sort.dir > 0 ? ' ↑' : ' ↓') : '',
        ),
      ),
    ),
  );
}
function sorter(sort) {
  return (a, b) => {
    const va = a[sort.key];
    const vb = b[sort.key];
    if (va == null && vb == null) return 0;
    if (va == null) return 1;
    if (vb == null) return -1;
    return (typeof va === 'string' ? va.localeCompare(vb) : va - vb) * sort.dir;
  };
}
function cellBar(text, frac, color) {
  return h('div', { class: 'cellbar' }, text, h('i', { style: { width: `${Math.max(0, Math.min(1, frac)) * 100}%`, '--c': `var(${color})` } }));
}

function deletesCell(i) {
  if (i.deletesInMs != null) return i.deletesInMs <= 0 ? h('span', { class: 'tag' }, 'due') : fmtDur(i.deletesInMs);
  if (i.orphan) return h('span', { class: 'tag warn', title: `no data stream, no ${LC()} — never deleted` }, 'never');
  return h('span', { class: 'muted' }, '—');
}

function lifecycleCell(i) {
  if (i.orphan) return h('span', { class: 'tag warn', title: 'Backing index not owned by any data stream' }, 'ORPHAN');
  if (i.ilm?.error) return h('span', { class: 'tag crit', title: i.ilm.error.reason ?? '' }, `${LC()} ERROR ${i.ilm.error.failedStep ?? ''}`);
  if (i.ilm) return h('span', {}, h('span', { class: 'tag' }, i.ilm.phase ?? '?'), ' ', h('span', { class: 'muted' }, `${i.ilm.policy} · ${fmtDur(i.ilm.ageMs)}`));
  if (i.managedBy === 'DSL') return h('span', { class: 'tag' }, 'DSL');
  return h('span', { class: 'muted' }, 'none');
}

function viewIndices(d) {
  const f = state.idx;
  const q = f.q.trim().toLowerCase();
  const problems = (i) => i.health !== 'green' || i.orphan || i.ilm?.error || i.status !== 'open';
  let rows = d.indices.filter((i) => (f.system || !i.system) && (!q || i.name.toLowerCase().includes(q) || i.family.toLowerCase().includes(q)) && (!f.tier || i.tiers.includes(f.tier)) && (!f.problems || problems(i)));
  rows = rows.map((i) => ({ ...i, tierKey: i.tiers.join('+'), lifeKey: i.ilm ? `${i.ilm.policy}/${i.ilm.phase}` : i.managedBy, shardsKey: i.pri * (1 + i.rep), searchKey: i.ops?.search ?? null }));
  const maxSearch = Math.max(...rows.map((i) => i.searchKey ?? 0), 0.001);
  rows.sort(sorter(state.idxSort));
  const maxBytes = Math.max(...rows.map((i) => i.sizeBytes ?? i.storeBytes), 1);
  const maxRate = Math.max(...rows.map((i) => i.rate ?? 0), 1);
  const totalBytes = rows.reduce((s, i) => s + (i.sizeBytes ?? i.storeBytes), 0);
  const totalDocs = rows.reduce((s, i) => s + i.docs, 0);

  const save = () => {
    store.set('idxFilters', state.idx);
    state.idxShown = PAGE;
    render();
  };
  const filters = h(
    'form',
    { class: 'filters', onsubmit: (e) => e.preventDefault() },
    searchInput(f.q, (v) => ((state.idx.q = v), save())),
    h(
      'select',
      { onchange: (e) => ((state.idx.tier = e.target.value), save()), 'aria-label': 'Tier' },
      h('option', { value: '' }, 'All tiers'),
      d.tiers.filter((t) => t.name !== 'master').map((t) => h('option', { value: t.name, selected: f.tier === t.name }, t.name)),
    ),
    h('label', {}, h('input', { type: 'checkbox', checked: f.system, onchange: (e) => ((state.idx.system = e.target.checked), save()) }), 'Show system indices'),
    h('label', {}, h('input', { type: 'checkbox', checked: f.problems, onchange: (e) => ((state.idx.problems = e.target.checked), save()) }), 'Only problems'),
    h('span', { class: 'muted' }, `${rows.length} indices · ${fmtNum(totalDocs)} docs · ${fmtBytes(totalBytes)}`),
  );
  const onSort = (key) => {
    state.idxSort = { key, dir: state.idxSort.key === key ? -state.idxSort.dir : typeof rows[0]?.[key] === 'string' ? 1 : -1 };
    store.set('idxSort', state.idxSort);
    render();
  };
  const cols = [
    { label: 'Index', key: 'name' },
    { label: 'Health', key: 'health' },
    { label: 'Tier', key: 'tierKey' },
    { label: 'Lifecycle', key: 'lifeKey' },
    { label: 'Shards', key: 'shardsKey', r: true, title: 'primaries × (1 + replicas)' },
    { label: 'Docs', key: 'docs', r: true },
    { label: 'Ingest', key: 'rate', r: true, title: 'primary docs/s, averaged over the last 5 min' },
    { label: 'Search', key: 'searchKey', r: true, title: 'shard queries/s, last 5 min' },
    { label: 'Size', key: 'sizeBytes', r: true, title: 'incl. replicas; ❄ = searchable snapshot on frozen: full size in the repository, only cache on local disk' },
    { label: 'Largest shard', key: 'maxShardBytes', r: true },
    { label: 'Created', key: 'createdAt', r: true },
    { label: 'Deletes in', key: 'deletesInMs', r: true, title: 'when the lifecycle policy deletes it' },
  ];
  const shown = rows.slice(0, state.idxShown);
  return h(
    'section',
    {},
    filters,
    h(
      'div',
      { class: 'table-wrap' },
      h(
        'table',
        {},
        sortable(cols, state.idxSort, onSort),
        h(
          'tbody',
          {},
          shown.map((i) =>
            h(
              'tr',
              {},
              h('td', { class: 'name' }, idxLink(i.name), i.dataStream ? h('small', {}, `${i.isWriteIndex ? '✎ write index of ' : ''}${i.dataStream}`) : ''),
              h('td', {}, statusEl(i.health ?? 'unknown', i.status === 'open' ? null : i.status)),
              h('td', {}, i.tiers.map((t) => tierChip(t))),
              h('td', {}, lifecycleCell(i)),
              h('td', { class: 'r num' }, `${i.pri}×${1 + i.rep}`),
              h('td', { class: 'r num' }, fmtNum(i.docs)),
              h('td', { class: 'r num' }, i.rate ? cellBar(`${fmtRate(i.rate)}/s`, i.rate / maxRate, '--series-2') : h('span', { class: 'muted' }, '—')),
              h('td', { class: 'r num' }, i.searchKey ? cellBar(`${fmtRate(i.searchKey)}/s`, i.searchKey / maxSearch, '--series-1') : h('span', { class: 'muted' }, '—')),
              h('td', { class: 'r num', title: i.partial ? `${fmtBytes(i.datasetBytes)} in the snapshot repository · ${fmtBytes(i.storeBytes)} on local disk` : null }, cellBar(i.partial ? `❄ ${fmtBytes(i.sizeBytes)}` : fmtBytes(i.sizeBytes ?? i.storeBytes), (i.sizeBytes ?? i.storeBytes) / maxBytes, i.partial ? '--series-3' : '--series-1')),
              h('td', { class: 'r num' }, i.maxShardBytes == null ? '—' : h('span', { class: i.maxShardBytes > 50 * 1024 ** 3 ? 'tag warn' : '' }, fmtBytes(i.maxShardBytes))),
              h('td', { class: 'r num muted' }, fmtDate(i.createdAt)),
              h('td', { class: 'r num' }, deletesCell(i)),
            ),
          ),
        ),
      ),
      rows.length > shown.length ? h('div', { class: 'more' }, h('button', { class: 'link', onclick: () => ((state.idxShown += PAGE), render()) }, `Show ${Math.min(PAGE, rows.length - shown.length)} more of ${rows.length - shown.length}`)) : '',
      rows.length ? '' : h('p', { class: 'empty' }, 'No indices match.'),
    ),
  );
}

function searchInput(value, onChange) {
  let timer;
  const el = h('input', { type: 'search', placeholder: 'Filter by name…', value, 'aria-label': 'Filter' });
  el.addEventListener('input', () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      onChange(el.value);
    }, 200);
  });
  return el;
}

function freshness(ms) {
  if (ms == null) return h('span', { class: 'muted' }, 'never');
  if (ms < -5 * 60_000) return h('span', { class: 'fresh status tone-warning' }, h('i', { class: 'dot square' }), `${fmtDur(ms)} in future`);
  const tone = ms < 5 * 60_000 ? 'ok' : ms < 3600_000 ? 'info' : 'none';
  const shape = tone === 'ok' ? '' : 'ring';
  return h('span', { class: `fresh status tone-${tone}` }, h('i', { class: `dot ${shape}` }), `${fmtDur(ms)} ago`);
}

function viewStreams(d) {
  const f = state.ds;
  const q = f.q.trim().toLowerCase();
  let rows = d.dataStreams.filter((s) => (f.hidden || !s.hidden) && (!q || s.name.toLowerCase().includes(q)));
  rows = rows.map((s) => ({ ...s, lifeKey: s.ilmPolicy ?? s.managedBy ?? '', ago: s.lastWriteAgoMs ?? Infinity, perDay: s.forecast?.bytesPerDay ?? null, pipelineKey: s.pipeline?.default ?? s.pipeline?.final ?? null }));
  const maxDay = Math.max(...rows.map((s) => s.perDay ?? 0), 1);
  rows.sort(sorter(state.dsSort));
  const maxBytes = Math.max(...rows.map((s) => s.sizeBytes ?? s.storeBytes ?? 0), 1);
  const maxRate = Math.max(...rows.map((s) => s.rate ?? 0), 1);
  const save = () => (store.set('dsFilters', state.ds), render());
  const onSort = (key) => {
    state.dsSort = { key, dir: state.dsSort.key === key ? -state.dsSort.dir : typeof rows[0]?.[key] === 'string' ? 1 : -1 };
    store.set('dsSort', state.dsSort);
    render();
  };
  const cols = [
    { label: 'Data stream', key: 'name' },
    { label: 'Health', key: 'status' },
    { label: 'Last write', key: 'ago', title: 'newest @timestamp in the stream' },
    { label: 'Ingest', key: 'rate', r: true, title: 'primary docs/s, last 5 min' },
    { label: 'Size', key: 'sizeBytes', r: true, title: 'local disk + frozen backing indices in the snapshot repository (❄)' },
    { label: 'Per day', key: 'perDay', r: true, title: 'disk added per day incl. replicas, at the current ingest rate' },
    { label: 'Backing', key: 'backingCount', r: true },
    { label: 'Gen', key: 'generation', r: true },
    { label: 'Retention', key: 'lifeKey' },
    { label: 'Pipeline', key: 'pipelineKey', title: 'index.default_pipeline (and final_pipeline) of the write index' },
    { label: 'Template', key: 'template' },
  ];
  const table = h(
    'section',
    {},
    h(
      'form',
      { class: 'filters', onsubmit: (e) => e.preventDefault() },
      searchInput(f.q, (v) => ((state.ds.q = v), save())),
      h('label', {}, h('input', { type: 'checkbox', checked: f.hidden, onchange: (e) => ((state.ds.hidden = e.target.checked), save()) }), 'Show hidden / system streams'),
      h('span', { class: 'muted' }, `${rows.length} data streams · ${fmtRate(rows.reduce((s, r) => s + (r.rate ?? 0), 0))} docs/s`),
    ),
    h(
      'div',
      { class: 'table-wrap' },
      h(
        'table',
        {},
        sortable(cols, state.dsSort, onSort),
        h(
          'tbody',
          {},
          rows.map((s) =>
            h(
              'tr',
              {},
              h('td', { class: 'name' }, h('button', { class: 'link mono', onclick: () => openDrawer('datastream', s.name) }, s.name), s.writeIndex ? h('small', {}, '✎ ', h('button', { class: 'link', onclick: () => openDrawer('index', s.writeIndex) }, s.writeIndex)) : ''),
              h('td', {}, statusEl(s.status || 'unknown')),
              h('td', {}, freshness(s.lastWriteAgoMs)),
              h('td', { class: 'r num' }, s.rate ? cellBar(`${fmtRate(s.rate)}/s`, s.rate / maxRate, '--series-2') : h('span', { class: 'muted' }, '—')),
              h('td', { class: 'r num', title: s.snapshotBytes ? `${fmtBytes(s.storeBytes)} on local disk + ❄ ${fmtBytes(s.snapshotBytes)} frozen in the snapshot repository` : null }, cellBar(`${s.snapshotBytes ? '❄ ' : ''}${fmtBytes(s.sizeBytes ?? s.storeBytes)}`, (s.sizeBytes ?? s.storeBytes ?? 0) / maxBytes, '--series-1')),
              h('td', { class: 'r num' }, s.perDay ? cellBar(fmtBytes(s.perDay), s.perDay / maxDay, '--series-2') : h('span', { class: 'muted' }, '—')),
              h('td', { class: 'r num' }, String(s.backingCount)),
              h('td', { class: 'r num muted' }, String(s.generation ?? '—')),
              h(
                'td',
                { class: 'retention' },
                s.ilmPolicy
                  ? h('span', {}, h('span', { class: 'tag' }, LC()), ' ', s.ilmPolicy, s.policyText ? h('small', {}, s.policyText) : '')
                  : s.managedBy === 'Data stream lifecycle'
                    ? h('span', {}, h('span', { class: 'tag' }, 'DSL'), ' ', s.retention ? `keep ${s.retention}` : h('span', { class: 'tag warn' }, 'no retention'))
                    : h('span', { class: 'muted' }, s.managedBy ?? 'none'),
              ),
              h(
                'td',
                {},
                s.pipeline?.default ? pipeLink(s.pipeline.default) : '',
                s.pipeline?.final ? [s.pipeline.default ? ' ' : '', h('small', { class: 'muted' }, 'final '), pipeLink(s.pipeline.final)] : '',
                !s.pipeline ? h('span', { class: 'muted' }, '—') : '',
              ),
              h('td', { class: 'muted mono' }, s.template ?? '—'),
            ),
          ),
        ),
      ),
      rows.length ? '' : h('p', { class: 'empty' }, 'No data streams match.'),
    ),
  );
  return table;
}

// ---------- ingest ----------
// Three validated categorical slots; anything past them folds into "Other".
const SERIES = ['--series-1', '--series-2', '--series-3'];

function legend(items) {
  return h('div', { class: 'legend' }, items.map((s) => h('span', {}, h('i', { style: { '--c': `var(${s.color})` } }), s.label)));
}

// Top-3 entities by their latest value → own colour (ordered by name so a
// colour sticks to its entity), the rest summed into "Other".
function topSeries(pts, keysOf, valueOf, labelOf) {
  const last = {};
  for (const p of pts.slice(-15)) for (const k of keysOf(p)) last[k] = Math.max(last[k] ?? 0, valueOf(p, k) ?? 0);
  const ranked = Object.entries(last)
    .filter(([, v]) => v > 0)
    .sort((a, b) => b[1] - a[1]);
  const top = ranked
    .slice(0, ranked.length > SERIES.length ? SERIES.length - 1 : SERIES.length)
    .map(([k]) => k)
    .sort();
  const rest = ranked.map(([k]) => k).filter((k) => !top.includes(k));
  const series = top.map((k, i) => ({ key: k, label: labelOf(k), color: SERIES[i], values: pts.map((p) => ({ t: p.t, v: valueOf(p, k) ?? null })) }));
  if (rest.length) {
    series.push({
      key: '_other',
      label: `Other (${rest.length})`,
      color: '--neutral',
      values: pts.map((p) => ({ t: p.t, v: rest.reduce((s, k) => s + (valueOf(p, k) ?? 0), 0) })),
    });
  }
  return series;
}

function multiChart(title, sub, series, { start, end, step, fmt, unit, nowText }) {
  return h(
    'div',
    { class: 'panel chart-panel' },
    h('div', { class: 'chart-head' }, h('h3', {}, title), h('span', { class: 'now-v' }, nowText ?? '', h('small', {}, unit))),
    h('p', { class: 'chart-sub' }, sub),
    series.length && series.some((s) => s.values.filter((p) => p.v != null).length > 1)
      ? [lineChart(series, { start, end, step, format: fmt, unit, label: title }), series.length > 1 ? legend(series) : '']
      : h('p', { class: 'empty' }, 'Collecting samples…'),
  );
}

function pipeLink(name, cls = 'link mono') {
  return h('button', { class: cls, onclick: () => openDrawer('pipeline', name) }, name);
}

// "11 data streams · 1 index", "called by geoip", "client request"…
function entryText(p) {
  const u = p.usedBy;
  const parts = [];
  if (u.dataStreams.length) parts.push(`${u.dataStreams.length} data ${u.dataStreams.length === 1 ? 'stream' : 'streams'}`);
  if (u.indices.length) parts.push(`${u.indices.length} ${u.indices.length === 1 ? 'index' : 'indices'}`);
  if (p.calledBy.length) parts.push(h('span', {}, 'called by ', p.calledBy.map((c, i) => [i ? ', ' : '', pipeLink(c)])));
  if (!parts.length && p.entry === 'request') parts.push(h('span', { title: 'Not set on any index and not called by another pipeline: the client names it per request (?pipeline=) — e.g. an Elastic Agent / Beats / Logstash output' }, 'per request'));
  if (u.templates.length) parts.push(h('span', { class: 'muted', title: u.templates.map((t) => `${t.template}${t.via ? ` (via ${t.via})` : ''} → ${t.patterns.join(', ')}`).join('\n') }, `${u.templates.length} ${u.templates.length === 1 ? 'template' : 'templates'}`));
  if (!parts.length) return h('span', { class: 'muted' }, '—');
  return h('span', {}, parts.map((x, i) => [i ? ' · ' : '', x]));
}

function viewIngest(d) {
  const g = d.ingest;
  const t = g.totals;
  const pts = state.hist?.points ?? [];
  const end = pts.at(-1)?.t ?? Date.now();
  const start = end - state.range * 60_000;
  const step = (state.hist?.pollSeconds ?? 20) * 1000;
  const issues = d.issues.filter((i) => i.source === 'ingest' && !i.title.startsWith('Processor failing silently'));
  const silentList = g.pipelines.flatMap((p) => p.silent.map((s) => ({ ...s, pipeline: p.name })));

  const tiles = h(
    'div',
    { class: 'tiles', 'aria-label': 'Ingest totals' },
    tile({ label: 'Through pipelines', value: fmtRate(t.rate), unit: 'docs/s', sub: `on ${t.receivingNodes} of ${t.ingestNodes} ingest nodes`, spark: sparkline(series('pipeRate'), { color: '--series-2' }) }),
    tile({ label: 'Time per doc', value: t.msPerDoc == null ? '—' : t.msPerDoc < 1 ? (t.msPerDoc * 1000).toFixed(0) : t.msPerDoc.toFixed(2), unit: t.msPerDoc != null && t.msPerDoc < 1 ? 'µs' : 'ms', sub: 'all pipelines a doc passes, avg', spark: sparkline(series('pipeLatency'), { color: '--series-1' }) }),
    tile({ label: 'Failed, 15 min', value: fmtNum(t.failedRecent), sub: 'documents rejected by a pipeline', tone: t.failedRecent ? 'critical' : null, active: t.failedRecent > 0 }),
    tile({ label: 'Silent failures', value: String(t.silent), sub: t.silent ? 'processors failing under ignore_failure' : 'no ignore_failure processor failing', tone: t.silent ? 'warning' : null }),
    tile({ label: 'Pipelines', value: `${t.active}`, unit: t.defined != null ? `active / ${t.defined}` : 'active', sub: `${t.custom} custom · ${(t.defined ?? 0) - t.custom} built-in` }),
  );

  const perPipe = topSeries(pts, (p) => Object.keys(p.pipes ?? {}), (p, k) => p.pipes?.[k], (k) => k);
  const nodeName = Object.fromEntries(g.nodes.map((n) => [n.id, short(n.name)]));
  const perNode = topSeries(pts, (p) => Object.keys(p.nodes ?? {}), (p, k) => p.nodes?.[k]?.pipeRate, (k) => nodeName[k] ?? k);
  const charts = h(
    'section',
    {},
    h('div', { class: 'sec-head' }, h('h2', {}, 'Load'), h('span', { class: 'summary' }, `${pts.length} samples`), h('span', { class: 'spacer' }), rangeButtons()),
    h(
      'div',
      { class: 'grid-charts' },
      multiChart('Docs/s per pipeline', 'a nested pipeline counts the docs its caller sends it, so lines can overlap', perPipe, { start, end, step, fmt: fmtRate, unit: 'docs/s', nowText: fmtRate(t.rate) }),
      multiChart('Docs/s per node', 'ingest runs on the node that received the bulk request', perNode, { start, end, step, fmt: fmtRate, unit: 'docs/s', nowText: fmtRate(t.rate) }),
    ),
  );

  return h('div', {}, tiles, issues.length ? issuesSection({ issues }, { title: 'Ingest problems' }) : '', routingSection(g), charts, pipelinesTable(g), silentList.length ? silentSection(silentList) : '', nodesIngestSection(g), geoipSection(g), availabilityNote(g));
}

// How documents reach each entry pipeline, and where that pipeline sends them on.
function routingSection(g) {
  const rows = g.pipelines.filter((p) => p.usedBy.dataStreams.length || p.usedBy.indices.length || (p.entry === 'request' && p.count > 0));
  const byName = new Map(g.pipelines.map((p) => [p.name, p]));
  const chips = (items, max, cls) => {
    const shown = items.slice(0, max);
    return [
      ...shown.map((x) => h('span', { class: `rt-chip ${cls ?? ''}`, title: x.title ?? '' }, x.el)),
      items.length > max ? h('span', { class: 'rt-chip more', title: items.slice(max).map((x) => x.text).join('\n') }, `+${items.length - max}`) : '',
    ];
  };
  return h(
    'section',
    {},
    h('div', { class: 'sec-head' }, h('h2', {}, 'Routing'), h('span', { class: 'summary' }, 'where documents come from → the pipeline that runs first → what it hands them to')),
    rows.length
      ? h(
          'div',
          { class: 'panel routes' },
          rows.map((p) => {
            const u = p.usedBy;
            const src = [
              ...u.indices.map((x) => ({ text: x.name, title: 'plain index (not a data stream)', el: [x.orphan ? h('span', { class: 'tag warn', title: 'backing-style index that no data stream owns' }, 'orphan') : h('span', { class: 'tag' }, 'index'), ' ', idxLink(x.name), x.as === 'final' ? h('small', {}, ' final') : '', x.rate ? h('small', {}, ` ${fmtRate(x.rate)}/s`) : ''] })),
              ...u.dataStreams
                .sort((a, b) => (b.rate ?? 0) - (a.rate ?? 0))
                .map((x) => ({ text: x.name, el: [h('button', { class: 'link mono', onclick: () => openDrawer('datastream', x.name) }, x.name), x.as === 'final' ? h('small', {}, ' final') : '', x.rate ? h('small', {}, ` ${fmtRate(x.rate)}/s`) : ''] })),
            ];
            if (!src.length) src.push({ text: 'request', el: h('span', { class: 'muted', title: '?pipeline= on the bulk/index request, or a shipper setting' }, 'client request (?pipeline=)') });
            const next = [
              ...p.calls.map((c) => {
                const callee = byName.get(c.name);
                return {
                  text: c.name,
                  el: [
                    c.dynamic ? h('span', { class: 'mono' }, c.name) : pipeLink(c.name),
                    c.share != null ? h('small', {}, ` ${(c.share * 100).toFixed(0)}% of docs`) : '',
                    c.conditional ? h('span', { class: 'tag', title: c.conditional }, 'if') : '',
                    c.onFailure ? h('span', { class: 'tag' }, 'on_failure') : '',
                    c.exists === false ? h('span', { class: c.ignoreMissing ? 'tag' : 'tag crit' }, c.ignoreMissing ? 'missing, ignored' : 'MISSING') : '',
                    callee?.calls?.length ? h('small', {}, ` → ${callee.calls.map((x) => x.name).join(', ')}`) : '',
                  ],
                };
              }),
              ...p.reroutes.map((r) => ({ text: r, el: [h('span', { class: 'tag' }, 'reroute'), ' ', h('span', { class: 'mono' }, r)] })),
            ];
            const warn = p.silent.length || p.failedRecent || p.defined === false;
            return h(
              'div',
              { class: 'route' },
              h('div', { class: 'rt-src' }, chips(src, 6)),
              h('span', { class: 'rt-arrow', 'aria-hidden': 'true' }, '→'),
              h(
                'div',
                { class: `rt-pipe ${warn ? 'warn' : ''}` },
                p.defined === false ? h('span', { class: 'mono' }, p.name) : pipeLink(p.name),
                h('small', {}, [p.rate ? `${fmtRate(p.rate)} docs/s` : 'idle', p.msPerDoc != null ? `${fmtPerDoc(p.msPerDoc)}/doc` : '', p.processorCount ? `${p.processorCount} processors` : ''].filter(Boolean).join(' · ')),
                p.defined === false ? h('span', { class: 'tag crit' }, 'does not exist') : '',
                p.silent.length ? h('span', { class: 'tag warn', title: p.silent.map((s) => `#${s.index} ${s.type} ${s.summary}: ${s.pct.toFixed(1)}%`).join('\n') }, `${p.silent.length} silent`) : '',
                p.failedRecent ? h('span', { class: 'tag crit' }, `${fmtNum(p.failedRecent)} failed`) : '',
              ),
              next.length ? [h('span', { class: 'rt-arrow', 'aria-hidden': 'true' }, '→'), h('div', { class: 'rt-next' }, chips(next, 6))] : '',
            );
          }),
        )
      : h('div', { class: 'panel' }, h('p', { class: 'empty' }, g.available.usage ? 'No index or data stream sends documents through a pipeline, and no pipeline has run since the nodes started.' : 'Index settings not loaded yet.')),
  );
}

function pipelinesTable(g) {
  const f = state.ing;
  const q = f.q.trim().toLowerCase();
  const live = (p) => p.status !== 'unused' || p.usedBy.dataStreams.length || p.usedBy.indices.length || p.defined === false || p.silent.length;
  // Default: everything custom plus built-ins that do something here; "all" adds the idle built-ins.
  let rows = g.pipelines.filter((p) => (f.all || !p.managed || live(p)) && (!q || p.name.toLowerCase().includes(q) || (p.description ?? '').toLowerCase().includes(q)));
  rows = rows.map((p) => ({ ...p, silentPct: p.silent.reduce((m, s) => Math.max(m, s.pct), 0) || null, entryKey: p.entry }));
  rows.sort(sorter(state.ingSort));
  const hidden = g.pipelines.length - rows.length;
  const maxRate = Math.max(...rows.map((p) => p.rate ?? 0), 1);
  const save = () => (store.set('ingFilters', state.ing), render());
  const onSort = (key) => {
    state.ingSort = { key, dir: state.ingSort.key === key ? -state.ingSort.dir : typeof rows[0]?.[key] === 'string' ? 1 : -1 };
    store.set('ingSort', state.ingSort);
    render();
  };
  const cols = [
    { label: 'Pipeline', key: 'name' },
    { label: 'Gets documents from', key: 'entryKey' },
    { label: 'Docs/s', key: 'rate', r: true, title: 'last 5 min, summed over nodes' },
    { label: 'Per doc', key: 'msPerDoc', r: true, title: 'average time one document spends in this pipeline (incl. pipelines it calls)' },
    { label: 'Time share', key: 'timeShare', r: true, title: 'share of all ingest time since node start (nested pipelines count in their caller too)' },
    { label: 'Processors', key: 'processorCount', r: true },
    { label: 'Failed', key: 'failed', r: true, title: 'documents the pipeline rejected since node start; last 15 min in brackets' },
    { label: 'Silent', key: 'silentPct', r: true, title: 'worst ignore_failure processor: % of docs it failed on' },
    { label: 'In flight', key: 'current', r: true },
  ];
  return h(
    'section',
    {},
    h('div', { class: 'sec-head' }, h('h2', {}, 'Pipelines'), h('span', { class: 'summary' }, 'click one for per-processor stats, per-node split and its definition')),
    h(
      'form',
      { class: 'filters', onsubmit: (e) => e.preventDefault() },
      searchInput(f.q, (v) => ((state.ing.q = v), save())),
      h('label', {}, h('input', { type: 'checkbox', checked: f.all, onchange: (e) => ((state.ing.all = e.target.checked), save()) }), 'Show unused built-in pipelines'),
      h('span', { class: 'muted' }, `${rows.length} shown${hidden ? ` · ${hidden} hidden` : ''}`),
    ),
    h(
      'div',
      { class: 'table-wrap' },
      h(
        'table',
        {},
        sortable(cols, state.ingSort, onSort),
        h(
          'tbody',
          {},
          rows.map((p) =>
            h(
              'tr',
              { class: p.status === 'unused' ? 'dim' : '' },
              h(
                'td',
                { class: 'name' },
                p.defined === false ? h('span', { class: 'mono' }, p.name) : pipeLink(p.name),
                ' ',
                p.managed ? h('span', { class: 'tag', title: p.managedBy ? `managed by ${p.managedBy}` : 'shipped with Elasticsearch / an integration' }, 'built-in') : '',
                p.deprecated ? h('span', { class: 'tag warn' }, 'deprecated') : '',
                p.defined === false ? h('span', { class: 'tag crit' }, 'missing') : '',
                p.description ? h('small', {}, p.description) : '',
              ),
              h('td', {}, entryText(p)),
              h('td', { class: 'r num' }, p.rate ? cellBar(`${fmtRate(p.rate)}/s`, p.rate / maxRate, '--series-2') : h('span', { class: 'muted' }, p.status === 'idle' ? 'idle' : '—')),
              h('td', { class: 'r num' }, fmtPerDoc(p.msPerDoc)),
              h('td', { class: 'r num' }, p.timeShare ? `${(p.timeShare * 100).toFixed(p.timeShare < 0.1 ? 1 : 0)}%` : '—'),
              h('td', { class: 'r num muted' }, p.processorCount ? String(p.processorCount) : '—'),
              h(
                'td',
                { class: 'r num' },
                p.failed ? h('span', { class: 'tag warn' }, `${fmtNum(p.failed)} (${(p.failedRatio * 100).toFixed(2)}%)`) : '0',
                p.failedRecent ? [' ', h('span', { class: 'tag crit' }, `${fmtNum(p.failedRecent)} / 15m`)] : '',
              ),
              h('td', { class: 'r num' }, p.silentPct ? h('span', { class: 'tag warn' }, `${p.silentPct.toFixed(1)}%`) : h('span', { class: 'muted' }, '—')),
              h('td', { class: 'r num muted' }, String(p.current ?? 0)),
            ),
          ),
        ),
      ),
      rows.length ? '' : h('p', { class: 'empty' }, 'No pipelines match.'),
    ),
  );
}

function silentSection(list) {
  return h(
    'section',
    {},
    h('div', { class: 'sec-head' }, h('h2', {}, 'Silent failures'), h('span', { class: 'summary' }, 'processors with ignore_failure that fail: the pipeline reports success, the documents just lack what the processor adds')),
    h(
      'div',
      { class: 'table-wrap' },
      h(
        'table',
        {},
        h('thead', {}, h('tr', {}, ['Pipeline', '#', 'Processor', 'Failed', 'Of docs it saw'].map((l, i) => h('th', { class: i >= 3 ? 'r' : '' }, l)))),
        h(
          'tbody',
          {},
          list
            .sort((a, b) => b.pct - a.pct)
            .map((s) =>
              h(
                'tr',
                {},
                h('td', { class: 'name' }, pipeLink(s.pipeline)),
                h('td', { class: 'num muted' }, String(s.index)),
                h('td', {}, h('b', {}, s.type), ' ', h('span', { class: 'mono' }, s.summary)),
                h('td', { class: 'r num' }, fmtNum(s.failed)),
                h('td', { class: 'r num' }, cellBar(`${s.pct.toFixed(1)}%`, s.pct / 100, '--series-2')),
              ),
            ),
        ),
      ),
    ),
  );
}

// GeoIP: databases per node, downloader, lookup cache (from _ingest/geoip/stats).
function geoipSection(g) {
  const geo = g.geoip;
  if (!geo || (!geo.nodes.length && !geo.databasesCount)) return '';
  const dl = geo.downloads;
  const summary = [
    geo.databasesCount != null ? `${geo.databasesCount} databases` : null,
    dl.ok != null ? `${fmtNum(dl.ok)} downloads${dl.failed ? `, ${fmtNum(dl.failed)} failed` : ''}` : null,
    geo.expired ? `${geo.expired} expired` : 'none expired',
    geo.needed.length ? `running processors use ${geo.needed.join(', ')}` : null,
  ].filter(Boolean).join(' · ');
  const hitTone = (p) => (p == null ? '' : p < 80 ? 'tag warn' : '');
  return h(
    'section',
    {},
    h('div', { class: 'sec-head' }, h('h2', {}, 'GeoIP'), h('span', { class: 'summary' }, summary)),
    geo.nodes.length
      ? h(
          'div',
          { class: 'table-wrap' },
          h(
            'table',
            {},
            h(
              'thead',
              {},
              h(
                'tr',
                {},
                [
                  ['Node'],
                  ['Databases'],
                  ['Cache entries', 'ingest.geoip.cache_size, default 1000'],
                  ['Hit ratio', 'since node start'],
                  ['Evictions', 'since node start'],
                  ['Time on misses', 'CPU spent on lookups that missed the cache, since node start'],
                ].map(([l, t], i) => h('th', { class: i >= 2 ? 'r' : '', title: t ?? null }, l)),
              ),
            ),
            h(
              'tbody',
              {},
              geo.nodes.map((n) => {
                const missing = geo.needed.filter((db) => !n.databases.includes(db));
                return h(
                  'tr',
                  { class: n.cache?.misses || n.cache?.hits ? '' : 'dim' },
                  h('td', { class: 'name' }, n.name === n.id ? h('span', { class: 'mono' }, n.id) : h('button', { class: 'link mono', onclick: () => openDrawer('node', n.id) }, short(n.name))),
                  h(
                    'td',
                    {},
                    n.databases.length ? h('span', { class: 'mono', title: n.databases.join('\n') }, n.databases.map((x) => x.replace(/^GeoLite2-|\.mmdb$/g, '')).join(', ')) : h('span', { class: 'muted' }, 'none'),
                    missing.length ? h('span', { class: 'tag warn', title: 'used by a running pipeline' }, ` missing ${missing.join(', ')}`) : '',
                  ),
                  h('td', { class: 'r num' }, n.cache ? fmtNum(n.cache.entries) : '—'),
                  h('td', { class: 'r num' }, n.cache?.hitPct == null ? '—' : h('span', { class: hitTone(n.cache.hitPct) }, fmtPct(n.cache.hitPct))),
                  h('td', { class: 'r num' }, n.cache ? fmtNum(n.cache.evictions) : '—'),
                  h('td', { class: 'r num' }, n.cache ? fmtDur(n.cache.missesMs) : '—'),
                );
              }),
            ),
          ),
        )
      : '',
  );
}

function nodesIngestSection(g) {
  const maxRate = Math.max(...g.nodes.map((n) => n.rate ?? 0), 1);
  return h(
    'section',
    {},
    h('div', { class: 'sec-head' }, h('h2', {}, 'Ingest nodes'), h('span', { class: 'summary' }, 'a pipeline runs on the node that received the request; a node without the ingest role forwards to one that has it')),
    g.nodes.length
      ? h(
          'div',
          { class: 'table-wrap' },
          h(
            'table',
            {},
            h('thead', {}, h('tr', {}, ['Node', 'Ingest role', 'Docs/s', 'Per doc', 'Docs since start', 'Failed', 'In flight'].map((l, i) => h('th', { class: i >= 2 ? 'r' : '' }, l)))),
            h(
              'tbody',
              {},
              g.nodes.map((n) =>
                h(
                  'tr',
                  { class: n.rate ? '' : 'dim' },
                  h('td', { class: 'name' }, h('button', { class: 'link mono', onclick: () => openDrawer('node', n.id) }, short(n.name))),
                  h('td', {}, n.ingestRole ? 'yes' : h('span', { class: 'tag warn', title: 'ran pipelines without the ingest role?' }, 'no')),
                  h('td', { class: 'r num' }, n.rate ? cellBar(`${fmtRate(n.rate)}/s`, n.rate / maxRate, '--series-2') : h('span', { class: 'muted' }, '—')),
                  h('td', { class: 'r num' }, fmtPerDoc(n.msPerDoc)),
                  h('td', { class: 'r num' }, fmtNum(n.count)),
                  h('td', { class: 'r num' }, n.failed ? h('span', { class: 'tag warn' }, fmtNum(n.failed)) : '0'),
                  h('td', { class: 'r num muted' }, String(n.current)),
                ),
              ),
            ),
          ),
        )
      : h('p', { class: 'empty' }, 'No node has the ingest role.'),
  );
}

function availabilityNote(g) {
  const miss = Object.entries({ definitions: 'pipeline definitions (read_pipeline)', processors: 'per-processor stats', usage: 'index settings', templates: 'index templates' })
    .filter(([k]) => !g.available[k])
    .map(([, v]) => v);
  return h('p', { class: 'foot' }, 'Definitions, templates, index settings and per-processor stats refresh every few minutes; rates every poll.', miss.length ? ` Not available: ${miss.join(', ')} — the parts that need them are hidden.` : '');
}

// ---------- capacity forecast ----------
function forecastSection(d) {
  const f = d.forecast;
  if (!f) return '';
  const mins = Math.round(f.windowSeconds / 60);
  const warming = f.windowSeconds < 600;
  return h(
    'section',
    {},
    h(
      'div',
      { class: 'sec-head' },
      h('h2', {}, 'Capacity forecast'),
      h('span', { class: 'summary' }, warming ? `warming up — ${mins} min of ingest so far, numbers settle after 10+ min` : `ingest averaged over the last ${mins} min · ILM retention · disk incl. replicas`),
    ),
    h('div', { class: 'grid-2' }, f.tiers.map((t) => forecastCard(t, warming))),
  );
}

function forecastCard(t, warming) {
  const scale = Math.max(t.total, t.projected) || 1;
  const pct = (b) => `${Math.min(100, (b / scale) * 100)}%`;
  let tone = 'ok';
  let verdict;
  if (t.daysToLow != null && t.daysToLow < 14) {
    tone = t.daysToLow < 3 ? 'critical' : 'warning';
    verdict = `low watermark in ~${t.daysToLow < 1 ? '<1' : Math.round(t.daysToLow)} days`;
  } else if (!t.fits) {
    tone = 'warning';
    verdict = 'retention does not fit the disk';
  } else if (t.unboundedPerDay > 0 && t.daysToLow != null) {
    verdict = `low watermark in ~${Math.round(t.daysToLow)} days`;
  } else verdict = 'fits at steady state';
  if (warming && tone !== 'ok') tone = 'info';
  const shape = { critical: 'diamond', warning: 'square', info: 'ring' }[tone] ?? '';
  const top = t.contributors.filter((c) => !c.static).slice(0, 6);
  const statics = t.contributors.filter((c) => c.static);
  const staticBytes = statics.reduce((s, c) => s + c.current, 0);
  return h(
    'div',
    { class: `panel fc fc-${tone}`, style: { '--c': `var(${tierColor(t.tier)})` } },
    h(
      'div',
      { class: 'fc-head' },
      h('span', { class: 'fc-tier' }, tierChip(t.tier), h('span', { class: 'muted' }, ` · ${t.nodes} nodes · ${fmtBytes(t.total, 0)} disk`)),
      h('span', { class: `status tone-${tone}` }, h('i', { class: `dot ${shape}` }), verdict),
    ),
    hoverTip(
      h(
        'div',
        { class: 'fc-track' },
        h('i', { class: 'fc-proj', style: { width: pct(Math.max(t.projected, t.used)) } }),
        h('i', { class: 'fc-used', style: { width: pct(t.used) } }),
        h('b', { class: 'fc-low', style: { left: pct(t.lowCap) } }),
      ),
      () => [
        `${t.tier} tier`,
        `now: ${fmtBytes(t.used)} used`,
        `steady state: ~${fmtBytes(t.projected)}`,
        `low watermark at ${fmtBytes(t.lowCap)}`,
        `growing ${fmtBytes(t.growthPerDay)}/day, of which ${fmtBytes(t.unboundedPerDay)}/day is never deleted`,
      ],
    ),
    h(
      'div',
      { class: 'fc-legend' },
      h('span', {}, h('i', { class: 'sw used' }), `now ${fmtBytes(t.used)}`),
      h('span', {}, h('i', { class: 'sw proj' }), `steady state ~${fmtBytes(t.projected)}`),
      h('span', {}, h('i', { class: 'sw low' }), `low watermark ${fmtBytes(t.lowCap)}`),
      t.unboundedPerDay > 0 ? h('span', {}, h('span', { class: 'tag crit' }, `+${fmtBytes(t.unboundedPerDay)}/day never deleted`)) : '',
      t.fillingPerDay > 0 ? h('span', { class: 'muted', title: 'streams still filling up to their retention window; stops once they reach steady state' }, `+${fmtBytes(t.fillingPerDay)}/day filling to retention`) : '',
    ),
    h(
      'table',
      { class: 'fc-table' },
      h('thead', {}, h('tr', {}, h('th', {}, 'What lands here'), h('th', { class: 'r' }, 'per day'), h('th', { class: 'r' }, 'kept'), h('th', { class: 'r' }, 'now'), h('th', { class: 'r' }, 'steady'))),
      h(
        'tbody',
        {},
        top.map((c) =>
          h(
            'tr',
            {},
            h('td', { class: 'name' }, c.kind === 'data stream' ? h('button', { class: 'link mono', onclick: () => openDrawer('datastream', c.name) }, c.name) : c.static ? c.name : idxLink(c.name), c.kind !== 'data stream' ? h('small', {}, c.kind) : ''),
            h('td', { class: 'r num' }, c.perDay ? fmtBytes(c.perDay) : '—'),
            h('td', { class: 'r num' }, c.unbounded ? h('span', { class: c.perDay > 1024 ** 3 ? 'tag crit' : 'tag' }, 'forever') : fmtDur(c.days * 86_400_000)),
            h('td', { class: 'r num' }, fmtBytes(c.current)),
            h('td', { class: 'r num' }, c.unbounded ? (c.perDay ? '↗ grows' : '—') : `${fmtBytes(c.steady)}${c.filling ? ' ↗' : ''}`),
          ),
        ),
        statics.length
          ? h('tr', {}, h('td', { class: 'muted' }, `${statics.length} other indices, not growing`), h('td', { class: 'r num muted' }, '—'), h('td'), h('td', { class: 'r num muted' }, fmtBytes(staticBytes)), h('td', { class: 'r num muted' }, fmtBytes(staticBytes)))
          : '',
      ),
    ),
  );
}

// ---------- busiest indices ----------
function busiestSection(d) {
  const list = (rows, unit, color, latFmt) => {
    const max = Math.max(...rows.map((r) => r.rate), 0.001);
    return rows.length
      ? h(
          'div',
          { class: 'bars' },
          rows.map((r) =>
            hoverTip(
              h(
                'div',
                { class: 'bar-row busy clickable', style: { '--c': `var(${color})` }, onclick: () => openDrawer('index', r.name) },
                h('span', { class: 'nm', title: r.name }, r.name.replace(/^\.ds-/, '')),
                h('div', { class: 'meter' }, h('i', { style: { width: `${(r.rate / max) * 100}%` } })),
                h('span', { class: 'v' }, `${fmtRate(r.rate)} ${unit}${r.latency != null ? ` · ${latFmt(r.latency)}` : ''}`),
              ),
              () => [r.name, r.dataStream ? `data stream ${r.dataStream}` : 'not in a data stream', `tier: ${r.tiers.join(', ') || '—'}`, `${fmtRate(r.rate)} ${unit}`, r.latency != null ? `latency ${latFmt(r.latency)}` : ''].filter(Boolean),
            ),
          ),
        )
      : h('p', { class: 'empty' }, 'Nothing in the last 5 min.');
  };
  return h(
    'section',
    { class: 'grid-2' },
    h('div', {}, h('div', { class: 'sec-head' }, h('h2', {}, 'Busiest indices — writes'), h('span', { class: 'summary' }, 'index ops/s incl. replicas, last 5 min')), h('div', { class: 'panel' }, list(d.busiest.indexing, 'ops/s', '--series-2', (v) => `${v.toFixed(2)} ms/op`))),
    h('div', {}, h('div', { class: 'sec-head' }, h('h2', {}, 'Busiest indices — searches'), h('span', { class: 'summary' }, 'shard queries/s, last 5 min')), h('div', { class: 'panel' }, list(d.busiest.search, 'q/s', '--series-1', (v) => `${v.toFixed(1)} ms/q`))),
  );
}


// ---------- shards & lifecycle ----------
function viewShards(d) {
  const s = d.shards;
  const st = s.states;
  const chip = (label, n, tone) => h('span', { class: `status tone-${n ? tone : 'none'}`, style: { marginRight: '16px' } }, h('i', { class: 'dot' }), `${n} ${label}`);
  const smallTable = (cols, rows) =>
    h('div', { class: 'table-wrap' }, h('table', {}, h('thead', {}, h('tr', {}, cols.map((c) => h('th', { class: c.r ? 'r' : '' }, c.label)))), h('tbody', {}, rows)));

  const shardIssues = d.issues.filter((i) => i.source === 'shards' || i.source === 'allocation');

  return h(
    'div',
    {},
    h(
      'section',
      {},
      h('div', { class: 'sec-head' }, h('h2', {}, 'Shards'), h('span', { class: 'summary' }, `${s.total} total`)),
      h('div', { class: 'panel' }, chip('started', st.STARTED ?? 0, 'ok'), chip('relocating', st.RELOCATING ?? 0, 'info'), chip('initializing', st.INITIALIZING ?? 0, 'info'), chip('unassigned', st.UNASSIGNED ?? 0, (s.notStarted ?? []).some((x) => x.state === 'UNASSIGNED' && x.primary) ? 'critical' : 'warning')),
    ),
    shardIssues.length ? issuesSection({ issues: shardIssues }, { title: 'Shard problems' }) : '',
    notStartedSection(s.notStarted ?? []),
    busiestShardsSection(s.busiest, d.slowPollSeconds),
    h(
      'section',
      { class: 'grid-2' },
      h(
        'div',
        {},
        h('div', { class: 'sec-head' }, h('h2', {}, 'Primary shard sizes'), h('span', { class: 'summary' }, 'Elastic recommends 10–50 GB')),
        h(
          'div',
          { class: 'panel' },
          columns(
            s.histogram.map((b, i) => ({
              label: b.label,
              value: b.count,
              color: i === 5 ? '--series-2' : i === 4 || i === 3 ? '--series-3' : '--series-1',
              tip: [b.label, `${b.count} primary shards`],
            })),
            { height: 160 },
          ),
          s.largeShards.length
            ? h('p', { class: 'muted', style: { fontSize: '12px', margin: '10px 0 0' } }, `Over the limit: ${s.largeShards.map((l) => `${l.index}[${l.shard}] ${fmtBytes(l.bytes)}`).join(', ')}`)
            : '',
        ),
      ),
      h('div', {}, h('div', { class: 'sec-head' }, h('h2', {}, 'Shard balance')), shardBalance(d)),
    ),
  );
}

// ---------- shards that are not STARTED ----------
const SHARD_STATE_TONE = { UNASSIGNED: 'critical', INITIALIZING: 'info', RELOCATING: 'info' };
const shardKey = (x) => `${x.index}|${x.shard}|${x.primary ? 'p' : 'r'}`;
function shardTitle(key) {
  const [index, shard, pr] = String(key).split('|');
  return `${index} [${shard}] ${pr === 'p' ? 'primary' : 'replica'}`;
}
function shardState(x) {
  const tone = x.state === 'UNASSIGNED' && !x.primary ? 'warning' : SHARD_STATE_TONE[x.state] ?? 'info';
  return h('span', { class: `status tone-${tone}` }, h('i', { class: 'dot' }), x.state.toLowerCase());
}
function recoveryBar(r) {
  if (!r) return h('span', { class: 'muted' }, 'waiting for recovery to start');
  const p = r.bytesPercent ?? 0;
  return h(
    'div',
    { class: 'rec' },
    h('div', { class: 'meter', title: `files ${r.filesPercent ?? '—'}% · bytes ${p}% · translog ${r.translogPercent ?? '—'}%` }, h('i', { style: { width: `${Math.min(100, p)}%` } })),
    h('small', {}, `${p.toFixed(0)}% · ${r.stage} · ${r.type}${r.bytesTotal ? ` · ${fmtBytes(r.bytesTotal)}` : ''}`),
  );
}

function notStartedSection(list) {
  if (!list.length) return '';
  const MAX = 200;
  const counts = {};
  for (const x of list) counts[x.state] = (counts[x.state] ?? 0) + 1;
  const rows = list.slice(0, MAX).map((x) =>
    h(
      'tr',
      { class: 'click', onclick: () => openDrawer('shard', shardKey(x)), title: 'Click for the allocation explanation' },
      h('td', {}, shardState(x)),
      h('td', { class: 'name' }, h('span', { class: 'mono' }, x.index)),
      h('td', { class: 'num' }, `${x.shard} `, h('small', { class: 'muted' }, x.primary ? 'primary' : 'replica')),
      h(
        'td',
        { class: 'mono nowrap' },
        x.state === 'UNASSIGNED' ? h('span', { class: 'muted' }, '—') : x.state === 'RELOCATING' ? [short(x.node), h('span', { class: 'muted' }, ' → '), short(x.target)] : short(x.target ?? x.node),
      ),
      h(
        'td',
        {},
        x.state === 'UNASSIGNED'
          ? [h('div', {}, x.reasonText ?? x.reason ?? '—'), x.details ? h('small', { class: 'muted clamp', title: x.details }, x.details) : '']
          : recoveryBar(x.recovery),
      ),
      h('td', { class: 'r num' }, x.state === 'UNASSIGNED' ? (x.sinceMs != null ? fmtDur(x.sinceMs) : '—') : x.recovery?.timeMs != null ? fmtDur(x.recovery.timeMs) : '—'),
      h('td', { class: 'r num' }, x.bytes != null ? fmtBytes(x.bytes) : '—'),
    ),
  );
  return h(
    'section',
    {},
    h(
      'div',
      { class: 'sec-head' },
      h('h2', {}, 'Not started'),
      h('span', { class: 'summary' }, `${Object.entries(counts).map(([k, n]) => `${n} ${k.toLowerCase()}`).join(' · ')} · click a row for the allocation explanation`),
    ),
    h(
      'div',
      { class: 'table-wrap' },
      h(
        'table',
        { class: 'ns-table' },
        h('thead', {}, h('tr', {}, ['State', 'Index', 'Shard', 'Node', 'Why / progress', 'For', 'Size'].map((l, i) => h('th', { class: i >= 5 ? 'r' : '' }, l)))),
        h('tbody', {}, rows),
      ),
    ),
    list.length > MAX ? h('p', { class: 'muted' }, `…and ${list.length - MAX} more.`) : '',
  );
}

const DECISION_TONE = { yes: 'ok', no: 'critical', throttled: 'info', worse_balance: 'none', awaiting_info: 'info' };
function renderShardDrawer(x) {
  const live = state.data?.shards?.notStarted?.find((s) => s.index === x.index && s.shard === x.shard && s.primary === x.primary);
  const u = x.unassigned;
  const started = x.state === 'STARTED';
  const verdict =
    x.canAllocate != null
      ? ['Can be allocated', x.canAllocate.replace(/_/g, ' '), x.canAllocate !== 'yes']
      : x.canRemain != null
        ? ['Can stay on its node', x.canRemain, x.canRemain !== 'yes']
        : null;
  return [
    kvs([
      ['State', x.state.toLowerCase(), x.state === 'UNASSIGNED'],
      ['Copy', x.primary ? 'primary' : 'replica'],
      ['Index', idxLink(x.index)],
      x.node ? ['Node', short(x.node)] : null,
      live?.target && live.target !== x.node ? ['Target', short(live.target)] : null,
      verdict,
      started && x.canRebalance != null ? ['Rebalancing allowed', x.canRebalance, x.canRebalance !== 'yes'] : null,
      started && x.canRebalanceToOther != null ? ['Better node exists', x.canRebalanceToOther === 'yes' ? 'yes — it will move' : 'no — stays here'] : null,
      x.remainingDelayMs ? ['Allocation delayed', `${fmtDur(x.remainingDelayMs)} more (node_left delay)`] : null,
      u ? ['Unassigned', `${u.reasonText ?? u.reason}${u.at ? ` · ${fmtDur(Date.now() - Date.parse(u.at))} ago` : ''}`, true] : null,
      u?.failedAttempts ? ['Failed attempts', String(u.failedAttempts), u.failedAttempts >= 5, 'After index.allocation.max_retries (5) ES stops trying: POST _cluster/reroute?retry_failed=true'] : null,
      u?.lastStatus ? ['Last allocation', u.lastStatus.replace(/_/g, ' ')] : null,
    ]),
    x.explanation ? h('p', { class: 'dr-note' }, x.explanation) : '',
    u?.details ? sec('Details', h('pre', { class: 'dr-pre' }, u.details)) : '',
    live?.recovery ? sec('Recovery', recoveryBar(live.recovery), kvs([['Type', live.recovery.type], ['Stage', live.recovery.stage], ['From', live.recovery.source ? short(live.recovery.source) : '—'], ['Files', `${live.recovery.filesPercent ?? '—'}%`], ['Bytes', `${live.recovery.bytesPercent ?? '—'}%`], ['Translog', `${live.recovery.translogPercent ?? '—'}%`], ['Running for', live.recovery.timeMs != null ? fmtDur(live.recovery.timeMs) : '—']])) : '',
    started ? shardCopiesSection(x.copies) : '',
    x.blockers.length
      ? sec(
          started ? 'What keeps it from moving' : 'What blocks it',
          h('p', { class: 'dr-note' }, started ? 'Deciders that rule out other nodes as a target, and on which nodes. For a healthy shard this is expected (tier, same_shard, awareness).' : 'Each allocation decider that said no, and on which nodes. Ordered by the best node it blocks (weight rank): the top row is what keeps the shard off the node the balancer wants most.'),
          tbl(
            [{ label: 'Decider' }, { label: 'Nodes', r: true }, { label: 'Why' }],
            x.blockers.map((b) => h('tr', {}, h('td', { class: 'mono' }, b.decider), h('td', { class: 'r num', title: b.nodes.map(short).join(', ') }, String(b.nodes.length)), h('td', { class: 'small' }, b.explanation))),
          ),
        )
      : '',
    x.nodes.length
      ? sec(
          started ? 'Other nodes as a target' : 'Node by node',
          tbl(
            [{ label: 'Node' }, { label: 'Decision' }, { label: 'Rank', r: true, title: 'weight ranking: 1 = where the balancer would put it first' }, { label: 'Reason' }],
            x.nodes.map((n) =>
              h(
                'tr',
                {},
                h('td', { class: 'mono nowrap' }, short(n.name)),
                h('td', { class: 'nowrap' }, h('span', { class: `status tone-${DECISION_TONE[n.decision] ?? 'none'}` }, h('i', { class: 'dot' }), n.decision.replace(/_/g, ' '))),
                h('td', { class: 'r num' }, n.weightRanking ?? '—'),
                h('td', { class: 'small' }, n.deciders.length ? n.deciders.map((d) => h('div', {}, h('b', { class: 'mono' }, d.decider), ' ', d.explanation)) : n.store?.inSync === false ? 'has a stale copy' : ''),
              ),
            ),
          ),
        )
      : '',
    !started ? shardCopiesSection(x.copies) : '',
  ];
}


// ---------- busiest shard copies ----------
const shareBar = (share) =>
  h('div', { class: 'share' }, h('div', { class: 'meter' }, h('i', { style: { width: `${Math.min(100, (share ?? 0) * 100)}%` } })), h('span', { class: 'num' }, share != null ? `${(share * 100).toFixed(share < 0.1 ? 1 : 0)}%` : '—'));

function busiestShardsSection(b, slowSeconds = 60) {
  const win = slowSeconds === 60 ? 'the last minute' : `the last ${fmtDur(slowSeconds * 1000)}`;
  if (!b) {
    return h(
      'section',
      {},
      h('div', { class: 'sec-head' }, h('h2', {}, 'Busiest shards')),
      h('div', { class: 'panel' }, h('p', { class: 'muted', style: { margin: 0 } }, `Collecting: per-copy rates need two samples of _cat/shards (one every ${slowSeconds}s).`)),
    );
  }
  const table = (rows, unit, key, total) =>
    rows.length
      ? h(
          'div',
          { class: 'table-wrap' },
          h(
            'table',
            { class: 'busy-table' },
            h('thead', {}, h('tr', {}, h('th', {}, 'Shard copy'), h('th', {}, 'Node'), h('th', { class: 'r' }, unit), h('th', { class: 'r', title: `share of all ${fmtRate(total)} ${unit} across shard copies` }, 'Share'))),
            h(
              'tbody',
              {},
              rows.map((x) =>
                h(
                  'tr',
                  { class: 'click', onclick: () => openDrawer('shard', shardKey(x)), title: 'Click for this shard: copies side by side, allocation' },
                  h('td', { class: 'name' }, h('span', { class: 'mono' }, x.index), h('small', {}, `shard ${x.shard} · ${x.primary ? 'primary' : 'replica'}`)),
                  h('td', { class: 'mono nowrap' }, short(x.node)),
                  h('td', { class: 'r num' }, fmtRate(x[key])),
                  h('td', { class: 'r' }, shareBar(x.share)),
                ),
              ),
            ),
          ),
        )
      : h('div', { class: 'panel' }, h('p', { class: 'muted', style: { margin: 0 } }, `Nothing in ${win}.`));
  const nodes = b.nodes.filter((n) => n.indexRate > 0 || n.searchRate > 0);
  return [
    h(
      'section',
      { class: 'grid-2' },
      h('div', {}, h('div', { class: 'sec-head' }, h('h2', {}, 'Busiest shards · indexing'), h('span', { class: 'summary' }, `${fmtRate(b.totalIndex)} ops/s over all copies, ${win}`)), table(b.indexing, 'ops/s', 'indexRate', b.totalIndex)),
      h('div', {}, h('div', { class: 'sec-head' }, h('h2', {}, 'Busiest shards · search'), h('span', { class: 'summary' }, `${fmtRate(b.totalSearch)} q/s over all copies`)), table(b.search, 'q/s', 'searchRate', b.totalSearch)),
    ),
    nodes.length
      ? h(
          'section',
          {},
          h('div', { class: 'sec-head' }, h('h2', {}, 'Shard load by node'), h('span', { class: 'summary' }, 'share of all shard-level indexing and search each node carries; uneven shares on one tier mean a hot spot')),
          h(
            'div',
            { class: 'table-wrap' },
            h(
              'table',
              { class: 'busy-table' },
              h('thead', {}, h('tr', {}, h('th', {}, 'Node'), h('th', { class: 'r' }, 'Copies'), h('th', { class: 'r' }, 'Index ops/s'), h('th', { class: 'r' }, 'Share'), h('th', { class: 'r' }, 'Search q/s'), h('th', { class: 'r' }, 'Share'))),
              h(
                'tbody',
                {},
                nodes.map((n) =>
                  h(
                    'tr',
                    {},
                    h('td', { class: 'mono nowrap' }, short(n.node)),
                    h('td', { class: 'r num' }, String(n.copies)),
                    h('td', { class: 'r num' }, fmtRate(n.indexRate)),
                    h('td', { class: 'r' }, shareBar(n.indexShare)),
                    h('td', { class: 'r num' }, fmtRate(n.searchRate)),
                    h('td', { class: 'r' }, shareBar(n.searchShare)),
                  ),
                ),
              ),
            ),
          ),
        )
      : '',
  ];
}

// All copies of one shard side by side (from _stats?level=shards and _recovery).
function shardCopiesSection(copies) {
  if (!copies?.length) return '';
  const avgMs = (v) => (v == null ? '' : ` · ${fmtPerDoc(v)}`);
  const row = (label, fn, title) => h('tr', {}, h('th', { scope: 'row', title: title ?? null }, label), copies.map((c) => h('td', { class: 'r num' }, fn(c) ?? '—')));
  const lagTone = (c) => (c.lag == null ? '—' : h('span', { class: c.lag > 1000 ? 'tag warn' : '' }, fmtNum(c.lag)));
  return sec(
    'Copies',
    h('p', { class: 'dr-note' }, `Live rates are from the last ${fmtDur((state.data?.slowPollSeconds ?? 60) * 1000)}; totals count since the copy was allocated on its node.`),
    h(
      'div',
      { class: 'table-wrap dr-table' },
      h(
        'table',
        { class: 'copies' },
        h('thead', {}, h('tr', {}, h('th', {}, ''), copies.map((c) => h('th', { class: 'r' }, h('div', {}, c.primary ? 'primary' : 'replica'), h('small', { class: 'mono' }, short(c.node)))))),
        h(
          'tbody',
          {},
          row('State', (c) => (c.relocatingTo ? `${c.state.toLowerCase()} → ${short(c.relocatingTo)}` : c.state?.toLowerCase())),
          row('Index ops/s now', (c) => (c.live ? fmtRate(c.live.index) : null)),
          row('Search q/s now', (c) => (c.live ? fmtRate(c.live.search) : null)),
          row('Docs', (c) => (c.docs == null ? null : `${fmtNum(c.docs)}${c.deleted ? ` (+${fmtNum(c.deleted)} deleted)` : ''}`)),
          row('Size', (c) => fmtBytes(c.bytes)),
          row('Segments', (c) => (c.segments == null ? null : fmtNum(c.segments))),
          row('Behind primary', lagTone, 'operations the primary has processed and this replica not yet (local checkpoints)'),
          row('Index ops', (c) => `${fmtNum(c.indexing.total)}${avgMs(c.indexing.avgMs)}`),
          row('Index failures', (c) => (c.indexing.failed ? h('span', { class: 'tag warn' }, fmtNum(c.indexing.failed)) : '0')),
          row('Throttled', (c) => (c.indexing.throttledMs ? fmtDur(c.indexing.throttledMs) : '0')),
          row('Queries', (c) => `${fmtNum(c.search.query)}${avgMs(c.search.queryAvgMs)}`),
          row('Fetches', (c) => `${fmtNum(c.search.fetch)}${avgMs(c.search.fetchAvgMs)}`),
          row('Gets', (c) => fmtNum(c.get)),
          row('Merges', (c) => `${fmtNum(c.merges.total)} · ${fmtBytes(c.merges.bytes)} · ${fmtDur(c.merges.timeMs)}`),
          row('Refreshes', (c) => `${fmtNum(c.refresh.total)}${avgMs(c.refresh.avgMs)}`),
          row('Flushes', (c) => fmtNum(c.flush)),
          row('Translog uncommitted', (c) => (c.translog.uncommittedOps == null ? null : `${fmtNum(c.translog.uncommittedOps)} ops · ${fmtBytes(c.translog.uncommittedBytes)}`)),
          row('Query cache hits', (c) => (c.queryCacheHit == null ? null : `${c.queryCacheHit.toFixed(0)}%`)),
          row('Request cache hits', (c) => (c.requestCacheHit == null ? null : `${c.requestCacheHit.toFixed(0)}%`)),
          row('Last recovery', (c) =>
            c.lastRecovery
              ? h(
                  'span',
                  { title: c.lastRecovery.snapshot ? `snapshot ${c.lastRecovery.snapshot}` : '' },
                  `${c.lastRecovery.type}${c.lastRecovery.source && c.lastRecovery.type === 'peer' ? ` from ${short(c.lastRecovery.source)}` : ''}`,
                  h('br'),
                  h('small', { class: 'muted' }, `${c.lastRecovery.agoMs != null ? `${fmtDur(c.lastRecovery.agoMs)} ago · ` : ''}took ${(c.lastRecovery.tookMs ?? 0) < 1000 ? fmtMs(c.lastRecovery.tookMs ?? 0) : fmtDur(c.lastRecovery.tookMs)}${c.lastRecovery.bytes ? ` · ${fmtBytes(c.lastRecovery.bytes)}${c.lastRecovery.reusedBytes ? `, ${Math.round((100 * c.lastRecovery.reusedBytes) / c.lastRecovery.bytes)}% reused` : ''}` : ''}`),
                )
              : null,
          ),
        ),
      ),
    ),
  );
}

// ---------- lifecycle: ILM, data stream lifecycle, snapshots ----------
const LIFECYCLE_SOURCES = new Set(['ilm', 'lifecycle', 'snapshots']);

function viewLifecycle(d) {
  const smallTable = (cols, rows) =>
    h('div', { class: 'table-wrap' }, h('table', {}, h('thead', {}, h('tr', {}, cols.map((c) => h('th', { class: c.r ? 'r' : '' }, c.label)))), h('tbody', {}, rows)));

  // One row per policy; the bar splits its indices by the phase they are in now.
  const phaseRows = d.ilm.policies.map((p) =>
    h(
      'tr',
      {},
      h(
        'td',
        { class: 'name' },
        h('button', { class: 'link mono', onclick: () => openDrawer('ilm', p.policy) }, p.policy),
        p.describe ? h('small', {}, p.describe) : '',
      ),
      h(
        'td',
        { class: 'ilm-phases' },
        hoverTip(
          h('div', { class: 'stack' }, p.phases.map((x) => h('i', { class: `ph-${x.phase}`, style: { flexGrow: String(x.count), '--c': `var(--pc)` } }))),
          () => [p.policy, ...p.phases.map((x) => `${x.phase}: ${x.count} ${x.count === 1 ? 'index' : 'indices'}`), `${fmtBytes(p.bytes)} in total`],
        ),
        h('div', { class: 'ilm-legend' }, p.phases.map((x) => h('span', {}, h('i', { class: `sw ph-${x.phase}` }), `${x.phase} ${x.count}`))),
      ),
      h('td', { class: 'r num' }, String(p.total), p.stuck || p.errors ? h('div', {}, h('span', { class: 'tag warn' }, p.errors ? `${p.errors} error` : `${p.stuck} stuck`)) : ''),
      h('td', { class: 'r num' }, fmtBytes(p.bytes)),
    ),
  );
  const managed = Object.entries(d.ilm.managedCounts)
    .map(([k, n]) => `${n} ${k}`)
    .join(' · ');

  // Data streams on the data stream lifecycle (DSL): no phases, just a retention.
  const dsl = d.dataStreams.filter((s) => s.managedBy === 'Data stream lifecycle').sort((a, b) => (b.storeBytes ?? 0) - (a.storeBytes ?? 0));
  const dslRows = dsl.map((s) =>
    h(
      'tr',
      {},
      h('td', { class: 'name' }, h('button', { class: 'link mono', onclick: () => openDrawer('datastream', s.name) }, s.name)),
      h('td', { class: 'mono' }, s.retention ?? h('span', { class: 'muted' }, 'forever')),
      h('td', { class: 'r num' }, String(s.backingCount)),
      h('td', { class: 'r num' }, fmtBytes(s.storeBytes)),
    ),
  );

  const issues = d.issues.filter((i) => LIFECYCLE_SOURCES.has(i.source));

  return h(
    'div',
    {},
    issues.length ? issuesSection({ issues }, { title: 'Lifecycle problems' }) : '',
    h(
      'section',
      {},
      h(
        'div',
        { class: 'sec-head' },
        h('h2', {}, isOS() ? 'Index State Management (ISM)' : 'Index lifecycle (ILM)'),
        h('span', { class: 'summary' }, isOS() ? managed : `ILM ${d.ilmStatus?.toLowerCase() ?? '?'} · ${managed}`),
        h('span', { class: 'spacer' }),
        h('button', { class: 'link', onclick: () => openDrawer('ilm', '') }, 'All policies, stuck indices ›'),
      ),
      d.ilm.errors.length
        ? h('div', { class: 'panel', style: { marginBottom: '12px' } }, h('ul', { class: 'issues' }, d.ilm.errors.map((e) => h('li', {}, sevEl('critical'), h('span', { class: 't mono' }, e.index), h('span', { class: 'd' }, `${e.policy}/${e.phase} failed at ${e.failedStep}: ${e.reason ?? ''}`)))))
        : '',
      phaseRows.length ? smallTable([{ label: `${LC()} policy · retention` }, { label: 'Indices by current phase' }, { label: 'Indices', r: true }, { label: 'Size', r: true }], phaseRows) : h('p', { class: 'empty' }, `No ${LC()}-managed indices.`),
    ),
    h(
      'section',
      { class: isOS() ? '' : 'grid-2' },
      // OpenSearch has no data stream lifecycle.
      isOS() ? '' : h(
        'div',
        {},
        h('div', { class: 'sec-head' }, h('h2', {}, 'Data stream lifecycle (DSL)'), h('span', { class: 'summary' }, dsl.length ? `${dsl.length} ${dsl.length === 1 ? 'stream' : 'streams'} · no phases, only retention` : '')),
        dslRows.length
          ? smallTable([{ label: 'Data stream' }, { label: 'Retention' }, { label: 'Backing', r: true }, { label: 'Size', r: true }], dslRows)
          : h('div', { class: 'panel' }, h('p', { class: 'muted', style: { margin: 0 } }, 'No data streams use the data stream lifecycle.')),
      ),
      h(
        'div',
        {},
        h('div', { class: 'sec-head' }, h('h2', {}, 'Snapshots')),
        h(
          'div',
          { class: 'panel' },
          d.snapshots.slm.length
            ? h(
                'ul',
                { class: 'issues' },
                d.snapshots.slm.map((p) =>
                  h(
                    'li',
                    {},
                    statusEl(p.lastFailure && (!p.lastSuccess || p.lastFailure > p.lastSuccess) ? 'red' : 'green', p.id),
                    h('span', { class: 't' }, `${p.repository} · ${p.schedule}`),
                    h('span', { class: 'd' }, `last success ${p.lastSuccess ? `${fmtDur(Date.now() - p.lastSuccess)} ago` : 'never'}${p.nextRun ? ` · next in ${fmtDur(p.nextRun - Date.now())}` : ''}`),
                  ),
                ),
              )
            : h('div', { class: 'all-clear' }, statusEl('yellow', ''), d.snapshots.repoSymptom ?? `No ${isOS() ? 'snapshot' : 'SLM'} policies configured.`),
        ),
      ),
    ),
  );
}

// ---------- boot ----------
function setTv(on) {
  state.tv = on;
  document.body.classList.toggle('tv', on);
  $('tvBtn').setAttribute('aria-pressed', String(on));
  if (on) document.documentElement.requestFullscreen?.().catch(() => {});
  else if (document.fullscreenElement) document.exitFullscreen?.();
  render();
}

$('views').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-view]');
  if (b) setView(b.dataset.view);
});
$('themeBtn').addEventListener('click', () => {
  const order = Object.keys(THEMES);
  state.theme = order[(order.indexOf(state.theme) + 1) % order.length];
  store.set('theme', state.theme);
  applyTheme();
});
$('tvBtn').addEventListener('click', () => setTv(!state.tv));
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  if (state.drawer) closeDrawer();
  else if (state.tv) setTv(false);
});
window.addEventListener('hashchange', () => {
  const v = location.hash.slice(1);
  if (v && v !== state.view) setView(v);
});

applyTheme();
if (state.tv) setTv(true);
{
  const d = new URLSearchParams(location.search).get('d');
  const m = d && /^(node|index|pipeline|ilm|datastream|shard):(.*)$/.exec(d);
  // Deferred: the drawer code (and its consts) is defined further down this module.
  if (m) queueMicrotask(() => openDrawer(m[1], m[2]));
}
load();
// Re-poll at the server's sample rate; skip while the tab is hidden.
(function poll() {
  setTimeout(() => {
    if (!document.hidden) load();
    poll();
  }, Math.max(5, state.data?.pollSeconds ?? 20) * 1000);
})();
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) load();
});

// ---------- detail drawer (click-only; fetched on open, never polled) ----------
const DRAWER_KINDS = {
  node: { url: (k) => `/api/node?id=${encodeURIComponent(k)}`, render: renderNodeDrawer, label: 'Node' },
  index: { url: (k) => `/api/index?name=${encodeURIComponent(k)}`, render: renderIndexDrawer, label: 'Index' },
  pipeline: { url: (k) => `/api/pipeline?name=${encodeURIComponent(k)}`, render: renderPipelineDrawer, label: 'Ingest pipeline' },
  ilm: { url: () => '/api/ilm', render: renderIlmDrawer, label: 'Index lifecycle' },
  shard: { url: (k) => { const [index, shard, pr] = k.split('|'); return `/api/shard?index=${encodeURIComponent(index)}&shard=${shard}&primary=${pr === 'p'}`; }, render: renderShardDrawer, label: 'Shard' },
  datastream: { url: (k) => `/api/datastream?name=${encodeURIComponent(k)}`, render: renderDataStreamDrawer, label: 'Data stream' },
};

function openDrawer(kind, key = '') {
  state.drawer = { kind, key, data: null, error: null, loading: true, hot: null };
  const params = new URLSearchParams(location.search);
  params.set('d', `${kind}:${key}`);
  history.replaceState(null, '', `?${params}${location.hash}`);
  renderDrawer();
  loadDrawer();
}
function closeDrawer() {
  state.drawer = null;
  const params = new URLSearchParams(location.search);
  params.delete('d');
  const qs = params.toString();
  history.replaceState(null, '', `${qs ? `?${qs}` : location.pathname}${location.hash}`);
  renderDrawer();
}
async function loadDrawer() {
  const dr = state.drawer;
  if (!dr) return;
  dr.loading = true;
  renderDrawer();
  try {
    const r = await fetch(DRAWER_KINDS[dr.kind].url(dr.key));
    const body = await r.json();
    if (state.drawer !== dr) return; // closed or switched meanwhile
    if (!r.ok) throw new Error(body.error || `HTTP ${r.status}`);
    dr.data = body;
    dr.error = null;
  } catch (err) {
    if (state.drawer === dr) dr.error = err.message;
  }
  if (state.drawer === dr) {
    dr.loading = false;
    renderDrawer();
  }
}

function renderDrawer() {
  const el = $('drawer');
  const dr = state.drawer;
  document.body.classList.toggle('drawer-open', Boolean(dr));
  if (!dr) {
    el.hidden = true;
    el.replaceChildren();
    return;
  }
  const kind = DRAWER_KINDS[dr.kind];
  const scroll = el.querySelector('.dr-body')?.scrollTop ?? 0;
  const title = dr.kind === 'shard' ? shardTitle(dr.key) : dr.kind === 'ilm' ? (dr.key || 'All policies') : dr.kind === 'node' ? short(state.data?.nodes.find((n) => n.id === dr.key)?.name ?? dr.key) : dr.key;
  el.hidden = false;
  el.replaceChildren(
    h('div', { class: 'dr-backdrop', onclick: closeDrawer }),
    h(
      'aside',
      { class: 'dr', role: 'dialog', 'aria-label': `${kind.label} details` },
      h(
        'header',
        { class: 'dr-head' },
        h('div', { class: 'dr-title' }, h('span', { class: 'dr-kind' }, kind.label), h('h2', { title }, title)),
        h(
          'div',
          { class: 'dr-actions' },
          dr.data ? h('span', { class: 'muted' }, `fetched ${fmtDur(Date.now() - dr.data.fetchedAt * 1000)} ago`) : '',
          h('button', { class: 'icon-btn', onclick: loadDrawer, disabled: dr.loading, title: 'Fetch again' }, dr.loading ? '…' : '↻'),
          h('button', { class: 'icon-btn', onclick: closeDrawer, title: 'Close (Esc)', 'aria-label': 'Close' }, '✕'),
        ),
      ),
      h(
        'div',
        { class: 'dr-body' },
        dr.error ? h('div', { class: 'banner' }, `Couldn't load: ${dr.error}`) : '',
        dr.data ? kind.render(dr.data, dr) : dr.loading ? h('p', { class: 'empty' }, 'Loading…') : '',
        dr.data?.errors && Object.keys(dr.data.errors).length ? h('p', { class: 'foot' }, 'Partial: ', Object.entries(dr.data.errors).map(([k, v]) => h('code', {}, `${k}: ${v} `))) : '',
      ),
    ),
  );
  el.querySelector('.dr-body').scrollTop = scroll;
}

// Why a processor ran on fewer docs than the pipeline received: its `if` was
// false, or (no `if`) an earlier processor dropped / ended the document.
function skippedNote(x) {
  if (!x.skippedPct || x.skippedPct < 0.05 || x.neverRan) return '';
  const ran = 100 - x.skippedPct;
  const ranTxt = `${ran < 0.01 ? '<0.01' : ran.toFixed(2)}%`;
  const text = x.condition
    ? ran < 1 ? `if matched ${ranTxt} of docs` : `${Math.round(x.skippedPct)}% skipped by if`
    : ran < 1 ? `only ${ranTxt} of docs reached it` : `${Math.round(x.skippedPct)}% didn't reach it`;
  return h('small', { title: x.condition ? `if: ${x.condition}` : 'an earlier processor dropped the document or ended the pipeline' }, text);
}

// --- small building blocks ---
const sec = (title, ...children) => h('section', { class: 'dr-sec' }, h('h3', {}, title), ...children);
const kvs = (pairs) =>
  h(
    'div',
    { class: 'dr-kv' },
    pairs.filter(Boolean).map(([k, v, bad, title]) => h('div', { title: title ?? null }, h('div', { class: 'k' }, k), h('div', { class: `v ${bad ? 'bad' : ''}` }, v ?? '—'))),
  );
const tbl = (cols, rows, empty = 'Nothing here.') =>
  rows.length
    ? h(
        'div',
        { class: 'table-wrap dr-table' },
        h('table', {}, h('thead', {}, h('tr', {}, cols.map((c) => h('th', { class: c.r ? 'r' : '', title: c.title ?? null }, c.label)))), h('tbody', {}, rows)),
      )
    : h('p', { class: 'muted dr-empty' }, empty);
const gauge = (label, pct, text, tone, thresholds) =>
  h('div', { class: 'dr-gauge' }, h('span', { class: 'k' }, label), meter(pct, { tone, thresholds, label }), h('span', { class: 'num' }, text));
const pctTxt = (v) => (v == null ? '—' : `${(v * 100).toFixed(v < 0.1 ? 1 : 0)}%`);
const msTxt = (v) => (v == null ? '—' : v < 10 ? `${v.toFixed(2)} ms` : `${Math.round(v)} ms`);
const details = (summary, ...children) => h('details', { class: 'dr-raw' }, h('summary', {}, summary), ...children);
const json = (obj) => h('pre', { class: 'dr-pre' }, JSON.stringify(obj, null, 2));

// --- node ---
function renderNodeDrawer(n, dr) {
  const m = n.memory;
  const live = state.data?.nodes.find((x) => x.id === n.id);
  return h(
    'div',
    {},
    h(
      'div',
      { class: 'dr-tags' },
      live ? tierChip(live.tier) : '',
      live?.isMaster ? h('span', { class: 'tag' }, '★ elected master') : '',
      n.roles.map((r) => h('span', { class: 'tag' }, r)),
      h('span', { class: 'muted' }, [n.jvm.version_es && `v${n.jvm.version_es}`, n.host, n.attributes.k8s_node_name && `on ${n.attributes.k8s_node_name}`, n.attributes.box && `box ${n.attributes.box}`].filter(Boolean).join(' · ')),
    ),
    live?.disk?.cache ? cacheNote(live) : '',
    sec(
      'Memory',
      gauge('Heap', m.heapPct, `${fmtBytes(m.heapUsed)} / ${fmtBytes(m.heapMax)}`, usageTone(m.heapPct, 75, 85)),
      gauge('Old gen', m.pressurePct, `${fmtBytes(m.oldUsed)} — pressure ${fmtPct(m.pressurePct)}`, usageTone(m.pressurePct, 75, 85)),
      h('p', { class: 'dr-note' }, 'Heap % saw-tooths with every young GC; old gen is what survives collection. Sustained old gen above ~75% means the node is short on heap.'),
      kvs([
        ['Young', fmtBytes(m.young)],
        ['Survivor', fmtBytes(m.survivor)],
        ['Old gen peak', fmtBytes(m.oldPeak)],
        ['Non-heap', fmtBytes(m.nonHeap)],
        ['JVM threads', fmtNum(m.threads)],
        ['Container limit', n.process.cgroupLimit ? fmtBytes(n.process.cgroupLimit) : '—'],
      ]),
      tbl(
        [{ label: 'GC collector' }, { label: 'Collections', r: true }, { label: 'Total time', r: true }, { label: 'Avg', r: true }],
        n.gc.map((g) => h('tr', {}, h('td', { class: 'mono' }, g.name), h('td', { class: 'r num' }, fmtNum(g.count)), h('td', { class: 'r num' }, fmtDur(g.timeMs)), h('td', { class: 'r num' }, msTxt(g.avgMs)))),
      ),
    ),
    sec(
      'Thread pools',
      h('p', { class: 'dr-note' }, 'Only pools that have done anything since the node started. Rejections mean the queue was full and requests were refused.'),
      tbl(
        [{ label: 'Pool' }, { label: 'Threads', r: true }, { label: 'Active', r: true }, { label: 'Queue', r: true }, { label: 'Rejected', r: true }, { label: 'Completed', r: true }],
        n.threadPools.map((p) =>
          h(
            'tr',
            {},
            h('td', { class: 'mono' }, p.name),
            h('td', { class: 'r num' }, `${p.threads}${p.largest > p.threads ? ` (max ${p.largest})` : ''}`),
            h('td', { class: 'r num' }, String(p.active)),
            h('td', { class: 'r num' }, p.queue ? h('span', { class: 'tag warn' }, String(p.queue)) : '0'),
            h('td', { class: 'r num' }, p.rejected ? h('span', { class: 'tag crit' }, fmtNum(p.rejected)) : '0'),
            h('td', { class: 'r num muted' }, fmtNum(p.completed)),
          ),
        ),
      ),
    ),
    sec(
      'Circuit breakers',
      h(
        'div',
        { class: 'dr-gauges' },
        n.breakers.map((b) => gauge(b.name.replace(/_/g, ' '), b.pct, `${fmtBytes(b.estimated)} / ${fmtBytes(b.limit)}${b.tripped ? ` · ${b.tripped} tripped` : ''}`, b.tripped ? 'critical' : usageTone(b.pct, 70, 90))),
      ),
    ),
    sec(
      'Caches',
      kvs([
        ['Query cache', `${fmtBytes(n.caches.query.bytes)} · hit ${pctTxt(n.caches.query.hitRatio)}`, false, `${n.caches.query.evictions} evictions`],
        ['Request cache', `${fmtBytes(n.caches.request.bytes)} · hit ${pctTxt(n.caches.request.hitRatio)}`],
        ['Fielddata', `${fmtBytes(n.caches.fielddata.bytes)}${n.caches.fielddata.evictions ? ` · ${n.caches.fielddata.evictions} evictions` : ''}`, n.caches.fielddata.evictions > 0],
      ]),
    ),
    sec(
      'Indexing & merges',
      kvs([
        ['Indexing pressure', `${fmtBytes(n.pressure.current)}${n.pressure.limit ? ` / ${fmtBytes(n.pressure.limit)}` : ''}`, false, 'bytes of write requests in memory right now'],
        ['Pressure rejections', fmtNum(n.pressure.rejections), n.pressure.rejections > 0],
        ['In-flight index ops', fmtNum(n.indexing.current)],
        ['Indexing throttled', fmtDur(n.indexing.throttledMs), n.indexing.throttledMs > 0],
        ['Refreshes', `${fmtNum(n.indexing.refreshes)} · avg ${msTxt(n.indexing.refreshAvgMs)}`],
        ['Flushes', fmtNum(n.indexing.flushes)],
        ['Merges', `${fmtNum(n.indexing.merges)} · ${fmtBytes(n.indexing.mergedBytes)}`],
        ['Merge time', `${fmtDur(n.indexing.mergeTimeMs)}${n.indexing.mergeThrottledMs ? ` (throttled ${fmtDur(n.indexing.mergeThrottledMs)})` : ''}`],
        ['Translog', `${fmtBytes(n.indexing.translogBytes)} (${fmtBytes(n.indexing.translogUncommitted)} uncommitted)`],
        ['Search contexts', `${n.indexing.openContexts} open · ${n.indexing.scrolls} scrolls`],
      ]),
    ),
    sec(
      'Disk & network',
      tbl(
        [{ label: 'Data path' }, { label: 'Type' }, { label: 'Used', r: true }, { label: 'Free', r: true }],
        n.disk.paths.map((p) => h('tr', {}, h('td', { class: 'mono' }, p.path), h('td', {}, p.type ?? '—'), h('td', { class: 'r num' }, `${fmtBytes(p.total - p.available)} / ${fmtBytes(p.total)}`), h('td', { class: 'r num' }, fmtBytes(p.available)))),
      ),
      kvs([
        n.disk.io && ['Disk reads', `${fmtNum(n.disk.io.readOps)} ops · ${fmtBytes(n.disk.io.readBytes)}`],
        n.disk.io && ['Disk writes', `${fmtNum(n.disk.io.writeOps)} ops · ${fmtBytes(n.disk.io.writeBytes)}`],
        n.disk.io && ['I/O busy time', fmtDur(n.disk.io.ioTimeMs)],
        ['Transport', `${n.network.transportOpen ?? '—'} conns · rx ${fmtBytes(n.network.rx)} · tx ${fmtBytes(n.network.tx)}`],
        ['HTTP', `${n.network.httpOpen ?? '—'} open · ${fmtNum(n.network.httpTotal)} since start`],
        ['File descriptors', `${fmtNum(n.process.fds)} / ${fmtNum(n.process.maxFds)}`, n.process.maxFds && n.process.fds / n.process.maxFds > 0.8],
      ]),
    ),
    sec(
      'JVM & OS',
      kvs([
        ['JVM', [n.jvm.vm, n.jvm.version].filter(Boolean).join(' ')],
        ['OS', [n.jvm.os, n.jvm.arch].filter(Boolean).join(' · ')],
        ['Processors', `${n.jvm.allocatedProcessors ?? '—'} allocated of ${n.jvm.processors ?? '—'}`],
        ['Heap flags', n.jvm.args.filter((a) => /^-Xm[sx]/.test(a)).join(' ') || '—'],
      ]),
      details(`JVM arguments (${n.jvm.args.length})`, h('pre', { class: 'dr-pre' }, n.jvm.args.join('\n'))),
    ),
    sec(
      'Hot threads',
      h('p', { class: 'dr-note' }, 'What the busiest threads are doing right now (500 ms sample). Only fetched when you press the button.'),
      h(
        'button',
        {
          class: 'icon-btn',
          onclick: async () => {
            dr.hot = 'Sampling…';
            renderDrawer();
            try {
              const r = await fetch(`/api/node/hot-threads?id=${encodeURIComponent(n.id)}`);
              const b = await r.json();
              dr.hot = r.ok ? b.text.trim() || '(no busy threads)' : `Error: ${b.error}`;
            } catch (err) {
              dr.hot = `Error: ${err.message}`;
            }
            if (state.drawer === dr) renderDrawer();
          },
        },
        dr.hot ? '↻ Sample again' : '▸ Sample hot threads',
      ),
      dr.hot ? h('pre', { class: 'dr-pre' }, dr.hot) : '',
    ),
  );
}

// --- index ---
// Write / read charts for an index or data stream panel, from the server's
// in-memory history (x.series.points: [t, index ops/s, q/s, ms/op, ms/query]).
function loadSection(x, what) {
  const sr = x.series;
  if (!sr) return '';
  const pts = sr.points ?? [];
  const end = pts.at(-1)?.[0] ?? Date.now();
  const start = end - state.range * 60_000;
  const win = pts.filter((p) => p[0] >= start);
  const step = (sr.pollSeconds ?? 20) * 1000;
  const sum = (k) => win.reduce((s, p) => s + (p[k] ?? 0), 0);
  // Op-weighted average latency over the window.
  const avgLat = (rk, lk) => {
    let ops = 0;
    let ms = 0;
    for (const p of win) if (p[lk] != null) (ops += p[rk]), (ms += p[rk] * p[lk]);
    return ops ? ms / ops : null;
  };
  const fmtMs = (v) => (v == null ? '—' : v < 10 ? `${v.toFixed(2)} ms` : `${Math.round(v)} ms`);
  const last = win.at(-1);
  const opts = { start, end, step, fmt: fmtRate };
  const idle = win.length > 1 && !sum(1) && !sum(2);
  return sec(
    'Load',
    h('div', { class: 'dr-load-head' }, h('p', { class: 'dr-note' }, `${what}. Kept in the dashboard's memory for ${Math.round((sr.maxMinutes ?? 180) / 60)} h; reset on restart. Updated when the panel opens or on ↻.`), rangeButtons()),
    win.length < 2
      ? h('p', { class: 'empty' }, 'Collecting samples…')
      : idle
        ? h('p', { class: 'empty' }, `No writes or searches in the last ${RANGES[state.range] ?? `${state.range} min`}.`)
        : h(
            'div',
            { class: 'dr-charts' },
            multiChart('Write', `index ops/s incl. replicas · avg ${fmtMs(avgLat(1, 3))} per op`, [{ key: 'w', label: 'index ops/s', color: '--series-2', values: win.map((p) => ({ t: p[0], v: p[1] })) }], { ...opts, unit: 'ops/s', nowText: fmtRate(last?.[1]) }),
            multiChart('Read', `shard queries/s · avg ${fmtMs(avgLat(2, 4))} per query`, [{ key: 'r', label: 'q/s', color: '--series-1', values: win.map((p) => ({ t: p[0], v: p[2] })) }], { ...opts, unit: 'q/s', nowText: fmtRate(last?.[2]) }),
          ),
  );
}

function renderIndexDrawer(x) {
  const live = state.data?.indices.find((i) => i.name === x.name);
  const lc = x.lifecycle;
  const s = x.settings;
  return h(
    'div',
    {},
    h(
      'div',
      { class: 'dr-tags' },
      live ? statusEl(live.health ?? 'unknown') : '',
      live?.tiers.map((t) => tierChip(t)),
      live?.dataStream ? h('button', { class: 'tag tag-link', onclick: () => openDrawer('datastream', live.dataStream) }, `${live.isWriteIndex ? '✎ write index of ' : 'data stream '}${live.dataStream} ›`) : '',
      live?.orphan ? h('span', { class: 'tag warn' }, 'ORPHAN — not in any data stream') : '',
      s.readOnly ? h('span', { class: 'tag crit' }, 'READ-ONLY block') : '',
    ),
    loadSection(x, 'Operations on this index (all its shard copies)'),
    sec(
      'Overview',
      kvs([
        ['Docs', fmtNum(x.docs.count)],
        ['Deleted docs', `${fmtNum(x.docs.deleted)} (${x.docs.deletedPct.toFixed(1)}%)`, x.docs.deletedPct > 25, 'space reclaimed by merges; high values waste disk'],
        ['Primary size', fmtBytes(x.store.primary)],
        ['Total size', fmtBytes(x.store.total)],
        ['Shards', `${s.shards} × ${1 + s.replicas}`],
        ['Segments', `${fmtNum(x.segments.count)} (${fmtNum(x.segments.priCount)} on primaries)`],
        ['Ingest now', live?.rate ? `${fmtRate(live.rate)} docs/s` : '—'],
        ['Created', s.createdAt ? `${fmtDate(s.createdAt)} (${fmtDur(Date.now() - s.createdAt)} ago)` : '—'],
      ]),
    ),
    sec(
      'Lifecycle',
      lc
        ? h(
            'div',
            {},
            kvs([
              ['Policy', lc.policy],
              ['Phase / action / step', `${lc.phase} / ${lc.action} / ${lc.step}`, lc.step === 'ERROR'],
              ['Age (since rollover)', fmtDur(lc.ageMs)],
              ['In this phase', fmtDur(lc.inPhaseMs)],
              ['In this step', fmtDur(lc.inStepMs), Boolean(live?.ilm?.stuck)],
              ['Deleted in', lc.deletesInMs == null ? 'never' : lc.deletesInMs <= 0 ? 'due now' : fmtDur(lc.deletesInMs)],
              lc.retries ? ['Step retries', String(lc.retries), true] : null,
              lc.failedStep ? ['Failed step', lc.failedStep, true] : null,
            ]),
            lc.policyText ? h('p', { class: 'dr-note' }, lc.policyText) : '',
            live?.ilm?.stuck ? h('div', { class: 'banner warn' }, `Not progressing: ${live.ilm.stuck}`) : '',
            lc.stepInfo ? details('Step info', json(lc.stepInfo)) : '',
          )
        : h('p', { class: 'dr-note' }, live?.orphan ? `No ${LC()} and no data stream: nothing will ever roll this index over or delete it.` : live?.managedBy === 'DSL' ? 'Managed by data stream lifecycle.' : 'Not managed by ILM.'),
    ),
    sec(
      'Shards',
      tbl(
        [{ label: 'Shard' }, { label: 'Type' }, { label: 'Node' }, { label: 'State' }, { label: 'Size', r: true }, { label: 'Docs', r: true }, { label: 'Segments', r: true }],
        x.shards.map((sh) =>
          h(
            'tr',
            { class: 'click', onclick: () => openDrawer('shard', `${x.name}|${sh.shard}|${sh.primary ? 'p' : 'r'}`), title: 'Click for the allocation explanation of this copy' },
            h('td', { class: 'num' }, String(sh.shard)),
            h('td', {}, sh.primary ? 'primary' : 'replica'),
            h('td', { class: 'mono' }, sh.node ? short(sh.node) : h('span', { class: 'tag crit' }, sh.unassignedReason ?? 'unassigned')),
            h('td', {}, sh.state),
            h('td', { class: 'r num' }, h('span', { class: sh.bytes > 50 * 1024 ** 3 ? 'tag warn' : '' }, fmtBytes(sh.bytes))),
            h('td', { class: 'r num' }, fmtNum(sh.docs)),
            h('td', { class: 'r num' }, String(sh.segments)),
          ),
        ),
      ),
    ),
    sec(
      'Mapping & settings',
      gauge('Fields', x.mapping.pct, `${x.mapping.fields} / ${x.mapping.limit} limit`, usageTone(x.mapping.pct, 70, 90)),
      kvs([
        ['Dynamic mapping', String(x.mapping.dynamic)],
        ['Refresh interval', s.refreshInterval],
        ['Codec', s.codec],
        ['Tier preference', s.tierPreference ?? '—'],
        ['Default pipeline', s.defaultPipeline ?? '—'],
        ['Final pipeline', s.finalPipeline ?? '—'],
      ]),
      details(`All index settings (${Object.keys(s.raw).length})`, json(s.raw)),
    ),
    sec(
      'Operations since shards were allocated',
      kvs([
        ['Index ops', `${fmtNum(x.ops.indexTotal)} · avg ${msTxt(x.ops.indexAvgMs)}`],
        ['Index failures', fmtNum(x.ops.indexFailed), x.ops.indexFailed > 0],
        ['Deletes', fmtNum(x.ops.deleteTotal)],
        ['Throttled', fmtDur(x.ops.throttledMs), x.ops.throttledMs > 0],
        ['Queries', `${fmtNum(x.ops.queryTotal)} · avg ${msTxt(x.ops.queryAvgMs)}`],
        ['Fetch avg', msTxt(x.ops.fetchAvgMs)],
        ['Gets', fmtNum(x.ops.getTotal)],
        ['Refreshes', `${fmtNum(x.ops.refreshTotal)} · avg ${msTxt(x.ops.refreshAvgMs)}`],
        ['Flushes', fmtNum(x.ops.flushTotal)],
        ['Merges', `${fmtNum(x.ops.mergeTotal)} · ${fmtBytes(x.ops.mergedBytes)} · ${fmtDur(x.ops.mergeTimeMs)}`],
        ['Translog', `${fmtBytes(x.ops.translogBytes)} · ${fmtNum(x.ops.translogOps)} ops`],
      ]),
    ),
  );
}

// --- pipeline ---
function renderPipelineDrawer(p) {
  const maxTime = Math.max(...p.processors.map((x) => x.timeMs), 1);
  const silent = p.processors.filter((x) => x.ignoreFailure && x.failed > 0);
  const clashes = state.data?.ingest?.pipelines.find((x) => x.name === p.name)?.geoTargetClashes ?? [];
  return h(
    'div',
    {},
    p.description ? h('p', { class: 'dr-note' }, p.description) : '',
    clashes.map((c) =>
      h(
        'div',
        { class: 'banner warn' },
        `GeoIP processors ${c.processors.map((x) => `#${x.index} (${x.field})`).join(', ')} all write to "${c.target}"${c.defaultTarget ? ' (no target_field, so the default)' : ''}. `,
        'Each one overwrites the previous result: the last lookup that succeeds wins, and the document does not say which IP it came from. Give each its own target_field.',
      ),
    ),
    sec(
      'Throughput',
      kvs([
        ['Docs/s now', p.rate != null ? fmtRate(p.rate) : '—'],
        ['Docs since node start', fmtNum(p.total)],
        ['Failed (pipeline)', fmtNum(p.failed), p.failed > 0, 'documents the pipeline as a whole rejected'],
        ['Pipeline on_failure', p.onFailure ? 'yes' : 'none'],
      ]),
      silent.length
        ? h(
            'div',
            { class: 'banner warn' },
            `${silent.length} ${silent.length === 1 ? 'processor fails' : 'processors fail'} silently (ignore_failure): `,
            silent.map((x) => `#${x.index} ${x.type} ${x.summary} — ${x.failedPct.toFixed(1)}% of docs`).join('; '),
            '. The pipeline reports 0 failures, but those documents are missing what the processor adds.',
          )
        : '',
    ),
    sec(
      'Processors',
      h('p', { class: 'dr-note' }, 'In execution order, summed over all ingest nodes. "if" = conditional; skipped documents are not counted.'),
      tbl(
        [{ label: '#' }, { label: 'Processor' }, { label: 'Runs', r: true }, { label: 'Time', r: true }, { label: 'Per doc', r: true }, { label: 'Failed', r: true }],
        p.processors.map((x) =>
          h(
            'tr',
            { class: x.neverRan ? 'dim' : '' },
            h('td', { class: 'num muted' }, String(x.index)),
            h(
              'td',
              { class: 'proc' },
              h('b', {}, x.type),
              ' ',
              h('span', { class: 'mono' }, x.summary),
              h(
                'div',
                { class: 'proc-flags' },
                x.condition ? h('span', { class: 'tag', title: x.condition }, 'if') : '',
                x.ignoreFailure ? h('span', { class: 'tag', title: 'errors are swallowed' }, 'ignore_failure') : '',
                x.onFailure ? h('span', { class: 'tag' }, 'on_failure') : '',
                x.neverRan ? h('span', { class: 'tag warn', title: 'documents reached the pipeline but this processor never executed' }, 'never ran') : '',
              ),
            ),
            h('td', { class: 'r num runs' }, fmtNum(x.count), skippedNote(x)),
            h('td', { class: 'r num' }, cellBar(fmtDur(x.timeMs), x.timeMs / maxTime, '--series-2')),
            h('td', { class: 'r num' }, x.msPerDoc == null ? '—' : `${(x.msPerDoc * 1000).toFixed(1)} µs`),
            h('td', { class: 'r num' }, x.failed ? h('span', { class: x.ignoreFailure ? 'tag warn' : 'tag crit' }, `${fmtNum(x.failed)} · ${x.failedPct.toFixed(1)}%`) : '0'),
          ),
        ),
        'No per-processor stats.',
      ),
    ),
    sec(
      'Per node',
      tbl(
        [{ label: 'Node' }, { label: 'Docs', r: true }, { label: 'Failed', r: true }, { label: 'Time', r: true }],
        p.perNode.map((n) => h('tr', {}, h('td', { class: 'mono' }, short(n.node)), h('td', { class: 'r num' }, fmtNum(n.count)), h('td', { class: 'r num' }, fmtNum(n.failed)), h('td', { class: 'r num' }, fmtDur(n.timeMs)))),
      ),
    ),
    pipelineWiring(p.name),
    p.definitionAvailable ? details('Pipeline definition (JSON)', json(p.definition)) : h('p', { class: 'foot' }, 'Definition not readable (the API key needs read_pipeline).'),
  );
}

// Where a pipeline's documents come from and where they go — from the model.
function pipelineWiring(name) {
  const m = state.data?.ingest?.pipelines.find((x) => x.name === name);
  if (!m) return '';
  const u = m.usedBy;
  const rate = (r) => h('td', { class: 'r num' }, r ? `${fmtRate(r)}/s` : '—');
  const rows = [
    ...u.dataStreams.map((x) => h('tr', {}, h('td', {}, 'data stream'), h('td', {}, h('button', { class: 'link mono', onclick: () => openDrawer('datastream', x.name) }, x.name)), h('td', { class: 'mono' }, `${x.as}_pipeline`), rate(x.rate))),
    ...u.indices.map((x) => h('tr', {}, h('td', {}, 'index'), h('td', { class: 'mono' }, idxLink(x.name)), h('td', { class: 'mono' }, `${x.as}_pipeline`), rate(x.rate))),
    ...m.calledBy.map((c) => h('tr', {}, h('td', {}, 'pipeline'), h('td', {}, pipeLink(c)), h('td', {}, 'pipeline processor'), rate(null))),
    ...u.templates.map((t) => h('tr', { class: 'dim' }, h('td', {}, 'template'), h('td', { class: 'mono', title: t.patterns.join(', ') }, t.template, t.via ? h('small', {}, ` via ${t.via}`) : ''), h('td', {}, `${t.as}_pipeline of new indices`), rate(null))),
  ];
  return [
    sec(
      'Gets documents from',
      h('p', { class: 'dr-note' }, 'Write indices whose index.default_pipeline / final_pipeline is this pipeline, pipelines that call it, and templates that will set it on new indices. A client can also name it per request (?pipeline=).'),
      tbl([{ label: 'Kind' }, { label: 'Name' }, { label: 'As' }, { label: 'Docs/s', r: true }], rows, m.entry === 'request' ? 'Nothing references it — documents arrive with ?pipeline= on the request.' : 'Nothing references it.'),
    ),
    m.calls.length || m.reroutes.length
      ? sec(
          'Hands documents to',
          tbl(
            [{ label: 'Target' }, { label: 'When' }, { label: 'Share of docs', r: true }],
            [
              ...m.calls.map((c) =>
                h(
                  'tr',
                  {},
                  h('td', {}, c.dynamic ? h('span', { class: 'mono' }, c.name) : pipeLink(c.name), c.exists === false ? [' ', h('span', { class: c.ignoreMissing ? 'tag' : 'tag crit' }, c.ignoreMissing ? 'missing, ignored' : 'MISSING')] : ''),
                  h('td', { class: 'mono' }, c.onFailure ? 'on_failure' : c.conditional ?? 'always'),
                  h('td', { class: 'r num' }, c.share != null ? `${(c.share * 100).toFixed(1)}%` : '—'),
                ),
              ),
              ...m.reroutes.map((r) => h('tr', {}, h('td', {}, h('span', { class: 'tag' }, 'reroute'), ' ', h('span', { class: 'mono' }, r)), h('td', {}, '—'), h('td', { class: 'r num' }, '—'))),
            ],
          ),
        )
      : '',
  ];
}

// --- ILM ---
function renderIlmDrawer(x, dr) {
  // Opened from one policy → only that policy; opened as "all" → every policy in use.
  const selected = dr.key;
  const one = selected ? x.policies.find((p) => p.name === selected) : null;
  const used = one ? [one] : x.policies.filter((p) => p.indexCount > 0);
  const unused = one ? [] : x.policies.filter((p) => p.indexCount === 0);
  const problems = used.flatMap((p) => p.indices.filter((i) => i.error || i.stuck).map((i) => ({ ...i, policy: p.name })));
  return h(
    'div',
    {},
    h(
      'div',
      { class: 'dr-tags' },
      isOS() ? h('span', { class: 'tag' }, 'ISM') : h('span', { class: `status tone-${x.status === 'RUNNING' ? 'ok' : 'critical'}` }, h('i', { class: 'dot' }), `ILM ${x.status?.toLowerCase() ?? 'unknown'}`),
      one
        ? h('button', { class: 'link', onclick: () => openDrawer('ilm', '') }, `‹ All policies (${x.policies.filter((p) => p.indexCount > 0).length} in use)`)
        : h('span', { class: 'muted' }, `${used.length} policies in use · ${unused.length} unused`),
    ),
    selected && !one ? h('p', { class: 'empty' }, `No ${LC()} policy named "${selected}".`) : '',
    problems.length
      ? sec(
          'Needs attention',
          tbl(
            [{ label: 'Index' }, { label: 'Policy' }, { label: 'Where' }, { label: 'Problem' }],
            problems.map((i) => h('tr', {}, h('td', { class: 'mono' }, idxLink(i.name)), h('td', {}, i.policy), h('td', {}, `${i.phase}/${i.action}/${i.step}`), h('td', {}, i.error ? `${i.error.failedStep}: ${i.error.reason ?? ''}` : i.stuck))),
          ),
        )
      : '',
    used.map((p) =>
      h(
        'section',
        { class: `dr-sec dr-policy ${p.name === selected ? 'sel' : ''}` },
        h(
          'h3',
          {},
          one ? '' : h('button', { class: 'link policy-link', onclick: () => openDrawer('ilm', p.name) }, p.name),
          h('span', { class: 'muted' }, `${one ? '' : ' · '}${p.indexCount} ${p.indexCount === 1 ? 'index' : 'indices'}${p.dataStreams.length ? ` · ${p.dataStreams.length} ${p.dataStreams.length === 1 ? 'data stream' : 'data streams'}` : ''}`),
        ),
        h(
          'div',
          { class: 'phases' },
          p.phases.map((ph, i) =>
            h(
              'div',
              { class: `phase ph-${ph.name}` },
              h('div', { class: 'ph-name' }, ph.name, h('span', {}, i === 0 ? 'at creation' : `after ${ph.minAge}`)),
              h('ul', {}, ph.actions.length ? ph.actions.map((a) => h('li', {}, h('b', {}, a.name), actionText(a))) : h('li', { class: 'muted' }, 'no actions')),
            ),
          ),
        ),
        p.dataStreams.length ? h('p', { class: 'dr-note' }, `Data streams: ${p.dataStreams.join(', ')}`) : '',
        tbl(
          [{ label: 'Indices by phase / action / step' }, { label: 'Count', r: true }],
          p.steps.map((st) => h('tr', {}, h('td', { class: 'mono' }, st.step), h('td', { class: 'r num' }, String(st.count)))),
        ),
        (one ? (...c) => h('div', {}, h('h3', { class: 'dr-sub' }, `Indices (${p.indices.length})`), ...c.slice(1)) : details)(
          `Indices (${p.indices.length})`,
          tbl(
            [{ label: 'Index' }, { label: 'Step' }, { label: 'Age', r: true }, { label: 'In step', r: true }, { label: 'Deleted in', r: true }, { label: 'Size', r: true }],
            p.indices.map((i) =>
              h(
                'tr',
                { class: i.error || i.stuck ? 'bad' : '' },
                h('td', { class: 'mono' }, idxLink(i.name)),
                h('td', {}, `${i.phase}/${i.step}`),
                h('td', { class: 'r num' }, fmtDur(i.ageMs)),
                h('td', { class: 'r num' }, fmtDur(i.inStepMs)),
                h('td', { class: 'r num' }, i.deletesInMs == null ? '—' : fmtDur(Math.max(0, i.deletesInMs))),
                h('td', { class: 'r num' }, fmtBytes(i.bytes)),
              ),
            ),
          ),
        ),
        details('Policy definition (JSON)', json(p.definition)),
      ),
    ),
    unused.length ? details(`${unused.length} policies with no indices (mostly Elastic built-ins)`, h('p', { class: 'dr-note' }, unused.map((p) => p.name).join(', '))) : '',
  );
}

function actionText(a) {
  const c = a.cfg ?? {};
  const parts = Object.entries(c)
    .filter(([, v]) => v != null && typeof v !== 'object')
    .map(([k, v]) => `${k} ${v}`);
  return parts.length ? h('span', { class: 'muted' }, ` ${parts.join(', ')}`) : '';
}

function idxLink(name) {
  return h('button', { class: 'link mono', onclick: () => openDrawer('index', name) }, name);
}

// --- data stream ---
function renderDataStreamDrawer(x) {
  const DAY = 86_400_000;
  const fc = x.forecast;
  return h(
    'div',
    {},
    h(
      'div',
      { class: 'dr-tags' },
      statusEl(x.status || 'unknown'),
      freshness(x.lastWriteAgoMs),
      x.hidden ? h('span', { class: 'tag' }, 'hidden') : '',
      x.system ? h('span', { class: 'tag' }, 'system') : '',
      x.indexMode && x.indexMode !== 'standard' ? h('span', { class: 'tag' }, `index_mode ${x.indexMode}`) : '',
      x.failureStore.enabled ? h('span', { class: 'tag' }, `failure store (${x.failureStore.indices} indices)`) : '',
    ),
    loadSection(x, 'Summed over all backing indices: writes go to the write index, searches hit every backing index they cover'),
    sec(
      'Overview',
      kvs([
        ['Ingest now', x.rate ? `${fmtRate(x.rate)} docs/s` : '—'],
        ['Disk per day', fc?.bytesPerDay ? fmtBytes(fc.bytesPerDay) : '—', false, 'incl. replicas, at the current ingest rate'],
        ['Size', fmtBytes(x.storeBytes)],
        ['Backing indices', `${x.backing.length} (generation ${x.generation})`],
        ['Avg doc size', fc?.avgDocBytes ? fmtBytes(fc.avgDocBytes) : '—', false, 'on disk, incl. replicas'],
        ['Template', x.template ?? '—'],
        ['Lifecycle', x.ilmPolicy ? `${LC()} ${x.ilmPolicy}` : x.managedBy === 'Data stream lifecycle' ? `DSL${x.retention ? `, keep ${x.retention}` : ', no retention'}` : 'none', !x.ilmPolicy && !x.retention],
        ['Newest event', x.maxTimestamp ? new Date(x.maxTimestamp).toLocaleString() : '—'],
      ]),
      x.policyText ? h('p', { class: 'dr-note' }, x.policyText) : '',
    ),
    x.rollover ? rolloverSection(x) : '',
    sec('Retention timeline', h('p', { class: 'dr-note' }, 'Every backing index by age since rollover, coloured by the tier it is on now. Dot size = index size.'), retentionTimeline(x, DAY)),
    sec(
      'Volume per generation',
      h('p', { class: 'dr-note' }, 'Size of each backing index on disk (incl. replicas), oldest first. Rising bars = more data per rollover period.'),
      columns(
        [...x.backing]
          .sort((a, b) => (a.generation ?? 0) - (b.generation ?? 0))
          .map((b) => ({
            label: b.generation ? `#${b.generation}` : '?',
            value: b.bytes,
            text: fmtBytes(b.bytes, 0),
            color: tierColor(b.tiers[0]),
            tip: [b.name, `${fmtBytes(b.bytes)} · ${fmtNum(b.docs)} docs`, `tier ${b.tiers.join(', ') || '—'}`, b.createdAt ? `created ${new Date(b.createdAt).toLocaleString()}` : ''].filter(Boolean),
          })),
        { height: 130 },
      ),
    ),
    sec(
      'Backing indices',
      tbl(
        [{ label: 'Index' }, { label: 'Tier' }, { label: LC() }, { label: 'Age', r: true }, { label: 'Deleted in', r: true }, { label: 'Docs', r: true }, { label: 'Size', r: true }, { label: 'Shards', r: true }],
        [...x.backing]
          .sort((a, b) => (b.generation ?? 0) - (a.generation ?? 0))
          .map((b) =>
            h(
              'tr',
              { class: b.error || b.stuck ? 'bad' : '' },
              h('td', { class: 'mono' }, h('button', { class: 'link mono', title: b.isWrite ? 'write index' : null, onclick: () => openDrawer('index', b.name) }, `${b.isWrite ? '✎ ' : ''}${b.name}`)),
              h('td', {}, b.tiers.map((t) => tierChip(t))),
              h('td', {}, b.phase ? `${b.phase}/${b.step}` : h('span', { class: 'muted' }, b.managedBy ?? '—')),
              h('td', { class: 'r num' }, fmtDur(b.ageMs)),
              h('td', { class: 'r num' }, b.deletesInMs == null ? '—' : b.deletesInMs <= 0 ? h('span', { class: 'tag' }, 'due') : fmtDur(b.deletesInMs)),
              h('td', { class: 'r num' }, fmtNum(b.docs)),
              h('td', { class: 'r num' }, fmtBytes(b.bytes)),
              h('td', { class: 'r num' }, b.pri != null ? `${b.pri}×${1 + b.rep}` : '—'),
            ),
          ),
      ),
    ),
    sec(
      'Write index settings',
      kvs([
        ['Write index', x.writeIndex ? idxLink(x.writeIndex) : '—'],
        ['Shards', x.write.shards ? `${x.write.shards} × ${1 + (x.write.replicas ?? 0)}` : '—', x.write.replicas === 0],
        ['Refresh interval', x.write.refreshInterval],
        ['Codec', x.write.codec],
        ['Tier preference', x.write.tierPreference ?? '—'],
        ['Ingest pipeline', x.write.defaultPipeline ? h('button', { class: 'link mono', onclick: () => openDrawer('pipeline', x.write.defaultPipeline) }, x.write.defaultPipeline) : '—'],
        ['Final pipeline', x.write.finalPipeline ?? '—'],
        ['Mapped fields', x.write.fields != null ? `${x.write.fields} / ${x.write.fieldLimit}` : '—', x.write.fields != null && x.write.fields / x.write.fieldLimit > 0.8],
        ['Dynamic mapping', String(x.write.dynamic)],
        ['Timestamp field', x.timestampField],
      ]),
    ),
  );
}

function rolloverSection(x) {
  const r = x.rollover;
  const row = (label, c, fmtVal) =>
    c ? gauge(label, c.pct, `${fmtVal(c.current)} / ${fmtVal(c.limit)}${c.etaMs != null ? ` · in ~${fmtDur(c.etaMs)}` : ''}`, c.pct >= 100 ? 'warning' : 'ok') : '';
  return sec(
    'Next rollover',
    row('By age', r.byAge, (v) => fmtDur(v)),
    row('By shard size', r.bySize, (v) => fmtBytes(v)),
    h(
      'p',
      { class: 'dr-note' },
      r.emptyBlocks
        ? 'The write index is empty — rollover waits for at least one document (min_docs: 1).'
        : r.next
          ? `Expected in ~${fmtDur(r.next.eta)}, triggered by ${r.next.by === 'age' ? 'max_age' : 'max_primary_shard_size'} at the current ingest rate.`
          : 'No ETA — no ingest right now.',
    ),
  );
}

function retentionTimeline(x, DAY) {
  // Axis = age since rollover. Bands: one per phase, then "deleted". Each band
  // gets at least 15% of the width so a 2h hot phase is visible next to 90d warm.
  const ages = x.backing.map((b) => b.ageMs ?? 0);
  const end = x.deleteAfterMs ?? Math.max(...ages, DAY) * 1.15;
  const phases = (x.phases.length ? x.phases : [{ name: 'hot', minAgeMs: 0 }]).map((p, i, arr) => ({ name: p.name, from: p.minAgeMs, to: i + 1 < arr.length ? arr[i + 1].minAgeMs : end }));
  const MIN = 15;
  const raw = phases.map((p) => Math.max(0, p.to - p.from));
  const total = raw.reduce((a, b) => a + b, 0) || 1;
  let widths = raw.map((d) => Math.max(MIN, (d / total) * 100));
  const k = 100 / widths.reduce((a, b) => a + b, 0);
  widths = widths.map((w) => w * k);
  const starts = widths.map((_, i) => widths.slice(0, i).reduce((a, b) => a + b, 0));
  const pos = (age) => {
    const i = Math.max(0, phases.findIndex((p) => age >= p.from && age < p.to));
    const p = phases[age >= end ? phases.length - 1 : i];
    const j = phases.indexOf(p);
    const f = p.to > p.from ? Math.min(1, (age - p.from) / (p.to - p.from)) : 0;
    return starts[j] + f * widths[j];
  };
  const maxBytes = Math.max(...x.backing.map((b) => b.bytes), 1);
  return h(
    'div',
    { class: 'tl-ds' },
    h(
      'div',
      { class: 'tl-bands' },
      phases.map((p, i) => h('div', { class: `tl-band ph-${p.name}`, style: { width: `${widths[i]}%` } }, h('span', {}, p.name), h('small', {}, i === 0 ? '0' : fmtDur(p.from)))),
      h('div', { class: 'tl-end' }, h('small', {}, x.deleteAfterMs != null ? `delete ${fmtDur(x.deleteAfterMs)}` : 'never deleted')),
    ),
    h(
      'div',
      { class: 'tl-dots' },
      x.backing.map((b) => {
        const size = 8 + Math.sqrt(b.bytes / maxBytes) * 18;
        return hoverTip(
          h('i', {
            class: `tl-dot ${b.isWrite ? 'write' : ''}`,
            style: { left: `${pos(b.ageMs ?? 0)}%`, width: `${size}px`, height: `${size}px`, '--c': `var(${tierColor(b.tiers[0])})` },
            onclick: () => openDrawer('index', b.name),
          }),
          () => [b.name, `${b.isWrite ? 'write index · ' : ''}age ${fmtDur(b.ageMs)}`, `${b.phase ?? '—'}${b.step ? ` / ${b.step}` : ''} on ${b.tiers.join(', ') || '—'}`, `${fmtBytes(b.bytes)} · ${fmtNum(b.docs)} docs`, b.deletesInMs != null ? `deleted in ${fmtDur(Math.max(0, b.deletesInMs))}` : 'no delete phase'],
        );
      }),
    ),
  );
}
