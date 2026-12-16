# DigitalOcean Vector Database

Managed Weaviate clusters with DigitalOcean Vector Databases (public preview
since 2026-07-01), with the admin API token kept in a secret.

| Entity | What it manages |
|---|---|
| `digitalocean-vector-database/vector-database` | One vector database (`/v2/vector-databases`) |

Requests are authenticated with the DigitalOcean provider's token. The token
needs the `database` scopes (`database:create`, `read`, `update`, `delete`
and `view_credentials`).

## Vector database

```yaml
namespace: my-app

vectors:
  defines: digitalocean-vector-database/vector-database
  name: docs-search
  region: tor1
  size: small
  tags: [docs-search]
  permitted-secrets:
    docs-search-vector-db-api-token: true
```

| Property | Required | Description |
|---|---|---|
| `name` | yes | Name, unique in the team. Can't change |
| `region` | yes | Region: `tor1`, `ams3`, `atl1` or `ric1` on 2026-12-03 (`plans` lists them). Can't change |
| `size` | no | `small` (default, 1 vCPU, 2 GiB, $0.027/hour), `medium` or `large`. A change resizes the database |
| `project_id` | no | Project UUID (default: the team's default project). A change moves the database |
| `tags` | no | Tags. A change replaces the database's tags; the entity's owner tag (below) stays |
| `default_quantization` | no | Default vector compression for new collections: `rq`, `pq`, `bq` or `sq` (DigitalOcean's default: `rq`) |
| `enable_auto_schema` | no | Whether Weaviate makes a collection's schema on the first import (DigitalOcean's default: `true`) |
| `weaviate_version` | no | Weaviate version to run (DigitalOcean's default; `1.39.2` on 2026-12-03) |
| `api_token_secret_ref` | no | Secret for the admin API token (default `<name>-vector-db-api-token`) |
| `adopt` | no | Use a database of this name that someone else made, as it is (below) |

List the token's secret in `permitted-secrets`.

State: `id`, `name`, `status` (`pending`, `creating`, `active`, `errored`,
`deleting`), `region`, `size`, `project_id`, `http_endpoint`
(`https://<name>-<region>-<id>.weaviate.ondigitalocean.com`), `grpc_endpoint`
(`<host>:443`), `weaviate_version`, `admin_user` (the admin user ID,
`do-admin`), `api_token_secret`, `last_restore_id`, `existing`.

Create returns at once; the readiness check waits until the database is
`active` (a small one took 35 seconds on 2026-12-03), and fails on `errored`.
A create can't carry the Weaviate settings (`default_quantization`,
`enable_auto_schema`, `weaviate_version`), so the readiness check that finds
the database active sends the defined ones (`PUT /v2/vector-databases/{id}`)
when they differ, and waits again. A `weaviate_version` matches when it is a
prefix of the running version by dotted parts: `1.39` matches the `1.39.2`
DigitalOcean reports, so it isn't sent again. Then it writes the admin API token
(`GET .../credentials`) to the secret. The token is never in state or output.

An update changes in place what DigitalOcean lets change: tags
(`PUT .../tags`), project and Weaviate settings (`PUT .../{id}`), and size
(`POST .../resize`; the readiness check waits until it is active again and
DigitalOcean reports the size it was sent, kept in `resizing_to` until then;
a resize DigitalOcean refused fails the update and isn't waited for). Only
the settings the definition sets are compared and sent. A change of `name`
or `region` fails with an error that says so: delete and create the database
again.

Deleting waits until DigitalOcean answers 404 for it, and removes the secret.

The databases the entity makes carry the tag `monk-owner:<40 hex
characters>`, a hash of the instance's path (DigitalOcean tags can't hold the
path itself). A database with the same name without this entity's tag is
refused, with an error saying to set `adopt: true` or choose another name.
With `adopt: true` it is used as it is (`existing` is true): never changed
(no tags, resize, settings or restore), and left in place on delete; its
admin token is still written to the secret. A create whose response is lost
finds the one it made (by name, carrying its owner tag) instead of making a
second, and never takes someone else's for it. When the lookups
can't answer, create doesn't fail: the readiness check looks for it (it never
sends a create), and delete deletes what it finds.

### Actions

| Action | What it does |
|---|---|
| `get` | Prints the database as DigitalOcean shows it |
| `plans` | Lists the sizes: vCPUs, memory, disk, hourly and monthly price, regions |
| `credentials` | Writes the admin API token to the secret again (never printed) |
| `backups` | Lists the backups (DigitalOcean lists only successful ones) |
| `restore --backup_id=<id>` | Restores a backup **into this database, in place**: its data is replaced by the backup's. A restore of that backup still running is not started again |
| `restore-status [--backup_id=<id>]` | Prints the status of a restore (default: the last one started): `STARTED`, `TRANSFERRING`, `TRANSFERRED`, `FINALIZING`, `SUCCESS`, `FAILED`, `CANCELLING`, `CANCELED` |

```bash
monk do my-app/vectors/backups
monk do my-app/vectors/restore --backup_id=vectordb-<id>-20261201-120000
monk do my-app/vectors/restore-status
```

The API also describes forking (a new database from a backup), but on
2026-12-03 it had no path for it, so it is not offered.

### Using the database

Weaviate takes the admin API token as a Bearer token:

```yaml
app:
  defines: runnable
  permitted-secrets:
    docs-search-vector-db-api-token: true
  connections:
    vectors:
      runnable: my-app/vectors
      service: data
  variables:
    url:
      type: string
      value: <- connection-target("vectors") entity-state get-member("http_endpoint")
      env: WEAVIATE_URL
    key:
      type: string
      value: <- secret("docs-search-vector-db-api-token")
      env: WEAVIATE_API_KEY
```

### Seen live (2026-12-03), where DigitalOcean differs from its spec

- `GET /v2/vector-databases` with no databases answers `{}`: no `vector_dbs`,
  no `total`, no paging links. `GET .../backups` with none answers `{}` too.
- `GET /v2/vector-databases/plans` exists (sizes, prices, regions) though the
  spec has no path for it.
- Create answers `200` (the spec says `201`), with status `pending` and empty
  `endpoints`; then `creating`, then `active` with endpoints.
- `DELETE` answers `200 {}` (the spec says `204`); the database is
  `deleting` for about 10 seconds, then `404 vector database not found`.
- A new database has `default_quantization: rq`, `enable_auto_schema: true`.

See `example.yaml` for a full stack.
