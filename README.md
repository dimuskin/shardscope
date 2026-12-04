<p align="center"><img src="docs/icon.svg" alt="" width="112"></p>

<h1 align="center">shardscope</h1>

<p align="center">
  <a href="https://github.com/dimuskin/shardscope/actions/workflows/ci.yml"><img src="https://github.com/dimuskin/shardscope/actions/workflows/ci.yml/badge.svg" alt="ci"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/dimuskin/shardscope" alt="license"></a>
  <a href="https://shardscope.terra.ee/"><img src="https://img.shields.io/badge/demo-live-brightgreen" alt="demo"></a>
</p>

**A read-only Elasticsearch and OpenSearch cluster dashboard that goes down to the shard:** why a shard is unassigned, what keeps it from moving, and how its copies compare. Around that it covers health, nodes, indices, data streams, ingest pipelines, ILM / ISM and a capacity forecast.

- **One small container.** Node ≥ 20, no npm dependencies, no database. It talks only to the cluster's REST API and finds out by itself whether that is Elasticsearch or OpenSearch.
- **Read-only by construction.** It runs on an API key that can read stats and metadata but not documents (`_search` returns 403).
- **Light on the cluster.** About 27 requests and 620 KB a minute on a 400-shard cluster. However many people have the page open, ES sees one poller.
- **Explains rather than lists.** It shows effective disk watermarks, ILM indices that stopped progressing, orphaned `.ds-` indices, processors failing silently under `ignore_failure`, and days until a tier hits its low watermark.

**[Live demo →](https://shardscope.terra.ee/)** on anonymized data from a real 9-node hot/warm cluster.

[![Overview](docs/overview.png)](https://shardscope.terra.ee/)

## Quick start

Try it without a cluster on the bundled demo data (an anonymized snapshot of a real 9-node hot/warm cluster, with live-looking rates):

```sh
docker run --rm -p 8080:8080 ghcr.io/dimuskin/shardscope:demo
# add -e ES_MOCK_SHARD_TROUBLE=1 to see unassigned, initializing and relocating shards
```

There are two images: `ghcr.io/dimuskin/shardscope:<version>` is the dashboard, and `:<version>-demo` (or `:demo` for the latest release) is the same app with the demo data baked in. The dashboard image carries no fixtures.

Against your cluster, with a read-only key ([Elasticsearch](#read-only-api-key), [OpenSearch](#read-only-access-on-opensearch)), take [`compose.yaml`](compose.yaml) and put the connection in a `.env` file next to it:

```sh
curl -O https://raw.githubusercontent.com/dimuskin/shardscope/main/compose.yaml
printf 'ES_URL=https://my-cluster:9200\nES_API_KEY=<encoded>\n' > .env
docker compose up -d
```

For a private CA, uncomment `ES_CA_FILE` and the volume in `compose.yaml`. Or as a one-off:

```sh
docker run --rm -p 8080:8080 -e ES_URL=https://my-cluster:9200 -e ES_API_KEY=<encoded> ghcr.io/dimuskin/shardscope
```

Open http://localhost:8080.

### Kubernetes (Helm)

Next to an [ECK](https://www.elastic.co/guide/en/cloud-on-k8s/current/index.html) cluster, install into the cluster's namespace. The URL and ECK's CA secret are derived from the Elasticsearch resource's name:

```sh
kubectl -n elastic-system create secret generic shardscope-api-key --from-literal=ES_API_KEY='<encoded>'
helm install shardscope oci://ghcr.io/dimuskin/charts/shardscope -n elastic-system \
  --set cluster.eck.name=elasticsearch \
  --set auth.existingSecret=shardscope-api-key
```

Any other Elasticsearch or OpenSearch: `--set cluster.url=https://my-cluster:9200`, plus `tls.caSecret.name` for a private CA. To try it with no cluster: `--set cluster.mock=true`. Ingress, resources and extra env vars are in [`values.yaml`](charts/shardscope/values.yaml); `helm test shardscope` checks that it reached the cluster.

It always runs as a single replica, because rates and history live in memory. The page has no login of its own: if it is reachable from outside, put it behind your ingress's auth.

Without Helm, [`deploy/kubernetes/shardscope.yaml`](deploy/kubernetes/shardscope.yaml) is the same for ECK as plain manifests.

It has been run against Elasticsearch 9.x and OpenSearch 3.x; the product is detected from `GET /` at startup (see [OpenSearch](#opensearch)). Every section degrades on its own if an API or a privilege is missing, and the failure is listed in the page footer.

| Shards: not started, with recovery progress | Shard panel: copies side by side, allocation |
|---|---|
| ![Shards](docs/shards.png) | ![Shard panel](docs/shard-panel.png) |

## What it shows

**Overview**
- **Tiles:** cluster health, node count by tier, indexing ops/s and search q/s (with sparklines), storage (total, primary, disk used), documents, shards and average JVM heap on data nodes.
- **Attention:** one list, worst first. It merges every non-green indicator from `GET _health_report` (with its diagnosis) and issues the dashboard derives itself:
  - a node that left the cluster;
  - disk above the low / high / flood watermark, using the **effective** thresholds (see below);
  - JVM heap, memory pressure (old gen / heap) or CPU above the threshold as a 5-minute average, so a single GC peak doesn't count;
  - thread pool rejections or circuit-breaker trips in the last 15 minutes;
  - ILM steps in `ERROR`; ILM indices **not progressing** (waiting for rollover well past `max_age` while holding documents, or sitting in any other step for `ILM_STUCK_HOURS`); ILM stopped;
  - unassigned shards, with `_cluster/allocation/explain`;
  - **no snapshot repository or SLM policy**, which `_health_report` reports as green;
  - **orphaned `.ds-` indices** that no data stream owns. A plain index without ILM is not flagged: reference or search indices are meant to live forever;
  - **indices with no replica** (non-system, over 1 GB): one node failure loses them;
  - shards over 50 GB, and a cluster where most shards are under 1 GB;
  - a tier reaching its low watermark within 14 days, or a retention that won't fit the disk (see *Capacity forecast*);
  - ingest pipeline failures in the last 15 minutes;
  - a write index, template or pipeline processor pointing at a **pipeline that does not exist** (writes to it are rejected);
  - processors with `ignore_failure` that fail on more than `INGEST_SILENT_FAIL_PERCENT` of documents (info);
  - data streams that were written to in the last 24h but have gone quiet;
  - future `@timestamp`s;
  - license expiry.
- **Health report:** every `_health_report` indicator as one line of status dots; hover for its symptom.
- **Topology:** one column per tier (for example master / hot / warm). Each node shows CPU, heap and disk meters with the low-watermark tick, indexing and search rates, and a ★ on the elected master. Click a node to open its details.
- **Load:** indexing rate, search rate, indexing latency (ms per op) and search latency (ms per shard query) over 15m / 1h / 3h, with a hover crosshair.
- **Storage treemap:** one block per index family (a data stream, or an index name without its date and generation suffix), split by the tier its shards sit on. Hover for size, docs, ingest and per-tier bytes. Click to filter the Indices tab.
- **Capacity forecast:** one card per data tier. It shows used space now, the steady-state size the tier will settle at, the low watermark, and how many days until the low watermark. The table under each card lists what lands on that tier, with GB/day, retention, size now and steady-state size; anything with no delete phase is marked *forever*. See *How the forecast works*.
- **Disk per node:** used space with low, high and flood ticks.
- **Busiest indices:** the top 8 by index ops/s and by search q/s over the last 5 minutes, with latency. Click one to open its details.

**Nodes:** a card per node, grouped by tier. It shows roles, version, IP, the k8s node, CPU / heap / old gen / RAM / disk meters, CPU and heap sparklines, shards (primaries and replicas), docs, index data, indexing and search rates and latencies, write and search thread pools, segments and merges, rejections, breakers and uptime. Below the cards is a shard-balance bar per data node.

**Indices:** a sortable, filterable table with these columns:
- name, with its data stream (✎ marks the write index);
- health and tier;
- lifecycle: ILM policy, phase and age; DSL; none; ORPHAN; or ILM ERROR;
- shards, docs, ingest docs/s and search q/s;
- size and largest shard;
- creation date, and when ILM deletes it (*never* for orphans).

Filters: hide or show system indices, only problems, by tier.

**Data streams:** health, last write (newest `@timestamp`, with a freshness dot), ingest docs/s, size, disk added per day, backing indices, generation, retention spelled out from the ILM policy (for example "rollover 1d / 30 GB/shard → warm after 1h → delete after 7d") or DSL retention, the ingest pipeline of the write index (`default_pipeline`, plus `final_pipeline` if set), and template.

**Ingest:** works on any cluster; every part degrades on its own if an API is missing.

- **Tiles:** docs/s through pipelines, average time per doc, failures in the last 15 minutes, silent failures, and active / defined pipelines.
- **Routing:** for every pipeline that runs first, it shows where documents come from, the pipeline itself, and what it hands them to:
  - sources are data streams (by their write index), plain or orphaned indices, or *client request* when nothing references the pipeline and the client sends `?pipeline=`;
  - after the pipeline come `pipeline` processors (with the share of docs and their `if`) and `reroute` targets.
- **Load:** docs/s per pipeline and per node. The top three get their own colour, the rest are summed as *Other*.
- **Pipelines table:**
  - where its documents come from: data streams, indices, calling pipelines, templates;
  - docs/s, time per doc, share of ingest time, processor count;
  - failures in total and in the last 15 minutes, the worst silent-failure %, and documents in flight.

  Built-in pipelines that nothing uses are hidden behind a checkbox.
- **Silent failures:** every `ignore_failure` processor that fails, with the % of the documents it saw.
- **GeoIP** (Elasticsearch): the databases on each node, downloads (failed, expired) and the lookup cache: entries, hit ratio, evictions and time spent on misses. Issues:
  - an expired database (processors stop enriching and tag `_geoip_expired_database`);
  - a database that a running processor needs is missing on a node that receives documents;
  - a hit ratio under 80% with over 1M misses (raise `ingest.geoip.cache_size`);
  - several GeoIP / `ip_location` processors in one pipeline writing to the same `target_field`, so each overwrites the previous one (also a banner in the pipeline panel).
- **Ingest nodes:** docs/s, time per doc and failures per node. A pipeline runs on the node that received the bulk request.

**Shards:**
- shard states and shard problems (unassigned with allocation explain, no replica, too large or too many shards);
- **Not started:** every shard copy that isn't `STARTED`:
  - *unassigned* copies show the reason in plain words (`NODE_LEFT` → *its node left the cluster*), ES's details and how long it has been unassigned;
  - *initializing* and *relocating* copies show source → target node and recovery progress (bytes %, stage, type, running time);
  - click a row (here, or in the Shards table of an index panel) for `_cluster/allocation/explain` of that copy: whether it can be allocated (or stay), failed attempts, **what blocks it** (each decider that said no and on which nodes, ordered by the best-ranked node it blocks), and the node-by-node decision;
- **Busiest shards:** the top 10 copies by index ops/s and by search q/s over the last minute, with their share of all shard-level load, and **shard load by node**: uneven shares within one tier mean a hot spot. Rates come from two consecutive `_cat/shards` samples, so they appear a minute after start;
- a histogram of primary shard sizes (against the 10–50 GB guidance) and shard balance.

The **shard panel** also shows all copies of that shard side by side (`/<index>/_stats?level=shards` and `/<index>/_recovery`, on click only):
- live ops/s and q/s, docs, size, segments;
- how many operations a replica is **behind its primary** (local checkpoints);
- indexing, search, get, merge, refresh and flush totals with average times, throttling, uncommitted translog, cache hit rates;
- the last recovery of each copy: type, source node, when, how long, how much was reused.

**Lifecycle:** everything that rolls over, moves or deletes data, and backs it up:
- lifecycle problems (ILM errors and stuck indices, orphaned `.ds-` indices, snapshot issues);
- ILM status and policy × phase counts;
- data streams on the data stream lifecycle (DSL) with their retention;
- SLM policies and their last success.

### Detail drawers (click-only)

Clicking a node, an index, a data stream, a pipeline, a shard or an ILM policy opens a panel on the right. Its data is fetched only when the panel opens, or when you press ↻. It is never polled and is cached on the server for 10–30s (see *Refresh and caching*). The URL records the open panel (`?d=index:<name>`), so a link opens straight on it. Esc closes it.

- **Node:**
  - memory: heap, old gen / memory pressure, young and survivor, non-heap, container limit;
  - every GC collector with count, total time and average;
  - every thread pool that has done anything, with queue and rejections;
  - circuit breakers, estimated against their limit;
  - query, request and fielddata caches with hit ratio and evictions;
  - indexing pressure, refreshes, flushes, merges (including throttled time) and translog;
  - data paths, disk I/O, transport and HTTP connections, file descriptors;
  - JVM version and arguments, processors;
  - **hot threads** behind a button, as a 500 ms sample.
- **Index** and **data stream:** a *Load* section with two charts: write (index ops/s incl. replicas) and read (shard queries/s), each with average latency, over 15m / 1h / 3h. A data stream sums its backing indices. They come from the `_stats/indexing,search` the fast loop already polls, kept in memory for `HISTORY_MINUTES` and only for indices that did something, so idle indices cost nothing. Reset on restart.
- **Index:**
  - docs and deleted docs, primary and total size, segments;
  - lifecycle: policy, phase / action / step, time in phase and in step, deletion date, retries, step info;
  - each shard with its node, size, docs and segments;
  - mapping fields against `total_fields.limit`, key settings, and all settings;
  - operation totals: index, query, fetch, refresh, flush, merge and translog.
- **Ingest pipeline:**
  - **per-processor stats in execution order**: runs (with the share an `if` skipped), time, per-doc cost, failures;
  - flags `if`, `ignore_failure` and `never ran`;
  - a banner when a processor with `ignore_failure` is failing. Its failures are swallowed, so the pipeline still reports 0;
  - per-node breakdown;
  - which indices use it as `default_pipeline` / `final_pipeline`;
  - the definition as JSON.
- **ILM:**
  - ILM status;
  - every policy in use, drawn as phase cards with their actions;
  - indices by phase / action / step, plus each index's age, time in step and deletion date;
  - a *Needs attention* list of stuck or failing indices;
  - the policy JSON.

The server only accepts node ids, index names and pipeline names that are in its current model, so the panels can't be used to call arbitrary ES paths.

### How the forecast works

For each data stream: **GB/day** = ingest docs/s averaged over `FORECAST_WINDOW_MINUTES` (60) × the stream's average document size including replicas. Its ILM policy then gives **how long data stays on each tier**:

- **hot:** until rollover plus the next phase's `min_age`. Rollover happens at `max_age` or when a shard reaches `max_primary_shard_size`, whichever comes first at the current rate;
- **later tiers:** from one phase's `min_age` to the next phase's;
- **end:** `delete`.

`min_age` counts from rollover.

**Steady state** per tier = Σ GB/day × days. Data with no delete phase grows forever and is the only growth left once retention windows are full. A non-data-stream index that keeps growing without ILM (an orphan being written to) counts the same way. Days to the low watermark are worked out from that growth. The numbers are only as good as the last hour's ingest, so the first 10 minutes after a restart are labelled *warming up* and raise no issue.


The page also has a theme toggle (auto, dark, light; or `?theme=dark` in the URL), TV mode (`⛶` or `?tv`, Overview only, Esc to exit), and per-tab deep links (`/#nodes`, `/#indices`, …). Filters and sort orders are remembered per browser.

### Effective disk watermarks

Percentage watermarks are capped by `*.max_headroom`. Elasticsearch needs `min(total × (100 − pct)%, headroom)` free, so on a big disk the real threshold is far above the nominal percent. With the defaults (`85%`, `200GB`), a 416 GB hot disk hits *low* at 85%, but a 14 TB warm disk only hits it at ~98.6%. The dashboard computes this per node; a flat 85% line would be wrong for every warm node.

### Frozen nodes

On a dedicated frozen node (`data_frozen` is its only data role), the disk holds the searchable-snapshot **shared cache**, not index data. Elastic Cloud allocates it up front at about 90% of the disk, so a high "used" is normal. shardscope therefore:

- labels the meter *cache*, with a note in the node card and its panel;
- applies only `flood_stage.frozen` (95% by default, `max_headroom` 20 GB). Low and high watermarks don't apply to these nodes in Elasticsearch either;
- leaves these disks out of the Storage tile's disk %, and leaves the frozen tier out of the capacity forecast. Its data lives in the snapshot repository;
- shows how much snapshot data is mounted there (the `dataset` column of `_cat/shards`) per node, per tier and in the Storage tile.

A partially mounted index (local `store.size` well under `dataset.size`) shows its `dataset.size` in the Indices tab, marked ❄. A data stream's size adds its ❄ backing indices to the local size. Shard sizes, the histogram and *Many small shards* use the larger of `store` and `dataset`. *Shards over 50 GB* leaves out frozen copies, because they recover from the snapshot on demand. `dataset.size` in `_cat/indices` counts primaries only, while `store.size` includes replicas.

### Where the numbers come from

Elasticsearch only exposes cumulative counters (`index_total`, `query_total`, `rejected`, …). The server samples them in the background every `POLL_SECONDS` and turns the deltas into rates. The history lives in memory, holds `HISTORY_MINUTES` (default 3h), and is lost on restart. A counter that drops (node restart) yields no rate for that interval rather than a negative one.

- **Indexing / search rate:** `_nodes/stats`, summed over nodes. Indexing counts primaries + replicas. Search counts query-phase executions, one per shard searched.
- **Ingest docs/s** for an index or data stream: growth of primary `docs.count` from `_cat/indices`, averaged over `INDEX_RATE_WINDOW_SECONDS` (5 min).
- Everything else comes from the latest response.

| loop | calls |
|---|---|
| fast, `POLL_SECONDS` (20s) | `_cluster/health`, `_nodes/stats` (with `filter_path`, incl. per-pipeline ingest counters and old gen), `_cat/nodes`, `_cat/indices`, `_stats/indexing,search` per index |
| slow, `SLOW_POLL_SECONDS` (60s) | `_cluster/stats`, `_health_report`, `_cat/shards` (with per-copy indexing and search counters), `_data_stream`, `_data_stream/_stats`, `_ilm/explain`, `_ilm/policy`, `_ilm/status`, `_slm/policy`, `_cluster/settings` (watermarks), `_license`, plus `_cluster/allocation/explain` while shards are unassigned and `_cat/recovery?active_only=true` while shards initialize or relocate |
| meta, `META_POLL_SECONDS` (300s) | `_ingest/pipeline`, `index.default_pipeline/final_pipeline` of all indices, `_index_template` and `_component_template` (only their pipeline settings, via `filter_path`), `_ingest/geoip/stats` (Elasticsearch), per-processor `_nodes/stats/ingest` **only for pipelines that have run**, split into several requests when the list outgrows the 4096-byte request line (~10 KB instead of ~250 KB for all built-in ones) |
| on OpenSearch | `_plugins/_ism/explain` and `_plugins/_ism/policies` instead of `_ilm/*`; `_plugins/_sm/policies` and its `_explain` instead of `_slm/policy`; `_health_report`, `_license` and `_ilm/status` are not called |
| on click only | node stats/info/hot threads, index settings/mapping/stats/shards/explain, allocation explain, shard-level stats and recoveries of one shard, pipeline definition + per-processor stats + usage, all ILM policies |

Measured on a 9-node production cluster (179 indices, 394 shards): about 27 requests and 620 KB a minute, under 0.3 s of ES time a minute; every call answers in 1–20 ms. That is less than Metricbeat's Elasticsearch module, which polls node and index stats every 10s. Response sizes grow with the number of indices and shards; on a much bigger cluster raise `SLOW_POLL_SECONDS`. If one call fails (for example a missing privilege), only its section degrades, and the failure is listed in the page footer.

### Refresh and caching

ES is polled by the **server**, never by the browser, so the load on ES is the same whether nobody or many people have the page open.

**How fresh each part is:**

| Part of the page | Updated |
|---|---|
| Cluster health, nodes (CPU, heap, disk), indices, index/search rates, charts, ingest rates | every `POLL_SECONDS` (20s) |
| Shards (not started, recovery progress, busiest shards), ILM, data streams, health report, snapshots, license | every `SLOW_POLL_SECONDS` (60s) |
| Pipeline definitions, templates, routing on the Ingest tab | every `META_POLL_SECONDS` (300s) |
| Detail panels | when opened or on ↻ |

The browser fetches `/api/state` and `/api/history` every `POLL_SECONDS`, and only while the tab is visible. A hidden tab stops polling and refreshes as soon as it is shown again. The header shows how old the data is (*updated Ns ago*).

**What the server caches (all in the memory of the one pod):**
- **Background data.** Every loop replaces its ES responses in memory. The model (issues, tabs, forecast) is built once after a loop and served to every request until the next one, so `/api/state` never calls ES. If a call fails, the last good response is kept and the error is listed in the footer.
- **History.** The samples behind charts and rates, for `HISTORY_MINUTES`.
- **Detail panels.** One cache entry per object, shared by all viewers:
  - TTL: node, index, pipeline, data stream 15s; shard and hot threads 10s; ILM 30s;
  - concurrent opens of the same panel share one ES call;
  - if a refresh fails, the last good result is served with the error shown;
  - at most 300 entries; the cache is cleared when it is full.

**Not cached:**
- API responses go out with `Cache-Control: no-store`, so a browser never shows an older state than the server has.
- Static files are read from disk on each request. This does not touch ES.

A restart empties the history and every cache; this is why it runs as a single replica.

## OpenSearch

At startup shardscope reads `version.distribution` from `GET /`. On OpenSearch it calls the OpenSearch APIs and translates their answers into the Elasticsearch shapes, so every tab works the same way. The header says *OpenSearch x.y · elected cluster manager*, and the page says ISM where it would say ILM.

- **Index State Management as a lifecycle.** ISM is a state machine, ILM a fixed list of phases. Each ISM state is mapped to the phase it plays: by name first (`hot`, `warm`, `hot_logs`, …), otherwise by what it does (`rollover` → hot, `delete` → delete, `allocation` to a tier, `read_only` / `force_merge` → warm). The main path from `default_state` along the first transition becomes the policy's phases, and `min_index_age` / `min_rollover_age` become `min_age`. Retention text, the capacity forecast and the policy cards use this.
- **Explain.** `attempt_rollover` waiting on its conditions counts as *waiting for rollover*; a failed action is an `ERROR` with ISM's cause and retry count. Index ages count from creation.
- **Snapshot Management** policies are shown like SLM policies, with their last success or failure and next run.
- **Roles and tiers.** `cluster_manager` counts as master. Tiers come from node roles when nodes have them; otherwise from a node attribute (`data`, `temp`, `box_type`, `tier`, `node_type` or `type`), the usual hot/warm setup on OpenSearch.
- **Not on OpenSearch:** `_health_report` (the Health report block is left out), license, the data stream lifecycle (DSL), GeoIP database stats, and frozen tiers / searchable snapshot sizes. Allocation explain, ingest, data streams and everything else work as on Elasticsearch.

Tested on OpenSearch 3.3 without the security plugin.

### Read-only access on OpenSearch

With the security plugin, create a role that can read stats and metadata but not documents, and map a user (or, on 3.7+, an API token) to it:

```
PUT _plugins/_security/api/roles/shardscope_monitor
{
  "cluster_permissions": [
    "cluster_monitor",
    "cluster:admin/ingest/pipeline/get",
    "cluster:admin/opendistro/ism/policy/get",
    "cluster:admin/opendistro/ism/policy/search",
    "cluster:admin/opendistro/ism/managedindex/explain",
    "cluster:admin/opensearch/snapshot_management/policy/get",
    "cluster:admin/opensearch/snapshot_management/policy/search",
    "cluster:admin/opensearch/snapshot_management/policy/explain"
  ],
  "index_permissions": [{
    "index_patterns": ["*"],
    "allowed_actions": ["indices_monitor", "indices:admin/get", "indices:admin/mappings/get", "indices:monitor/settings/get", "indices:admin/data_stream/get"]
  }]
}
```

Use it with `ES_USERNAME` / `ES_PASSWORD`, or set `ES_API_KEY` to an OpenSearch API token (sent as `Authorization: ApiKey …`). This role has **not yet been tested on a cluster with the security plugin**. If a call is denied, the footer names it and only that section degrades; please open an issue with the missing permission.

## Read-only API key

On Elasticsearch:

```
POST /_security/api_key
{
  "name": "shardscope",
  "role_descriptors": {
    "shardscope_monitor": {
      "cluster": ["monitor", "read_ilm", "read_slm", "read_pipeline"],
      "indices": [{ "names": ["*"], "privileges": ["monitor", "view_index_metadata"], "allow_restricted_indices": true }]
    }
  }
}
```

Use the response's `encoded` value as `ES_API_KEY`. The key can read stats and metadata but cannot read documents: `_search` returns 403. `read_pipeline` is only for the pipeline definition in the detail panel; without it the panel still shows the per-processor stats. To change an existing key's privileges, its owner runs `PUT /_security/api_key/<id>` with the new `role_descriptors`. `allow_restricted_indices` only affects metadata and stats, so system indices show up in the tables.

## Development

```sh
npm run mock      # demo data, http://localhost:8081
npm run dev       # against ES_URL, restarts on change
npm test
```

In mock mode the fixtures in `mock/` are served instead of calling ES. Counters are moved forward as a function of time, so rates and charts look live, and the last 90 minutes of history are backfilled at startup. `ES_MOCK_SHARD_TROUBLE=1` turns the cluster yellow with two unassigned, one initializing and one relocating shard.

To capture fixtures from your own cluster:

```sh
ES_API_KEY=... npm run capture -- mock-real --details --scrub
ES_MOCK_DIR=mock-real npm start
```

- `--details` adds one sample per detail panel.
- `--scrub` replaces private IPs. Index and node names stay as they are, so `mock-real/` is gitignored.
- In `mock/_meta.json`, `mockGrowth` makes chosen indices grow at a fixed docs/s, so the forecast has something to show.

### Local test clusters

`dev/` has small Docker Compose clusters (security off, port bound to localhost) and a seed script for each. It sets up a lifecycle policy, data streams, ingest pipelines (one with a failing `ignore_failure` processor) and plain indices, then keeps writing, so rates, rollovers and the forecast move:

| | cluster | URL |
|---|---|---|
| [`dev/elasticsearch`](dev/elasticsearch) | Elasticsearch 9.5 (`ES_VERSION`): hot + master, hot, warm; ILM policy `shop-logs` | http://localhost:9202 |
| [`dev/opensearch`](dev/opensearch) | OpenSearch 3.3 (`OPENSEARCH_VERSION`): hot + cluster manager, hot, warm by node attribute; ISM policy `shop-logs` | http://localhost:9201 |

```sh
docker compose -f dev/elasticsearch/docker-compose.yml up -d
node dev/elasticsearch/seed.js          # keeps writing; --once only sets up
ES_URL=http://localhost:9202 npm run dev
```

The same for `dev/opensearch` with `ES_URL=http://localhost:9201`. Indices roll over after 10 minutes and are deleted after 2 hours, so a whole lifecycle plays out in an afternoon. `docker compose -f … down -v` removes the data.

Through a `kubectl port-forward`, set `ES_TLS_INSECURE=1`: the certificate is issued for the service name, not `localhost`.

## Configuration (env vars)

| var | default | |
|---|---|---|
| `ES_URL` | `https://localhost:19200` | Elasticsearch or OpenSearch HTTP endpoint |
| `ES_API_KEY` | — | preferred (Elasticsearch API key, or OpenSearch 3.7+ API token); or `ES_USERNAME` / `ES_PASSWORD` |
| `ES_CA_FILE` | — | PEM CA for the http certificate |
| `ES_TLS_INSECURE` | `false` | skip certificate verification (port-forward only) |
| `ES_TIMEOUT_MS` | `10000` | |
| `PORT` | `8080` | |
| `POLL_SECONDS` / `SLOW_POLL_SECONDS` / `META_POLL_SECONDS` | `20` / `60` / `300` | fast, slow and meta loops, see above. Allowed: 5–600 / 10–3600 / 30–86400 s, and each loop no faster than the one before it. The browser re-polls the server every `POLL_SECONDS` |
| `HISTORY_MINUTES` | `180` | in-memory chart history (1–1440) |
| `INDEX_RATE_WINDOW_SECONDS` | `300` | averaging window for per-index ingest; at least 2 × `POLL_SECONDS` |
| `HEAP_WARN_PERCENT` / `CPU_WARN_PERCENT` | `85` / `90` | 5-minute averages |
| `MEMORY_PRESSURE_WARN_PERCENT` | `75` | old gen / heap, 5-minute average |
| `ILM_STUCK_HOURS` | `24` | time in one ILM step (other than waiting for rollover) that counts as stuck |
| `FORECAST_WINDOW_MINUTES` | `60` | ingest averaging window for the capacity forecast |
| `INGEST_SILENT_FAIL_PERCENT` | `1` | an `ignore_failure` processor failing on more than this % of docs is listed as an issue |
| `DATA_STREAM_QUIET_MINUTES` | `60` | "went quiet" threshold |
| `SHARD_LARGE_GB` / `SHARD_SMALL_MB` | `50` / `1024` | shard sizing issues |
| `LICENSE_WARN_DAYS` | `30` | |
| `ES_MOCK_DIR` | — | read fixtures instead of calling ES |
| `ES_MOCK_SHARD_TROUBLE` | — | mock only: make the cluster yellow with two unassigned, one initializing and one relocating shard |
| `KIBANA_URL` | — | reserved for deep links |

## License

[Apache-2.0](LICENSE). Elasticsearch is a trademark of Elasticsearch B.V. OpenSearch is a trademark of LF Projects, LLC. This project is not affiliated with either.
