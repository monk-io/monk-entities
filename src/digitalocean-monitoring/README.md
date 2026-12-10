# DigitalOcean Monitoring

An alert policy in DigitalOcean Monitoring (`/v2/monitoring/alerts`), and an
action that reads metrics.

| Entity | What it manages |
|---|---|
| `digitalocean-monitoring/digital-ocean-monitoring` | One alert policy |

Requests are authenticated with the DigitalOcean provider's token.

```yaml
cpu-alert:
  defines: digitalocean-monitoring/digital-ocean-monitoring
  name: web-cpu-high
  metric_type: v1/insights/droplet/cpu
  compare: GreaterThan
  value: 80
  window: 10m
  tags: [web]
  emails: [ops@example.com]
  slack_channels:
    - channel: "#alerts"
      url_secret_ref: ops-slack-hook
  permitted-secrets:
    ops-slack-hook: true
```

| Property | Required | Description |
|---|---|---|
| `name` | yes | Name; the policy's description is `Alert policy for <name>` unless `alert_description` is given |
| `alert_description` | no | Description shown in alerts |
| `metric_type` | yes | What to watch, e.g. `v1/insights/droplet/cpu`, `.../memory_utilization_percent`, `.../disk_utilization_percent`, `.../load_5`, `v1/insights/lbaas/avg_cpu_utilization_percent`, `v1/dbaas/alerts/cpu_alerts` (DigitalOcean's full list is in its API reference) |
| `compare` | yes | `GreaterThan` or `LessThan` |
| `value` | yes | Threshold |
| `window` | yes | `5m`, `10m`, `30m` or `1h` |
| `entities`, `tags` | no | Resource IDs to watch, or droplet tags whose droplets to watch. A policy with neither is made as DigitalOcean takes it, with a note |
| `emails` | no | Who to email (default: the account's email, if verified) |
| `slack_channels` | no | `channel` and `url_secret_ref`, a secret holding the webhook URL |
| `enabled` | no | Whether it alerts (default `true`) |

State: `uuid`, `name`, `alert_description`, `metric_type`, `enabled`, `existing`.
`slack_channels` in state is no longer used: older versions kept the webhook
URLs there; it is cleared whenever the policy is read, and kept so their state
still loads.

An update sends the whole policy. A policy with the same description and
metric that existed before is used as it is: it is never changed (who it
notifies is its owner's business) and is left in place on delete. Give
`alert_description` to make a policy of the entity's own. A create whose response is lost finds the policy it made;
when the lookups can't answer, create doesn't fail, and the readiness check
looks for it (a policy has no creation time, so one found then is taken as the
create's: none was there before it was sent). A `url_secret_ref` that is
missing or empty fails with the secret's name.
A policy deleted outside is made again on the next update.

## Metrics

```bash
monk do my-app/cpu-alert/list-metrics
monk do my-app/cpu-alert/metrics --metric=droplet/cpu --droplet_id=<id> [--minutes=60]
monk do my-app/cpu-alert/metrics --metric=droplet/bandwidth --droplet_id=<id> --interface=public --direction=inbound
monk do my-app/cpu-alert/metrics --metric=load_balancer/frontend_cpu_utilization --lb_id=<id>
monk do my-app/cpu-alert/metrics --metric=database/mysql/cpu_usage --db_id=<id> --aggregate=avg
monk do my-app/cpu-alert/metrics --metric=database/mysql/load --db_id=<id> --query_metric=load1 --aggregate=avg
```

`--start` and `--end` take UNIX seconds or ISO dates; by default the last
`--minutes` (60). Each series prints its latest value, average, minimum and
maximum. `list-metrics` lists the metrics this entity can read, with the
parameters each needs: droplets, apps, load balancers, droplet autoscale
pools and MySQL databases (all of DigitalOcean's metrics API as of 2026-11).

## Changes from the earlier version

- `create_when_missing: false` is gone: it made a fake policy and nothing in
  DigitalOcean. A definition that still sets it fails and says so.
- Slack webhook URLs come from secrets (`url_secret_ref`). A plain `url` still
  works, but is never kept in state or printed any more.
- The account's details are no longer printed.
- A policy that existed before is left in place on delete.
- The metric actions read DigitalOcean's metrics API as it is. Most earlier
  load balancer, database and volume metric actions called paths the API
  doesn't have, and every metric action sent ISO times where the API wants
  UNIX seconds. These droplet and app actions keep their names:
  `get-droplet-cpu-metrics`, `get-droplet-memory-{available,cached,free,total}`,
  `get-droplet-filesystem-{free,size}`, `get-droplet-bandwidth-{inbound,outbound}`,
  `get-droplet-private-bandwidth-{inbound,outbound}`, `get-app-cpu-percentage`,
  `get-app-memory-percentage`; each is `metrics` with its metric given (and,
  for bandwidth, the interface and direction). The others are gone; use `metrics`.
- `create-alert-policy`, `update-alert-policy`, `delete-alert-policy`,
  `enable-alert-policy` and `disable-alert-policy` are gone: they changed
  policies around the lifecycle. Set `enabled` instead.

Other actions: `get-alert-policy` (Slack URLs hidden), `list-alert-policies`.

## Tests

```bash
monk entity check src/digitalocean-monitoring
monk entity test src/digitalocean-monitoring
monk entity test --explore src/digitalocean-monitoring
```

`test/monitoring.test.ts` runs against a fake of the Monitoring API
(`test/fake-do-monitoring.ts`).
