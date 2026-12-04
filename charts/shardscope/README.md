# shardscope Helm chart

[shardscope](https://github.com/dimuskin/shardscope) is a read-only Elasticsearch and OpenSearch cluster dashboard that goes down to the shard.

```sh
helm install shardscope oci://ghcr.io/dimuskin/charts/shardscope --set cluster.mock=true   # demo data
```

Set exactly one of:

| value | |
|---|---|
| `cluster.eck.name` | an ECK `Elasticsearch` in the release namespace; URL and CA secret are derived from it |
| `cluster.url` | any Elasticsearch or OpenSearch endpoint |
| `cluster.mock` | the bundled demo data (runs the `-demo` image) |

Credentials (a read-only key, see the main README): `auth.existingSecret` naming a secret with `ES_API_KEY`, or `ES_USERNAME` + `ES_PASSWORD`; or `auth.apiKey` / `auth.username` + `auth.password` and the chart creates the secret. A private CA: `tls.caSecret.name` (key `ca.crt`).

Everything else (ingress, resources, `env` for thresholds and poll intervals, scheduling) is in [`values.yaml`](values.yaml). The chart's version is the app's version.
