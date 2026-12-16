# Cloudflare

Monk entities for Cloudflare: DNS zones and records, Cloudflare for SaaS
custom hostnames, Workers (scripts, deployments with wrangler, routes, cron
triggers, custom domains, secrets), Workers KV, D1, Hyperdrive, R2, Queues,
Pages, Tunnels, and a watcher for Cloudflare Containers.

The package is a Monk 4 package: it is built with `monk entity build` (it is in
`monk4_modules` in `build.sh`), and all entities share one layer,
`cloudflare-base.ts`. Every entity type is named `cloudflare/cloudflare-<file>`,
after its source file in this directory.

The deploy runnables (`cloudflare/wrangler-deploy`,
`cloudflare/wrangler-pages-deploy`, `cloudflare/cloudflared`) live in the
top-level `cloudflare/` directory of this repository (repo `monk-cloudflare`).
A Worker can also be deployed by an entity,
[`cloudflare-workers-deployment`](#cloudflarecloudflare-workers-deployment),
which runs `wrangler deploy` in a Monk task.

```bash
monk entity check src/cloudflare                    # type-check
monk entity test src/cloudflare                     # offline tests
monk entity build --out ./dist ./src/cloudflare     # writes dist/cloudflare/MANIFEST
monk load dist/cloudflare/MANIFEST
```

## Contents

- [Rules every entity follows](#rules-every-entity-follows)
- [API token scopes](#api-token-scopes)
- [Entities](#entities)
  - DNS: [dns-zone](#cloudflarecloudflare-dns-zone), [dns-record](#cloudflarecloudflare-dns-record)
  - Cloudflare for SaaS: [custom-hostname](#cloudflarecloudflare-custom-hostname), [custom-hostname-fallback-origin](#cloudflarecloudflare-custom-hostname-fallback-origin)
  - Workers: [workers-script](#cloudflarecloudflare-workers-script), [workers-deployment](#cloudflarecloudflare-workers-deployment), [workers-route](#cloudflarecloudflare-workers-route), [workers-cron-trigger](#cloudflarecloudflare-workers-cron-trigger), [workers-custom-domain](#cloudflarecloudflare-workers-custom-domain), [workers-secret](#cloudflarecloudflare-workers-secret)
  - Storage: [kv-namespace](#cloudflarecloudflare-kv-namespace), [d1-database](#cloudflarecloudflare-d1-database), [hyperdrive-config](#cloudflarecloudflare-hyperdrive-config), [r2-bucket](#cloudflarecloudflare-r2-bucket), [r2-custom-domain](#cloudflarecloudflare-r2-custom-domain)
  - Queues: [queue](#cloudflarecloudflare-queue), [queue-consumer](#cloudflarecloudflare-queue-consumer)
  - Pages: [pages-project](#cloudflarecloudflare-pages-project), [pages-domain](#cloudflarecloudflare-pages-domain)
  - Tunnels: [tunnel](#cloudflarecloudflare-tunnel), [tunnel-application](#cloudflarecloudflare-tunnel-application)
  - Containers: [container-application](#cloudflarecloudflare-container-application)
- [Runnables](#runnables)
- [Worker bindings](#worker-bindings)
- [Containers](#containers)
- [Examples](#examples)
- [Testing](#testing)
- [Upgrading from the previous version](#upgrading-from-the-previous-version)

## Rules every entity follows

### Fields every entity has

| Field | Meaning |
|---|---|
| `secret_ref` | Monk secret holding the Cloudflare API token. Default `cloudflare-api-token`. |
| `account_id` | Cloudflare account ID. Optional; see [account resolution](#account_id-resolution). |
| `adopt` | Use a resource someone else made, as it is. See [adoption](#adoption). |

State always has `existing` (true when the resource was adopted) and
`account_id` (the account the entity worked in, where it needed one).

### Secrets and permitted-secrets

Every instance must be allowed to read the token secret:

```yaml
permitted-secrets:
  cloudflare-api-token: true
  cloudflare-account-id: true   # only if the account ID comes from this secret
```

Some entities read or write further secrets, which the instance must also
permit:

| Entity | Secret | Use |
|---|---|---|
| `cloudflare-tunnel` | `token_secret_ref` (default `cloudflare-tunnel-token`) | writes the tunnel's connector token |
| `cloudflare-workers-secret` | `value_secret` | reads the value to send to the Worker |
| `cloudflare-workers-deployment` | each secret named in `secrets` | reads the values to set on the Worker |
| `cloudflare-hyperdrive-config` | `password_secret` | reads the database password |

Secret values are never written to state or printed.

### account_id resolution

`account_id` is optional on every entity. An account-scoped entity uses, in
this order:

1. `account_id` from the definition;
2. the account recorded in state by an earlier run;
3. the `cloudflare-account-id` secret, if it is set and the instance permits it;
4. the token's only account, if the token sees exactly one.

If the token sees several accounts and none of the above applies, the entity
fails with an error listing the accounts (ID and name) to choose from.
Listing accounts needs the token's Account Settings: Read scope.

Zone-scoped entities take `zone_id`, or `zone_name` to look the zone up.

### Adoption

A resource that Monk did not create is refused unless the definition sets
`adopt: true` (see `doc/resilience.md`). With `adopt: true` the entity reads
the resource and exposes it in state, but never changes or deletes it, and
its cost actions count it as 0. Deleting an adopted entity leaves the
resource as it is.

How an entity knows a resource is its own:

| Entity | Owner marker |
|---|---|
| `cloudflare-dns-record`, CNAME of `cloudflare-tunnel-application` | `monk.io/owner=<entity path>` in the record's comment |
| `cloudflare-workers-script`, `cloudflare-workers-deployment` | script tag `monk.io/owner=<entity path>` (kept by later `wrangler deploy`s) |
| `cloudflare-tunnel` | `{"monk.io/owner": "<entity path>"}` in the tunnel's metadata |
| all others | the ID recorded in the entity's state (the resource type has no place for a marker) |

Instances created by the previous version of the package stay Monk's after an
upgrade; instances that the previous version recorded as pre-existing stay
adopted.

### Drift reconciliation

`update()` runs on every reconcile, not only when the definition changes:

- settings changed outside Monk are put back to what the definition says;
- a resource deleted outside Monk is created again.

Settings a definition leaves out are, in general, left as Cloudflare has them.

### Costs

Billable entities have two actions:

- `get-cost-estimate`: a human-readable monthly estimate with the rates used;
- `costs`: JSON for billing, `{"type": "...", "costs": {"month": {"amount", "currency"}}}`.

Estimates use Cloudflare's published rates and, where usage matters, the last
30 days of usage from Cloudflare's analytics (Account Analytics: Read). They
are gross: the account's included allowance (shared by every resource of the
kind) is not subtracted, unless an entity says otherwise. Adopted resources
count as 0.

Entities with cost actions: `dns-zone`, `custom-hostname`, `workers-script`,
`workers-deployment`, `queue`, `r2-bucket`, `kv-namespace`, `d1-database`, `hyperdrive-config`
(always 0), `container-application`.

## API token scopes

Create one API token (My Profile, API Tokens) with the scopes for the
entities you use:

| Scope | Level | Needed by |
|---|---|---|
| Zone: Read | zone | every zone-scoped entity, zone lookups by name |
| Zone: Edit | zone | `dns-zone` with `create: true` |
| DNS: Edit | zone | `dns-record`, `tunnel-application`, `workers-custom-domain` |
| Workers Routes: Edit | zone | `workers-route`, `workers-custom-domain`, `workers-deployment` with `routes` |
| SSL and Certificates: Edit | zone | `custom-hostname`, `custom-hostname-fallback-origin` |
| Workers Scripts: Edit | account | `workers-script`, `workers-deployment`, `workers-cron-trigger`, `workers-custom-domain`, `workers-secret`, `wrangler-deploy` |
| Workers KV Storage: Edit | account | `kv-namespace` |
| Workers R2 Storage: Edit | account | `r2-bucket`, `r2-custom-domain` |
| D1: Edit | account | `d1-database` |
| Hyperdrive: Edit | account | `hyperdrive-config` |
| Queues: Edit | account | `queue`, `queue-consumer` |
| Cloudflare Pages: Edit | account | `pages-project`, `pages-domain`, `wrangler-pages-deploy` |
| Cloudflare Tunnel: Edit | account | `tunnel`, `tunnel-application` |
| Containers: Edit | account | `wrangler-deploy` with `containers-json`, `workers-deployment` with `containers`, and deleting a `workers-script` or `workers-deployment` whose Worker has containers (Read is enough for `container-application`) |
| Account Settings: Read | account | resolving the account when `account_id` is left out |
| Account Analytics: Read | account | usage in cost estimates |

## Entities

Each section lists the definition fields (beyond the common `secret_ref`,
`account_id` and `adopt`), the state fields meant for composition, the
actions, and what happens to resources that already exist and on delete.

### `cloudflare/cloudflare-dns-zone`

A Cloudflare zone that records and other zone-scoped entities connect to.

| Field | Required | Meaning |
|---|---|---|
| `name` | yes | Zone name, e.g. `example.com` |
| `create` | | Create the zone if the account has none by this name |
| `zone_type` | | `full` (default) or `partial`; used when Monk creates the zone |

State: `id`, `name`, `status` (`pending` until the domain's name servers
point at Cloudflare, then `active`), `name_servers`.

Actions: `get-info`, `list-zones`, `get-cost-estimate`, `costs` (the zone
plan's price as Cloudflare reports it; annual plans spread over 12 months;
add-ons not included).

Ownership:

- A zone you already have: set `adopt: true`. Monk reads it but never changes
  or deletes it. Without `adopt: true` an existing zone is refused.
- A zone Monk should make: set `create: true` (needs Zone: Edit). Monk creates
  it when the account has none by this name and deletes it when the entity
  is deleted. Without `create: true` a missing zone is an error.

A zone can't be renamed; changing `name` on a created zone is an error.
Ready when the zone is `active` or `pending`.

```yaml
zone:
  defines: cloudflare/cloudflare-dns-zone
  name: example.com
  adopt: true
  permitted-secrets:
    cloudflare-api-token: true
  services:
    data:
      protocol: custom
```

### `cloudflare/cloudflare-dns-record`

A DNS record in a zone.

| Field | Required | Meaning |
|---|---|---|
| `zone_id` / `zone_name` | one of | Zone of the record |
| `record_type` | yes | `A`, `AAAA`, `CNAME`, `TXT`, `MX`, `NS`, `SRV`, `CAA`, ... |
| `name` | yes | `@`, a label like `www`, or a full name |
| `content` | | IP address, target, text, ... |
| `ttl` | | Seconds; `1` (default) is automatic |
| `proxied` | | Proxy through Cloudflare (A, AAAA, CNAME only) |
| `priority` | | MX, SRV, URI priority |
| `data` | | Structured data for SRV, CAA, CERT, ... |
| `comment` | | Note kept on the record next to Monk's owner marker |

State: `id`, `name` (full name), `zone_id`, `record_type`, `content`, `proxied`.

Actions: `get-info`.

Ownership: records Monk makes carry `monk.io/owner=<entity path>` in their
comment. A record without that marker with the same type and name, and the
same content (or, for CNAME, any CNAME of that name) is refused unless
`adopt: true`. Changing the zone moves the record: it is made in the new zone
and removed from the old one. Delete removes the record.

```yaml
www:
  defines: cloudflare/cloudflare-dns-record
  zone_id: <- connection-target("zone") entity-state get-member("id")
  record_type: A
  name: www
  content: 203.0.113.10
  proxied: true
  permitted-secrets:
    cloudflare-api-token: true
  connections:
    zone:
      runnable: my-ns/zone
      service: data
```

### `cloudflare/cloudflare-custom-hostname`

A Cloudflare for SaaS custom hostname: a tenant's vanity hostname on your SaaS
zone, with a certificate Cloudflare issues once the tenant's DNS points at the
zone. Cloudflare for SaaS works on Free zones.

| Field | Required | Meaning |
|---|---|---|
| `zone_id` / `zone_name` | one of | SaaS zone |
| `hostname` | yes | Tenant hostname, e.g. `shop.customer.com` |
| `ssl_method` | | `http` (default), `txt` or `email` |
| `ssl_type` | | `dv` (only DV) |
| `ssl_settings` | | `min_tls_version`, `http2`, `early_hints` |
| `custom_origin_server` | | Origin for this hostname instead of the fallback origin |
| `custom_origin_sni` | | SNI sent to the custom origin |

State: `id`, `hostname`, `zone_id`, `status`, `ssl_status`, `ssl_id`,
`verification_errors`, `applied_custom_origin`.

Actions: `get-info`, `trigger-revalidation` (asks Cloudflare to check DNS and
validation again; not on adopted hostnames), `get-cost-estimate`, `costs`
(the first 100 hostnames per zone are free, then $0.10 a month each).

Ownership: state only. An existing hostname is refused unless `adopt: true`.
Ready once the hostname exists; certificate issuance waits on the tenant's
DNS, which Monk does not control. Delete removes the hostname.

```yaml
tenant:
  defines: cloudflare/cloudflare-custom-hostname
  zone_name: saas.example.com
  hostname: shop.customer.com
  ssl_settings:
    min_tls_version: "1.2"
  permitted-secrets:
    cloudflare-api-token: true
```

### `cloudflare/cloudflare-custom-hostname-fallback-origin`

The one origin per zone that custom hostnames without a custom origin send
their traffic to.

| Field | Required | Meaning |
|---|---|---|
| `zone_id` / `zone_name` | one of | SaaS zone |
| `origin` | yes | A proxied A, AAAA or CNAME record in the zone, e.g. `proxy.example.com` |

State: `zone_id`, `origin`, `status`, `errors`.

Actions: `get-info`.

Ownership: state only. A zone has one fallback origin, so one that is already
set, by anyone, whatever its value, is refused unless `adopt: true`. Delete
clears the fallback origin this entity set.

```yaml
fallback-origin:
  defines: cloudflare/cloudflare-custom-hostname-fallback-origin
  zone_name: saas.example.com
  origin: proxy.saas.example.com
  permitted-secrets:
    cloudflare-api-token: true
```

### `cloudflare/cloudflare-workers-script`

Reserves a Worker name: uploads a small stub (it answers 503 `monk: pending
wrangler-deploy`) so the Worker exists and other entities and runnables can
depend on it. Code is deployed by `cloudflare/wrangler-deploy`, which replaces
the stub; the entity never uploads over a script that exists.

| Field | Required | Meaning |
|---|---|---|
| `name` | yes | Worker name |
| `compatibility_date` | | Compatibility date of the stub |
| `allow_destructive_delete` | | Default `true`. `false` makes delete fail; `force-delete` still deletes |

State: `id` (the script name; pass it as wrangler-deploy's `script-name` and
as `script_name`/`service` to the other Workers entities), `url` (the
workers.dev URL, empty when the account has no workers.dev subdomain),
`created_on`, `modified_on`, `etag`.

Actions: `get-info`, `force-delete` (not on adopted scripts),
`get-cost-estimate`, `costs` (requests and CPU time over the last 30 days at
Workers Paid rates, $0.30 per million requests and $0.02 per million CPU ms;
the plan's allowance is not subtracted).

Ownership: scripts Monk makes carry the tag `monk.io/owner=<entity path>`. A
script of that name without it is refused unless `adopt: true`. Renaming
makes a stub under the new name and removes the old script. Deleting a script
that is still a queue consumer fails, and is retried, until the consumer is
gone.

Delete also removes the Worker's container applications, before the script:
Cloudflare keeps them, running and billing, when only the Worker is deleted.
An application is the Worker's when its Durable Object namespace is one of
the script's. This needs Containers: Edit when the Worker has containers.
Adopted scripts are left as they are, containers included.

If the script was deleted outside Monk after a deploy gave it Durable Object
classes (the entity notes that in `state.has_durable_objects` on each update),
the container applications it left are removed too: on delete, or on the
update that reserves the name again. They are found by name
(`<script>-<class>`) among applications whose namespace no longer exists.

```yaml
worker:
  defines: cloudflare/cloudflare-workers-script
  name: my-app-worker
  compatibility_date: "2025-04-01"
  permitted-secrets:
    cloudflare-api-token: true
  services:
    data:
      protocol: custom
```

### `cloudflare/cloudflare-workers-deployment`

Deploys a Worker by running `wrangler deploy` in a Monk 4 task (a container
Monk runs to completion). The source comes from a Monk blob; `wrangler.toml`
is generated from the definition and replaces any wrangler.toml,
wrangler.json or wrangler.jsonc in the deploy directory. It does what
`cloudflare/wrangler-deploy` does, as one entity: bindings are typed fields
instead of a JSON string, it deploys only when its inputs change, and Worker
secrets are set through the API.

Not yet verified on a real cluster: the offline test harness has no task
runner, so the deploy task itself is tested only through the plain functions
in `workers-deploy.ts` (the wrangler.toml, the task spec and reading
wrangler's output); the entity is tested against the fake API for everything
around the deploy.

| Field | Required | Meaning |
|---|---|---|
| `script_name` | yes | Worker name |
| `source_blob` | yes | Blob with the source or built bundle, e.g. `blobs://worker` (as a MANIFEST `BLOBS` line loads it) |
| `deploy_dir` | | Directory inside the blob to deploy from, default `.` |
| `main` | yes | Entry module, relative to `deploy_dir` |
| `compatibility_date` | yes | e.g. `2025-04-01` |
| `compatibility_flags` | | e.g. `[nodejs_compat]` |
| `workers_dev` | | Serve on workers.dev; default `true` without routes, `false` with them |
| `vars` | | Plain-text variables, `{NAME: value}` |
| `r2` | | `[{name, bucket_name}]` |
| `kv` | | `[{name, namespace_id}]` |
| `d1` | | `[{name, database_name, database_id}]` |
| `hyperdrive` | | `[{name, id}]` |
| `queues` | | `[{name, queue_name}]` (producer bindings) |
| `durable_objects` | | `[{name, class_name, script_name?}]` |
| `routes` | | `[{pattern, zone_name? or zone_id?, custom_domain?}]`; a route needs a zone unless `custom_domain: true` |
| `containers` | | Containers, see [Containers](#containers) |
| `durable_object_classes` | | Durable Object classes (SQLite) to declare; default every container's class |
| `durable_object_declaration` | | `exports` (default), `migrations` or `none` |
| `durable_object_migration_tag` | | Tag for `migrations`, default `v1` |
| `secrets` | | `{BINDING: <Monk secret>}`; each Monk secret must be in `permitted-secrets` |
| `build_command` | | Shell run in `deploy_dir` before the deploy, e.g. `npm ci && npm run build` |
| `wrangler_version` | | Default `4.173.1` |
| `image` | | Image the task runs in (needs node and npx), default `node:22-slim` |

The instance needs a tasks grant and read access to the source blob:

```yaml
permissions:
  tasks: {max: 1}
  blobs: [worker]
```

State: `id` (the script name, for `workers-route`, `workers-cron-trigger`,
`workers-custom-domain`, `queue-consumer` and `container-application`), `url`
(the first route or the workers.dev address), `targets` (where wrangler
deployed it), `version_id`, `deployed_at`, `inputs` (hash of the last
deploy's inputs), `secret_hashes` (a keyed hash of each secret value last
sent, never the value).

Actions: `get-info` (the script, its latest deployments and the deploy
tasks), `get-cost-estimate`, `costs` (requests and CPU time over the last 30
days at Workers Paid rates, as for `workers-script`; containers are billed
separately, see `container-application`).

How it deploys:

- The definition is checked before anything is deployed; every mistake is
  reported in one error.
- A deploy starts on create, or on an update that changes the inputs: the
  generated config, the blob (by content hash when the cluster reports one),
  `deploy_dir`, `build_command`, `image`, `wrangler_version` and the account.
  Secrets are not inputs. The readiness check (up to 20 minutes) waits for the
  task; a failed deploy fails readiness with the end of wrangler's output, and
  the next update tries again. A deploy of older inputs still running is
  stopped first.
- On every update it puts back a script deleted outside Monk, deploys again
  when a version other than its own went live (a deploy or rollback outside
  Monk; deployments made by changing a secret don't count), and keeps the
  secrets in step: a changed or missing secret is set again, and a secret the
  definition no longer names is removed.

Ownership: before the first deploy the script is reserved with a stub
carrying the tag `monk.io/owner=<entity path>`, which wrangler deploys keep.
A script of that name without it is refused unless `adopt: true`; an adopted
script is only watched (ready while it exists) and never deployed to, changed
or deleted. Renaming deploys under the new name, then deletes the old script.
Don't manage the same secret name with `cloudflare-workers-secret` as well.

Delete removes the deploy tasks, the Worker's container applications and then
the script. If the script is already gone, container applications named
`<script>-...` whose Durable Object namespace no longer exists are deleted as
its leftovers. A script that now carries another owner's marker is left as it
is. Deleting a script that is still a queue consumer fails until the consumer
is gone.

```yaml
app:
  defines: cloudflare/cloudflare-workers-deployment
  script_name: my-app
  source_blob: blobs://worker
  main: index.js
  compatibility_date: "2026-12-01"
  build_command: npm ci
  vars:
    APP_ENV: production
  r2:
    - name: ASSETS
      bucket_name: <- connection-target("bucket") entity-state get-member("id")
  secrets:
    DATABASE_URL: my-app-database-url
  permissions:
    tasks: {max: 1}
    blobs: [worker]
  permitted-secrets:
    cloudflare-api-token: true
    my-app-database-url: true
  services:
    data:
      protocol: custom
  connections:
    bucket:
      runnable: my-ns/assets
      service: data
```

### `cloudflare/cloudflare-workers-route`

Binds a URL pattern on a zone to a Worker.

| Field | Required | Meaning |
|---|---|---|
| `zone_id` / `zone_name` | one of | Zone of the route |
| `route_pattern` | yes | e.g. `example.com/api/*` (quote it in YAML) |
| `script_name` | yes | Worker the route sends requests to |

State: `id`, `zone_id`, `pattern`, `script`.

Actions: `get-info`.

Ownership: state only. A zone holds one route per pattern; a route with the
same pattern that this entity didn't make is refused unless `adopt: true`.
Delete removes the route.

```yaml
route:
  defines: cloudflare/cloudflare-workers-route
  zone_name: example.com
  route_pattern: "example.com/api/*"
  script_name: <- connection-target("worker") entity-state get-member("id")
  permitted-secrets:
    cloudflare-api-token: true
  connections:
    worker:
      runnable: my-ns/worker
      service: data
```

### `cloudflare/cloudflare-workers-cron-trigger`

The whole cron schedule list of a Worker (Cloudflare's `PUT /schedules`
replaces the list, so this entity owns all of it).

| Field | Required | Meaning |
|---|---|---|
| `script_name` | yes | Worker whose schedules this entity sets |
| `crons` | yes | 5-field UTC cron expressions; an empty list clears them |

State: `id` (`<account_id>/<script_name>`), `script_name`, `applied_crons`.

Actions: `get-schedules`, `apply` (sends the configured list again, e.g. after
the script was replaced).

Ownership: state only. A script whose schedule list is not empty when the
entity first applies it (set by wrangler.toml `[triggers]`, the dashboard or
another tool) is refused unless `adopt: true`, even if it holds the same
crons. A script with no crons is free to take. Delete clears the list.

```yaml
crons:
  defines: cloudflare/cloudflare-workers-cron-trigger
  script_name: <- connection-target("worker") entity-state get-member("id")
  crons:
    - "0 3 * * *"
  permitted-secrets:
    cloudflare-api-token: true
  connections:
    worker:
      runnable: my-ns/worker
      service: data
```

### `cloudflare/cloudflare-workers-custom-domain`

Attaches a Worker to a whole hostname. Cloudflare makes the hostname's DNS
record and certificate, and removes them when the domain is detached.

| Field | Required | Meaning |
|---|---|---|
| `hostname` | yes | e.g. `api.example.com`; must be in a zone of the account |
| `service` | yes | Worker that serves the hostname |
| `zone_id` / `zone_name` | | Zone of the hostname; left out, Cloudflare picks it from the hostname |
| `environment` | | Worker environment, default `production` |

State: `id`, `hostname`, `zone_id`, `service`.

Actions: `get-info`.

Ownership: state only. A hostname already attached to a Worker by someone else
is refused unless `adopt: true`. Delete detaches the domain.

```yaml
api-domain:
  defines: cloudflare/cloudflare-workers-custom-domain
  hostname: api.example.com
  zone_name: example.com
  service: <- connection-target("worker") entity-state get-member("id")
  permitted-secrets:
    cloudflare-api-token: true
  connections:
    worker:
      runnable: my-ns/worker
      service: data
```

### `cloudflare/cloudflare-workers-secret`

One secret binding on a Worker, its value read from a Monk secret.

| Field | Required | Meaning |
|---|---|---|
| `script_name` | yes | Worker the secret is bound to |
| `name` | yes | Binding name the Worker reads, e.g. `DATABASE_URL` |
| `value_secret` | yes | Monk secret holding the value; the instance must permit it |

State: `id` (`<script_name>/<name>`), `script_name`, `name`, `value_hash` (a
keyed HMAC-SHA256 of the value last sent, never the value). When the Monk
secret changes, the next update sends the new value.

Actions: `get-info` (whether the binding exists).

Ownership: state only. A secret of that name on the script that this entity
didn't set is refused unless `adopt: true` (Cloudflare never shows a secret's
value, so it can't be compared). Delete removes the binding. Don't manage the
same name with wrangler-deploy's `secrets-json` as well.

```yaml
stripe-key:
  defines: cloudflare/cloudflare-workers-secret
  script_name: my-app-worker
  name: STRIPE_KEY
  value_secret: my-app-stripe-key
  permitted-secrets:
    cloudflare-api-token: true
    my-app-stripe-key: true
```

### `cloudflare/cloudflare-kv-namespace`

A Workers KV namespace.

| Field | Required | Meaning |
|---|---|---|
| `name` | yes | Namespace title (Cloudflare's `title`), unique in the account; changing it renames the namespace |

State: `id` (what a Worker's KV binding takes), `name`.

Actions:

- `get-info`
- `list-keys` (args `prefix`, `limit`: default 100, at most 1000)
- `get-key` (arg `key`)
- `put-key` (args `key`, `value`, optional `ttl` in seconds, at least 60)
- `delete-key` (arg `key`)
- `get-cost-estimate`, `costs` (reads, writes, deletes and lists over the last
  30 days, and storage, at Workers Paid rates)

The key actions also run on adopted namespaces; they do only what the person
running them asked.

Ownership: state only. A namespace with the same title is refused unless
`adopt: true`. Delete removes the namespace and every key in it.

```yaml
cache:
  defines: cloudflare/cloudflare-kv-namespace
  name: my-app-cache
  permitted-secrets:
    cloudflare-api-token: true
  services:
    data:
      protocol: custom
```

### `cloudflare/cloudflare-d1-database`

A D1 (serverless SQLite) database.

| Field | Required | Meaning |
|---|---|---|
| `name` | yes | Database name, unique in the account. D1 can't rename; a change is refused |
| `primary_location_hint` | | `wnam`, `enam`, `weur`, `eeur`, `apac` or `oc` (at creation only) |
| `jurisdiction` | | `eu` or `fedramp` (at creation only) |
| `read_replication` | | `auto` or `disabled`; kept as set |

State: `id` (UUID; a Worker binding's `database_id`), `name`, `version`,
`file_size`, `num_tables`, `running_in_region`.

Actions: `get-info`, `query` (args `sql`, and optionally `params`, a JSON array
bound to `?` placeholders; several statements separated by `;` run in order;
sent once, never retried; also runs on adopted databases),
`get-cost-estimate`, `costs` (rows read and written over the last 30 days and
storage, at Workers Paid rates).

Ownership: state only. A database with the same name is refused unless
`adopt: true`. Delete removes the database and its data.

```yaml
db:
  defines: cloudflare/cloudflare-d1-database
  name: my-app-db
  primary_location_hint: weur
  permitted-secrets:
    cloudflare-api-token: true
  services:
    data:
      protocol: custom
```

```bash
monk do my-ns/db/query sql="SELECT * FROM notes WHERE id = ?" params='[1]'
```

### `cloudflare/cloudflare-hyperdrive-config`

A Hyperdrive config: pooled, cached connections from Workers to a Postgres or
MySQL database. Cloudflare connects to the database when the config is
created or its origin changes, and refuses the change if it can't.

| Field | Required | Meaning |
|---|---|---|
| `name` | yes | Config name, unique in the account; changing it renames the config |
| `origin_host` | yes | Database host, reachable from Cloudflare |
| `origin_port` | | Default 5432 (3306 for mysql) |
| `origin_database` | yes | Database name |
| `origin_user` | yes | Database user |
| `origin_scheme` | | `postgres` (default), `postgresql` or `mysql` |
| `password_secret` | yes | Monk secret holding the password; the instance must permit it |
| `origin_connection_limit` | | Most connections to the database |
| `caching_disabled` | | Turn query caching off |
| `caching_max_age` | | Seconds a cached result is served (Cloudflare default 60) |
| `caching_stale_while_revalidate` | | Seconds a stale result may be served (Cloudflare default 15) |

State: `id` (what a Worker's Hyperdrive binding takes), `name`,
`origin_host`, `origin_port`, `origin_database`, `origin_user`. The password
is never kept in state or printed.

Actions: `get-info`, `update-password` (Cloudflare doesn't return the
password, so a changed secret can't be noticed; run this after changing it),
`get-cost-estimate`, `costs` (always 0: Hyperdrive is included in the Workers
plans).

Ownership: state only. A config with the same name is refused unless
`adopt: true`. Delete removes the config.

```yaml
db-pool:
  defines: cloudflare/cloudflare-hyperdrive-config
  name: my-app-db-pool
  origin_host: db.example.com
  origin_database: app
  origin_user: app
  password_secret: my-app-db-password
  permitted-secrets:
    cloudflare-api-token: true
    my-app-db-password: true
```

### `cloudflare/cloudflare-r2-bucket`

An R2 bucket with its CORS rules, lifecycle rules and public r2.dev access.

| Field | Required | Meaning |
|---|---|---|
| `name` | yes | 3-63 characters: lowercase letters, digits, hyphens |
| `location_hint` | | `wnam`, `enam`, `weur`, `eeur`, `apac`, `oc` (at creation only) |
| `storage_class` | | `Standard` (default) or `InfrequentAccess`; kept as set |
| `jurisdiction` | | `default`, `eu` or `fedramp`, fixed at creation |
| `cors_rules` | | List of `{id?, allowed: {origins, methods, headers?}, exposeHeaders?, maxAgeSeconds?}`; replaces the bucket's rules |
| `clear_cors_rules` | | Remove every CORS rule and keep the bucket without any; not together with `cors_rules` |
| `lifecycle_rules` | | List of `{id, enabled, conditions?: {prefix}, deleteObjectsTransition?, abortMultipartUploadsTransition?, storageClassTransitions?}`; replaces the bucket's rules, including the default multipart-abort rule |
| `clear_lifecycle_rules` | | Remove every lifecycle rule, the default multipart-abort rule included, and keep the bucket without any; not together with `lifecycle_rules` |
| `r2_dev_access` | | Serve the bucket at its r2.dev URL; left out, kept as it is |
| `allow_destructive_delete` | | Default `true`. `false` makes delete fail; `force-delete` still deletes |

Bucket names are scoped per jurisdiction: `jurisdiction` must be the one the
bucket lives in, also when adopting, or the entity won't see the bucket.

Left out, `cors_rules` and `lifecycle_rules` keep what the bucket has. Monk
passes an empty list to the entity as no value, so `[]` keeps the rules too;
to remove them all, leave the list out and set `clear_cors_rules: true` or
`clear_lifecycle_rules: true`. Setting a list and its clear flag together is
an error.

State: `id` (bucket name), `endpoint` (S3 endpoint, jurisdiction-specific for
`eu` and `fedramp`), `created_on`, `location`, `storage_class`,
`jurisdiction`, `r2_dev_domain` (while r2.dev access is on).

Actions: `get-info`, `force-delete` (not on adopted buckets),
`get-cost-estimate`, `costs` (stored data now, and operations over the last 30
days, at the bucket's storage class rates; free allowance not subtracted;
egress is free).

Ownership: state only. A bucket with the same name is refused unless
`adopt: true`. Cloudflare deletes only empty buckets: deleting the entity
fails, saying so, while the bucket holds objects.

```yaml
assets:
  defines: cloudflare/cloudflare-r2-bucket
  name: my-app-assets
  location_hint: weur
  cors_rules:
    - allowed:
        origins: [https://app.example.com]
        methods: [GET, HEAD]
      maxAgeSeconds: 3600
  permitted-secrets:
    cloudflare-api-token: true
  services:
    data:
      protocol: custom
```

### `cloudflare/cloudflare-r2-custom-domain`

Serves an R2 bucket on a hostname of a Cloudflare zone. Cloudflare makes the
hostname's DNS record and certificate.

| Field | Required | Meaning |
|---|---|---|
| `bucket` | yes | Bucket name (a `cloudflare-r2-bucket`'s `state.id`) |
| `domain` | yes | Full hostname, or a label of the zone |
| `zone_id` / `zone_name` | one of | Zone of the hostname |
| `enabled` | | Default `true` |
| `min_tls` | | `1.0`, `1.1`, `1.2` or `1.3` |
| `jurisdiction` | | Jurisdiction of the bucket |

State: `id` (the hostname), `bucket`, `zone_id`, `enabled`, `ssl_status`,
`ownership_status`, `url`.

Actions: `get-info`.

Ownership: state only. A custom domain with the same hostname on the bucket is
refused unless `adopt: true`. Ready once ownership and certificate are both
active (about 90 seconds). Delete removes the domain.

```yaml
files:
  defines: cloudflare/cloudflare-r2-custom-domain
  bucket: <- connection-target("bucket") entity-state get-member("id")
  zone_name: example.com
  domain: files
  min_tls: "1.2"
  permitted-secrets:
    cloudflare-api-token: true
  connections:
    bucket:
      runnable: my-ns/assets
      service: data
```

### `cloudflare/cloudflare-queue`

A Cloudflare Queue.

| Field | Required | Meaning |
|---|---|---|
| `name` | yes | Queue name, unique in the account; can't be renamed |
| `settings` | | `delivery_delay` (s, 0-43200), `delivery_paused`, `message_retention_period` (s, 60-1209600); settings left out keep what the queue has |
| `allow_destructive_delete` | | Default `false`: deleting the entity keeps the queue and its messages |

State: `id` (consumers' `queue_id`), `name` (Worker producer bindings),
`created_on`, `modified_on`.

Actions:

- `get-info`
- `send-message` (arg `message`)
- `pull-messages` (args `batch_size`, default 25, `visibility_timeout_ms`,
  default 5000; messages are not acknowledged; needs an `http_pull` consumer)
- `drain-messages` (pulls and acknowledges until empty; needs an `http_pull`
  consumer)
- `force-delete` (not on adopted queues)
- `get-cost-estimate`, `costs` (operations over the last 30 days at $0.40 per
  million; the included million a month is not subtracted)

Ownership: state only. A queue with the same name is refused unless
`adopt: true`. Renaming is refused.

```yaml
jobs:
  defines: cloudflare/cloudflare-queue
  name: my-app-jobs
  settings:
    message_retention_period: 86400
  permitted-secrets:
    cloudflare-api-token: true
  services:
    data:
      protocol: custom
```

### `cloudflare/cloudflare-queue-consumer`

The consumer of a queue: a Worker (`consumer_type: worker`) or the pull API
(`consumer_type: http_pull`). A queue has one consumer.

| Field | Required | Meaning |
|---|---|---|
| `queue_id` | yes | Queue ID (a `cloudflare-queue`'s `state.id`) |
| `consumer_type` | | `worker` (default) or `http_pull` |
| `script_name` | for `worker` | Worker that receives the messages |
| `settings` | | `batch_size`, `max_concurrency`, `max_retries`, `max_wait_time_ms`, `retry_delay`, `visibility_timeout_ms` (http_pull); left out, kept as they are |
| `dead_letter_queue` | | Name of the queue messages go to after `max_retries` |

State: `id`, `queue_id`, `queue_name`, `consumer_type`, `script_name`.

Actions: `get-info`, `list-consumers`.

Ownership: state only. A consumer of the same kind (and script) on the queue
that this entity didn't create is refused unless `adopt: true`. Changing the
queue, kind or script replaces the consumer. Delete removes the consumer; the
queue and the script stay. The Worker must export a `queue` handler to
process messages.

```yaml
consumer:
  defines: cloudflare/cloudflare-queue-consumer
  queue_id: <- connection-target("queue") entity-state get-member("id")
  script_name: <- connection-target("worker") entity-state get-member("id")
  settings:
    batch_size: 10
    max_retries: 3
  permitted-secrets:
    cloudflare-api-token: true
  connections:
    queue:
      runnable: my-ns/jobs
      service: data
    worker:
      runnable: my-ns/worker
      service: data
```

### `cloudflare/cloudflare-pages-project`

A direct-upload Pages project. Site content is uploaded by
`cloudflare/wrangler-pages-deploy`.

| Field | Required | Meaning |
|---|---|---|
| `name` | yes | Project name (lowercase letters, digits, dashes) |
| `production_branch` | | Default `main` |
| `production_env_vars` | | Plain (non-secret) variables of production deployments |
| `preview_env_vars` | | Plain variables of preview deployments |
| `allow_destructive_delete` | | Default `true`. `false` makes delete fail; `force-delete` still deletes |

The production branch and the variables the definition names are put back
when changed outside Monk; variables it doesn't name are left alone.

State: `id` (project name; wrangler-pages-deploy's `project-name` and
pages-domain's `project_name`), `subdomain` (`<name>.pages.dev`),
`production_branch`, `created_on`, `domains`, `latest_deployment_id`.

Actions: `get-info`, `list-deployments`, `force-delete` (not on adopted
projects).

Ownership: state only. A project with the same name is refused unless
`adopt: true`. Pages can't rename a project, so changing `name` is refused
(delete the entity and create it again with the new name). Delete removes the
project and its deployments. With `allow_destructive_delete: false`, delete
fails and the entity keeps the project in its state, until the setting is
removed or `force-delete` is run.

```yaml
site:
  defines: cloudflare/cloudflare-pages-project
  name: my-site
  production_env_vars:
    PUBLIC_API_BASE: https://api.example.com
  permitted-secrets:
    cloudflare-api-token: true
```

### `cloudflare/cloudflare-pages-domain`

A custom domain on a Pages project.

| Field | Required | Meaning |
|---|---|---|
| `project_name` | yes | Project (a `cloudflare-pages-project`'s `state.id`) |
| `domain` | yes | Hostname, e.g. `app.example.com` |
| `allow_destructive_delete` | | Default `true`. `false` makes delete fail; `force-delete` still detaches |

State: `id` (the domain), `project_name`, `status`, `verification_data`,
`validation_data`, `created_on`.

Actions: `get-info`, `retry-validation`, `force-delete` (not on adopted
domains).

Ownership: state only. A domain this entity didn't attach is refused unless
`adopt: true`. Ready when Cloudflare reports the domain `active`, which needs
a DNS record pointing the hostname at `<project>.pages.dev` (make it with
`cloudflare-dns-record`). Changing `domain` or `project_name` detaches the old
domain and attaches the new one. Delete detaches the domain. With
`allow_destructive_delete: false`, both delete and such a change fail and the
entity keeps the domain in its state, until the setting is removed or
`force-delete` is run.

```yaml
site-domain:
  defines: cloudflare/cloudflare-pages-domain
  project_name: <- connection-target("project") entity-state get-member("id")
  domain: app.example.com
  permitted-secrets:
    cloudflare-api-token: true
  connections:
    project:
      runnable: my-ns/site
      service: default
```

### `cloudflare/cloudflare-tunnel`

A Cloudflare Tunnel (cfd_tunnel). Its connector token goes to a Monk secret,
which the `cloudflare/cloudflared` runnable reads.

| Field | Required | Meaning |
|---|---|---|
| `name` | yes | Tunnel name, unique among the account's tunnels |
| `config_src` | | `cloudflare` (default) or `local` |
| `token_secret_ref` | | Secret to write the token to, default `cloudflare-tunnel-token` |

State: `id`, `name`, `status`, `token_secret_ref`, `tunnel_domain`
(`<id>.cfargotunnel.com`). The token is only in the secret, never in state.

Actions: `get-info`.

Ownership: tunnels Monk makes carry `{"monk.io/owner": "<entity path>"}` in
their metadata. A tunnel of the same name without it is refused unless
`adopt: true`; an adopted tunnel's token is still written to the secret so
cloudflared can run it. Ready once the tunnel exists. Delete removes the
tunnel's connections first, as Cloudflare requires, then the tunnel.

```yaml
tunnel:
  defines: cloudflare/cloudflare-tunnel
  name: my-tunnel
  permitted-secrets:
    cloudflare-api-token: true
    cloudflare-tunnel-token: true
  services:
    data:
      protocol: custom
```

### `cloudflare/cloudflare-tunnel-application`

Publishes a service through a tunnel: adds an ingress rule for its hostname to
the tunnel's configuration, and a CNAME record pointing the hostname at the
tunnel.

| Field | Required | Meaning |
|---|---|---|
| `tunnel_id` | yes | Tunnel ID (a `cloudflare-tunnel`'s `state.id`); empty is an error |
| `hostname` | yes | Public hostname |
| `service` | yes | Origin URL, e.g. `http://app:80` |
| `zone_id` / `zone_name` | | Zone for the CNAME; without either, no record is made. An unknown `zone_name` is an error |
| `proxied` | | Proxy the record, default `true` |
| `origin_request` | | Origin request settings for this rule |
| `catch_all_service` | | Catch-all used when the tunnel has none yet, default `http_status:404` |

State: `tunnel_id`, `hostname`, `zone_id`, `dns_record_id`,
`dns_record_existing`, `applied_hostname`, `applied_zone_id`, `tunnel_domain`.

Actions: `get-info`.

Ownership: the tunnel's ingress list is shared; the entity adds and removes
only its own hostname's rule and keeps every other rule, the catch-all and
other settings. A rule for the hostname that it didn't add, or a CNAME of the
hostname without Monk's comment marker, is refused unless `adopt: true`.
Delete removes its rule and the CNAME it made.

Several writers of one tunnel's ingress list: Cloudflare stores the list as
one document, replaced by a PUT of all of it, with no precondition, so two
writers that read it at the same time lose one change. The entity reads the
list right before each write, then reads it back a few seconds later; if its
own rule is gone, it merges it into the list as it is now and writes again
(up to five times). Readiness checks put a missing rule of its own back too.
So several tunnel applications on one tunnel all keep their rules, as long as
an overwriting write lands within the few seconds the other one waits. What
remains: when the entity's write overwrote someone else's change, it can only
tell from the configuration version jumping by more than one; it reports
this and leaves the lost rule to its owner (another tunnel application puts
its own back on its next readiness check or update). Rules of other hostnames
that disappear are reported, never put back, and rules written by hand or by
other tools are not watched.

```yaml
app-route:
  defines: cloudflare/cloudflare-tunnel-application
  tunnel_id: <- connection-target("tunnel") entity-state get-member("id")
  zone_name: example.com
  hostname: app.example.com
  service: http://app:80
  permitted-secrets:
    cloudflare-api-token: true
  connections:
    tunnel:
      runnable: my-ns/tunnel
      service: data
```

### `cloudflare/cloudflare-container-application`

A read-only watcher of the container application a Worker deploy makes (see
[Containers](#containers)). It never creates, changes or deletes the
application.

| Field | Required | Meaning |
|---|---|---|
| `name` | one of | Application name |
| `worker_name` + `class_name` | one of | Worker and Durable Object class; the name is then Cloudflare's default `<worker>-<class>[-<environment>]`, lower case |
| `environment` | | Wrangler environment the Worker was deployed with |
| `active_hours_per_month` | | Cost estimate: hours each instance is awake, default 730 |
| `active_instances` | | Cost estimate: instances awake at once, default 1 |
| `cpu_utilization` | | Cost estimate: share of vCPU in use while awake, 0-1, default 1 |
| `subtract_included_usage` | | Cost estimate: subtract the Workers Paid included usage, default `true` |

State: `id`, `name`, `instance_type`, `vcpu`, `memory_mib`, `disk_mb`,
`max_instances`, `image`, `version`, `rollout_status`, `instances_active`,
`instances_healthy`, `instances_starting`, `instances_failed`.

Actions: `get-info` (the application and its latest rollout),
`list-instances`, `get-cost-estimate`, `costs` (instance size from the API,
usage from the cost fields above; the included usage, 25 GiB-hours memory,
375 vCPU-minutes and 200 GB-hours disk, is shared by every application in the
account; egress and the $5 plan fee are not included).

Ready once the application exists, no rollout is in progress and no instance
is starting or failed. Deleting the watcher does not delete the application.
Deleting its Worker through `cloudflare-workers-deployment` or
`cloudflare-workers-script` does; for a Worker deployed some other way, the
watcher's delete prints the `npx wrangler containers delete <id>` command.

```yaml
containers:
  defines: cloudflare/cloudflare-container-application
  worker_name: my-container-app
  class_name: WebContainer
  active_hours_per_month: 240
  permitted-secrets:
    cloudflare-api-token: true
```

## Runnables

These live in the top-level `cloudflare/` directory and are loaded as
`cloudflare/<name>`. Variables are kebab-case; override them with a bare
value (`script-name: my-worker`).

### `cloudflare/wrangler-deploy`

Deploys a Worker from a Monk blob with wrangler: mounts the blob, writes
`wrangler.toml` from its variables, runs `pre-deploy`, `wrangler deploy`,
then pushes `secrets-json`. It reads the token from `cloudflare-api-token` and
the account from `cloudflare-account-id`; permit both.

| Variable | Meaning |
|---|---|
| `source-path` | Blob with the Worker source (`monk blobs store --name <blob> <dir>`) |
| `script-name` | Worker name (a `cloudflare-workers-script`'s `state.id`) |
| `worker-main` | Entry module, default `src/index.js` |
| `compatibility-date`, `compatibility-flags` | As in wrangler.toml |
| `routes-json` | `[{"pattern": "...", "zone_name": "..."}]`; when not empty, `workers_dev = false` |
| `bindings-json` | Bindings, see [Worker bindings](#worker-bindings) |
| `secrets-json` | `{"NAME": "value"}`, pushed with `wrangler secret` |
| `containers-json` | Containers in either scheduling policy, see [Containers](#containers) |
| `durable-object-classes` | JSON list of Durable Object classes (SQLite) to declare; empty means every class in `containers-json` |
| `durable-object-declaration` | `exports` (default), `migrations` or `none` |
| `durable-object-migration-tag` | Tag for `migrations`, default `v1` |
| `extra-toml` | Text appended to wrangler.toml as written |
| `registry-domain`, `registry-username`, `registry-secret`, `registry-secret-name`, `registry-secret-store-id` | A private image registry to configure before deploying |
| `pre-deploy` | Shell run before the deploy, e.g. `npm ci && npm run build` |
| `node-version`, `wrangler-version` | Image tag (default `22-slim`) and wrangler version (default `latest`) |

### `cloudflare/wrangler-pages-deploy`

Deploys a site from a Monk blob to a Pages project with wrangler. Main
variables: `source-path`, `project-name` (a `cloudflare-pages-project`'s
`state.id`), `output-dir`, `branch`, `commit-message`, `pre-deploy`.

### `cloudflare/cloudflared`

Runs the tunnel connector with the token from the secret named in
`token_secret_ref` (default `cloudflare-tunnel-token`), which
`cloudflare-tunnel` writes. Permit that secret. `command_options` and
`subcommand_options` add options before and after `run`.

## Worker bindings

With [`cloudflare-workers-deployment`](#cloudflarecloudflare-workers-deployment),
the preferred way, bindings are typed fields of the definition (`vars`, `r2`,
`kv`, `d1`, `hyperdrive`, `queues`, `durable_objects`), each value wired from
entity state with a plain `connection-target(...)` expression; see its section
and `example-workers-deployment.yaml`.

With the `wrangler-deploy` runnable, `bindings-json` is a JSON object; each
key becomes wrangler.toml bindings:

| Key | Entries | Source of the values |
|---|---|---|
| `vars` | `{"NAME": "value"}` | |
| `r2` | `[{"name", "bucket_name"}]` | `cloudflare-r2-bucket` `state.id` |
| `kv` | `[{"name", "namespace_id"}]` | `cloudflare-kv-namespace` `state.id` |
| `d1` | `[{"name", "database_name", "database_id"}]` | `cloudflare-d1-database` `state.name`, `state.id` |
| `hyperdrive` | `[{"name", "id"}]` | `cloudflare-hyperdrive-config` `state.id` |
| `queues` | `[{"name", "queue_name"}]` (producer bindings) | `cloudflare-queue` `state.name` |
| `durable_objects` | `[{"name", "class_name", "script_name"?}]` | |

Build the string with a template expression that reads entity state through
connections:

```yaml
deploy:
  defines: runnable
  inherits: cloudflare/wrangler-deploy
  permitted-secrets:
    cloudflare-api-token: true
    cloudflare-account-id: true
  variables:
    source-path: worker
    script-name: <- connection-target("worker") entity-state get-member("id")
    bindings-json: <- `{"kv":[{"name":"CACHE","namespace_id":"${connection-target("cache") entity-state get-member("id")}"}],"d1":[{"name":"DB","database_name":"${connection-target("db") entity-state get-member("name")}","database_id":"${connection-target("db") entity-state get-member("id")}"}]}`
  connections:
    worker:
      runnable: my-ns/worker
      service: data
    cache:
      runnable: my-ns/cache
      service: data
    db:
      runnable: my-ns/db
      service: data
```

## Containers

[Cloudflare Containers](https://developers.cloudflare.com/containers/) run
behind a Worker's Durable Object class. They need the Workers Paid plan.

Deploy them with `cloudflare-workers-deployment`'s `containers` field, or with
`wrangler-deploy`'s `containers-json`, a JSON list of the same entries:

```json
[{"class_name": "WebContainer", "image": "docker.io/library/nginx:alpine",
  "instance_type": "lite", "max_instances": 2, "binding": "WEB"}]
```

- `class_name` (required): the Durable Object class; the Worker's main module
  must export it.
- `scheduling_policy`: `default` (Cloudflare schedules the instances) or
  `durable_object` (the Durable Object manages its container).
- `name` (default `<script>-<class_name>`, lower case), `binding` (adds a
  Durable Object binding for the class).

With the `default` policy:

- `image` (required): a registry reference: `docker.io/...`, ECR
  (`<account>.dkr.ecr.<region>.amazonaws.com/...`), Artifact Registry
  (`<region>-docker.pkg.dev/...`) or `registry.cloudflare.com/...`. A
  Dockerfile is refused: neither the runnable nor the deploy task has a Docker
  daemon to build one.
- `instance_type`: `lite`, `basic`, `standard-1` to `standard-4`, or a custom
  size (`{"vcpu", "memory_mib", "disk_mb"}` in `containers-json`; the
  `vcpu`, `memory_mib` and `disk_mb` fields in the entity, not together with
  `instance_type`).
- `max_instances`.

With the `durable_object` policy, give `images` instead, a map of names to
images, each pinned by digest in the account's managed registry
(`registry.cloudflare.com/<account-id>/<repository>@sha256:<64 hex>`; push
with `npx wrangler containers push`), and none of `image`, `instance_type` or
`max_instances`. Use the digest the registry reports for the pushed tag: the
local one Docker or Podman shows can differ (the push re-encodes the manifest),
and wrangler refuses it as "invalid or does not exist in this account". One
way to read it is a `HEAD` request for the tag's manifest, with credentials
from `npx wrangler containers registries credentials registry.cloudflare.com
--pull`; its `Docker-Content-Digest` header is the digest:

```json
[{"class_name": "Sandbox", "scheduling_policy": "durable_object",
  "images": {"web": "registry.cloudflare.com/<account-id>/sandbox@sha256:<64 hex>"},
  "binding": "SANDBOX"}]
```

The classes are declared as SQLite Durable Objects (`durable-object-declaration`,
`durable-object-classes` in the runnable; `durable_object_declaration`,
`durable_object_classes` in the entity). For a private image with the
runnable, set `registry-domain`, `registry-username` and `registry-secret`
(from a Monk secret, which the runnable must permit). The entity does not
configure registry credentials: run
`npx wrangler containers registries configure`, or use the runnable.

Watch the application with `cloudflare-container-application`: it reports
size, image, rollout status, instances and costs, and is ready when the
rollout has finished and instances are healthy.

Cloudflare does not delete a Worker's container applications when the Worker
is deleted; they keep running and billing. Deleting a Worker Monk owns does:
`cloudflare-workers-deployment` and `cloudflare-workers-script` delete the
script's container applications with it (the token needs Containers: Edit).
Deleting the `wrangler-deploy` runnable alone deletes nothing. For a Worker
deployed some other way, run `npx wrangler containers delete <id>`, the ID
being the watcher's `state.id` (`get-info` and the watcher's delete print
it). See `example-workers-deployment.yaml` and `example-container.yaml`.

## Examples

| File | Shows |
|---|---|
| `example-record.yaml` | adopted zone + CNAME record |
| `example-custom-hostname.yaml` | Cloudflare for SaaS: origin record, fallback origin, tenant hostname |
| `example-workers.yaml` | Worker script, wrangler-deploy with R2 binding, route, custom domain, secret, cron |
| `example-workers-deployment.yaml` | Worker deployed by `cloudflare-workers-deployment`: R2 binding, vars, secret, a container, and the container-application watcher |
| `example-queue.yaml` | queues, Worker consumer, dead-letter queue with http_pull consumer, crons |
| `example-kv-namespace.yaml` | KV namespace bound to a Worker |
| `example-d1-database.yaml` | D1 database and the `query` action |
| `example-hyperdrive-config.yaml` | Hyperdrive config with a password secret |
| `example-r2-bucket.yaml` | R2 bucket with CORS and lifecycle rules |
| `example-r2-custom-domain.yaml` | R2 bucket on a custom hostname |
| `example-pages.yaml` | Pages project, DNS record, custom domain, deploy runnable |
| `example-tunnel.yaml` | tunnel, tunnel application, cloudflared |
| `example-container.yaml` | Worker script, wrangler-deploy with a container, and the container-application watcher |

## Testing

Offline tests live in `test/*.test.ts` and run without a Cloudflare account:

```bash
monk entity test src/cloudflare
monk entity test --explore src/cloudflare
```

See `test/README.md` for recording against the test zone, the fake API and
fault exploration.

## Upgrading from the previous version

The package moved from monkec to Monk 4 (`monk entity build`). Type names of
existing entities are unchanged. What changes for existing stacks:

### Resources Monk didn't create are refused without `adopt: true`

The previous version took over resources that already existed (and recorded
them as `existing`). Now a resource Monk didn't create is an error unless the
definition sets `adopt: true`, and an adopted resource is never changed or
deleted. This applies to:

- **`cloudflare-dns-zone`**: referencing a zone you already have needs
  `adopt: true`. This is the change most stacks will hit. To have Monk
  create a zone, set `create: true` (previously the entity could only use
  existing zones).
- `cloudflare-dns-record`: a record of the same type, name and content (or any
  CNAME of that name) without Monk's comment marker.
- `cloudflare-workers-route`: a route with the same pattern.
- `cloudflare-workers-cron-trigger`: a script whose schedule list is not empty.
- `cloudflare-workers-script`, `cloudflare-queue`, `cloudflare-r2-bucket`,
  `cloudflare-pages-project`, `cloudflare-tunnel`: one with the same name.
- `cloudflare-queue-consumer`: a consumer of the same kind and script on the queue.
- `cloudflare-pages-domain`, `cloudflare-custom-hostname`: the same hostname.
- `cloudflare-custom-hostname-fallback-origin`: any fallback origin already set
  on the zone (previously adopted only when it matched).
- `cloudflare-tunnel-application`: an ingress rule for the hostname, or a CNAME
  of the hostname without Monk's marker.

Running instances keep what they had: ones the previous version created stay
Monk's, ones it recorded as existing stay adopted.

### Changed and new fields

- `account_id` is optional everywhere (it was required on tunnel,
  tunnel-application, r2-bucket, workers-script, workers-cron-trigger, queue,
  queue-consumer, pages-project and pages-domain); see
  [account resolution](#account_id-resolution).
- `zone_name` can be given instead of `zone_id` on `workers-route`,
  `custom-hostname` and `custom-hostname-fallback-origin` (`zone_id` was
  required).
- Every entity has `adopt`; `dns-zone` has `create`, and its state has
  `name_servers`.
- `cloudflare-dns-record`: the record ID is now `state.id` (was
  `state.record_id`; old state is read once). Templates that read
  `get-member("record_id")` must read `id`. New field `comment`.
- `cloudflare-r2-bucket`: new `cors_rules`, `lifecycle_rules`,
  `clear_cors_rules`, `clear_lifecycle_rules`, `r2_dev_access` (state
  `r2_dev_domain`); `location_hint` accepts `oc`; `storage_class` is now kept
  as set.
- `cloudflare-pages-project`, `cloudflare-pages-domain`:
  `allow_destructive_delete` now defaults to `true` (see below). Renaming a
  Pages project is refused (it used to make a new project and leave the old
  one).
- `cloudflare-queue`: `settings` are kept as set; renaming is refused.
- `cloudflare-queue-consumer`: `settings.visibility_timeout_ms` for http_pull
  consumers; changing the queue, kind or script replaces the consumer.
- `cloudflare-workers-script`: `state.url` is empty when the account has no
  workers.dev subdomain.
- `cloudflare-tunnel-application`: an empty `tunnel_id` and an unknown
  `zone_name` are now errors (previously skipped).

### Changed delete behaviour

- `cloudflare-dns-zone`: deleting never touched the zone before. Now an
  adopted zone is still left alone, and a zone created with `create: true` is
  deleted with the entity.
- `cloudflare-pages-project`, `cloudflare-pages-domain`: deleting the entity
  now deletes the project (with its deployments) or detaches the domain by
  default; previously both were left in place unless
  `allow_destructive_delete: true`. To keep them, set
  `allow_destructive_delete: false` before deleting: delete then fails and
  the entity keeps its state until the setting is removed or `force-delete`
  is run. With that setting, moving a domain to another name or project also
  fails, since it would detach the old one. Adopted projects and domains are
  still never touched.
- `cloudflare-r2-bucket`: deleting a bucket that still holds objects fails with
  a message saying so.
- `cloudflare-workers-script`: deleting a script that is still a queue consumer
  fails and is retried until the consumer is gone. Deleting a script Monk owns
  also deletes its container applications, which Cloudflare would leave
  running and billing (needs Containers: Edit when the Worker has
  containers), including ones left by a script that was deleted outside Monk
  after a deploy gave it containers.
- `cloudflare-tunnel`: delete removes the tunnel's connections first.
- `cloudflare-tunnel-application`: adding and removing its ingress rule keeps
  the rest of the tunnel's configuration (the previous version wrote back only
  the ingress list, and a failed read of the configuration could replace the
  whole list).

### Reconciliation and costs

- `update()` now runs on every reconcile: changes made outside Monk are put
  back and deleted resources are made again.
- Billable entities have `get-cost-estimate` and `costs`.

### New entities

`cloudflare-workers-custom-domain`, `cloudflare-workers-secret`,
`cloudflare-kv-namespace`, `cloudflare-d1-database`,
`cloudflare-hyperdrive-config`, `cloudflare-r2-custom-domain`,
`cloudflare-container-application`, and `cloudflare-workers-deployment`
(deploys a Worker with wrangler in a Monk task; not yet verified on a real
cluster). `wrangler-deploy` gained `d1` and `hyperdrive` bindings,
`containers-json` (both scheduling policies) and the Durable Object and
registry variables.

### Token scopes

The new entities need further scopes: Workers KV Storage, D1, Hyperdrive,
Containers, and Account Settings: Read (for account resolution) and Account
Analytics: Read (for cost estimates). See [API token scopes](#api-token-scopes).
