# DigitalOcean Database Entity for Monk

This directory contains a TypeScript entity for managing DigitalOcean Database clusters in the Monk orchestrator.

## Features

- **Complete Lifecycle Management**: Create, update, delete, and manage DigitalOcean database clusters
- **Provider Integration**: Automatic authentication using DigitalOcean provider (no manual secrets required)
- **Multiple Database Engines**: Support for PostgreSQL, MySQL, Valkey, MongoDB, Kafka, and OpenSearch
- **Flexible Configuration**: Support for different cluster sizes, node counts, and additional storage
- **Custom Actions**: Built-in actions for database management (create/delete databases, get connection info)
- **Error Handling**: Robust error handling with detailed error messages
- **Readiness Checks**: Automatic monitoring of database cluster status

## Supported Database Engines

- **PostgreSQL** (`pg`) - Versions 11, 12, 13, 14, 15, 16
- **MySQL** (`mysql`) - Versions 5.7, 8.0
- **Valkey** (`valkey`) - Versions 7, 8 (Note: `redis` is accepted for backwards compatibility and maps to `valkey`)
- **MongoDB** (`mongodb`) - Versions 4.4, 5.0, 6.0, 7.0
- **Apache Kafka** (`kafka`) - Version 3.5
- **OpenSearch** (`opensearch`) - Versions 1.x, 2.x

## Configuration

### Required Properties

| Property | Type | Description |
|----------|------|-------------|
| `name` | string | Database cluster name (3-63 chars, alphanumeric and hyphens) |
| `engine` | string | Database engine (pg, mysql, valkey, mongodb, kafka, opensearch) |
| `num_nodes` | number | Number of nodes in the cluster (1-10) |
| `region` | string | DigitalOcean region slug (e.g., nyc1, sfo3, fra1) |
| `size` | string | Database cluster size slug (e.g., db-s-1vcpu-1gb, gd-2vcpu-8gb) |

### Optional Properties

| Property | Type | Description |
|----------|------|-------------|
| `version` | string | Database engine version (uses latest if not specified) |
| `tags` | array | Tags to apply to the database cluster (the entity adds its owner tag, below) |
| `adopt` | boolean | Use a cluster of this name that someone else made, as it is (see "Clusters that exist already") |
| `private_network_uuid` | string | VPC UUID for private networking |
| `storage_size_mib` | number | Additional storage in MiB beyond base amount from size |
| `project_id` | string | Project ID to assign the cluster to (defaults to default project) |
| `password_secret_ref` | string | Secret to write the admin password to; list it in `permitted-secrets` |
| `uri_secret_ref` | string | Secret to write the connection URI (with the password) to; list it in `permitted-secrets` |

### The password

Set `password_secret_ref` (and `uri_secret_ref` if apps connect by URI), and
the admin password goes to those secrets; `state.connection_password` and
`state.connection_uri` stay empty, and `state.password_secret` /
`state.uri_secret` name the secrets. Apps read it with
`<- secret("shop-db-password")`.

**Without `password_secret_ref` or `uri_secret_ref`, the admin password and
the connection URI (which carries the password) are kept in plain text in the
entity's state** (`connection_password`, `connection_uri`,
`private_connection_uri`). Anyone who can describe the instance can read them.
This is the old behaviour, kept so templates that read `connection_password`
keep working; it is deprecated. Set `password_secret_ref` (and
`uri_secret_ref`) on every cluster: on its next update or readiness check the
password moves to the secrets and leaves state.

DigitalOcean sends the password only to a token with the
`database:view_credentials` scope. Without it (and with no password kept in
state from before), nothing is written: `state.password_secret` /
`state.uri_secret` stay empty, and `get-connection-info` says the password is
not known. They name a secret only once it has been written.

The secrets are removed when the entity deletes the cluster. An adopted
cluster is left in place on delete, secrets and all; a cluster whose create
response was lost is recognised as this entity's.

### Clusters that exist already

A managed database bills by the hour, so the entity never takes over a
cluster it didn't make by accident:

- The clusters it makes carry the tag `monk-owner:<40 hex characters>` (a
  hash of the instance's path; DigitalOcean tags can't hold the path itself).
  A cluster of the definition's name carrying this entity's tag is its own,
  e.g. one a create whose answer was lost made.
- A cluster of that name without it is **refused**, with an error saying to
  set `adopt: true` or choose another name.
- With `adopt: true` it is used as it is (`state.existing` is true): never
  resized or changed (`resize-cluster`, `create-database` and
  `delete-database` are refused), left in place on delete, and its costs
  are 0.
- Clusters made by versions before the owner tag carry none; their
  instances' state already holds the cluster's ID, so they stay the entity's
  own, resized and deleted as before. The tag isn't added to them later:
  DigitalOcean takes a cluster's tags only on create. A cluster an older
  version adopted (`state.existing` true) stays adopted: unlike before, it
  is no longer resized on update or deleted on delete.

The `api-token` entity in this package is **legacy and unsupported**: it
calls `POST /v2/tokens`, which is not in DigitalOcean's public API, so it may
fail or stop working at any time; make tokens in the DigitalOcean control
panel instead. (On 2026-12-03 the endpoint answered the team token the live
tests use with `403 You are not authorized to perform this operation`.) It
writes the token to the secret `do-api-token` only
(`state.token` is no longer used, and is cleared), and nothing in this
repository reads that secret (the entities authenticate through the
DigitalOcean provider). On delete it removes that secret, if it wrote it and it still holds this
instance's token (another instance writes the same secret; state written by
older versions doesn't say so, and the secret is then left);
the token itself stays valid until it is revoked in the control panel, as
there is no public endpoint to revoke it. A create whose answer is lost can't
be recovered (a token's value is shown only in the create's answer, and
tokens can't be listed through the public API): the create fails with a
warning naming the token to revoke.

### Database Size Families

DigitalOcean offers multiple size slug families:

- **Basic** (`db-s-*`): General purpose — e.g., `db-s-1vcpu-1gb`, `db-s-2vcpu-4gb`, `db-s-4vcpu-8gb`
- **General Purpose** (`gd-*`): Balanced compute/memory — e.g., `gd-2vcpu-8gb`, `gd-4vcpu-16gb`
- **Storage Optimized** (`so1_5-*`): High storage — e.g., `so1_5-2vcpu-16gb`, `so1_5-4vcpu-32gb`

See [DigitalOcean Managed Database Pricing](https://www.digitalocean.com/pricing/managed-databases) for the full list.

## Usage Examples

### Basic PostgreSQL Database

```yaml
namespace: my-app

my-postgres:
  defines: digitalocean-database/database
  name: my-postgres-db
  engine: pg
  version: "16"
  num_nodes: 1
  region: nyc1
  size: db-s-1vcpu-1gb
```

### High-Availability MySQL Cluster with Additional Storage

```yaml
namespace: my-app

my-mysql-cluster:
  defines: digitalocean-database/database
  name: production-mysql
  engine: mysql
  version: "8.0"
  num_nodes: 3
  region: sfo3
  size: db-s-4vcpu-8gb
  storage_size_mib: 61440
  tags:
    - environment:production
    - application:webapp
```

### Valkey Cache

```yaml
namespace: my-app

my-valkey:
  defines: digitalocean-database/database
  name: app-cache
  engine: valkey
  version: "8"
  num_nodes: 1
  region: fra1
  size: db-s-2vcpu-4gb
```

> **Note**: If you specify `engine: redis`, it will automatically be mapped to `valkey` for backwards compatibility.

## Custom Actions

### Get Database Information

```bash
monk do my-app/my-postgres/get-database
```

### List Databases in Cluster

```bash
monk do my-app/my-postgres/list-databases
```

### Create a New Database

```bash
monk do my-app/my-postgres/create-database --db_name=myapp_prod
```

### Delete a Database

```bash
monk do my-app/my-postgres/delete-database --db_name=myapp_test
```

### Get Connection Information

```bash
monk do my-app/my-postgres/get-connection-info
```

It never prints the password: with `password_secret_ref` / `uri_secret_ref`
set it names the secrets that hold them, and without them it says the
password is in `state.connection_password`. The URI is printed without
its password.

### Resize Cluster

```bash
monk do my-app/my-postgres/resize-cluster --size=db-s-2vcpu-4gb --num_nodes=3 --storage_size_mib=61440
```

`resize-cluster`, `create-database` and `delete-database` change the cluster,
so they refuse an adopted cluster (`state.existing`).

### Cost Estimate

```bash
monk do my-app/my-postgres/get-cost-estimate
monk do my-app/my-postgres/costs  # JSON format for billing
```

## Backup & Restore Actions

DigitalOcean managed databases include automatic daily backups with 7-day retention. The following actions allow you to manage and restore from backups.

### Get Backup Information

Shows backup configuration and PITR support status:

```bash
monk do my-app/my-postgres/get-backup-info
```

### List Available Backups

Lists all available backup points:

```bash
monk do my-app/my-postgres/list-backups
```

### Describe a Specific Backup

Get details of a backup by timestamp:

```bash
monk do my-app/my-postgres/describe-backup --backup_created_at=2024-01-15T00:00:00Z
```

### Restore (Fork) from Backup

Create a new cluster from a backup. This **creates a new independent cluster** - it does not restore in-place.

```bash
# Restore from a specific backup
monk do my-app/my-postgres/restore \
  --new_cluster_name=my-restored-db \
  --backup_created_at=2024-01-15T00:00:00Z

# Point-in-time recovery (PostgreSQL and MySQL only)
monk do my-app/my-postgres/restore \
  --new_cluster_name=my-restored-db \
  --restore_time=2024-01-15T14:30:00Z

# With custom size and region
monk do my-app/my-postgres/restore \
  --new_cluster_name=my-restored-db \
  --backup_created_at=2024-01-15T00:00:00Z \
  --size=db-s-2vcpu-4gb \
  --num_nodes=2 \
  --region=nyc3
```

| Parameter | Required | Description |
|-----------|----------|-------------|
| `new_cluster_name` | Yes | Name for the new forked cluster |
| `backup_created_at` | Conditional | Backup timestamp (required for non-PITR engines) |
| `restore_time` | No | Point-in-time to restore (ISO 8601, PostgreSQL/MySQL only) |
| `size` | No | Size for new cluster (defaults to source size) |
| `num_nodes` | No | Number of nodes (defaults to 1) |
| `region` | No | Region for new cluster (defaults to source region) |

### Check Restore Status

Monitor the progress of a fork operation:

```bash
monk do my-app/my-postgres/get-restore-status --cluster_id=<new-cluster-id>
```

### Backup Support by Engine

| Engine | Daily Backups | PITR Support | Fork/Restore |
|--------|---------------|--------------|--------------|
| PostgreSQL (`pg`) | Yes | Yes | Yes |
| MySQL (`mysql`) | Yes | Yes | Yes |
| Valkey (`valkey`) | Yes | No | No |
| MongoDB (`mongodb`) | Yes | No | No |
| Kafka (`kafka`) | No | No | No |
| OpenSearch (`opensearch`) | Yes | No | No |

**Important Notes:**
- All DigitalOcean managed databases have automatic daily backups (cannot be disabled)
- Backup retention is fixed at 7 days
- Restore always creates a NEW cluster (no in-place restore)
- The restored cluster is independent and not managed by the source entity
- Point-in-time recovery (PITR) is only available for PostgreSQL and MySQL

## DigitalOcean API Authentication

### Using DigitalOcean Provider (Recommended)

Configure it once and all DigitalOcean entities will use it automatically:

```bash
monk cluster provider add -p digitalocean
```

No additional secrets or configuration needed.

## State Information

The entity maintains the following state:

| Field | Description |
|-------|-------------|
| `id` | Database cluster UUID |
| `name` | Cluster name |
| `engine` | Database engine |
| `version` | Engine version |
| `semantic_version` | Full semantic version (e.g., "16.4") |
| `status` | Current status (creating, online, resizing, migrating, forking) |
| `num_nodes` | Number of nodes |
| `region` | Deployment region |
| `size` | Cluster size slug |
| `storage_size_mib` | Storage in MiB |
| `connection_uri` | Public connection URI |
| `connection_host` | Public hostname |
| `connection_port` | Public port |
| `connection_user` | Database user |
| `connection_password` | Database password, in plain text; only without `password_secret_ref` / `uri_secret_ref` (deprecated) |
| `password_secret` | Secret holding the password, once written |
| `uri_secret` | Secret holding the connection URI, once written |
| `connection_database` | Default database name |
| `connection_ssl` | Whether SSL is enabled |
| `private_connection_uri` | Private connection URI |
| `private_connection_host` | Private hostname |
| `private_connection_port` | Private port |
| `standby_connection_host` | Standby node hostname (multi-node) |
| `standby_connection_port` | Standby node port (multi-node) |
| `created_at` | Creation timestamp |
| `tags` | Applied tags |

## Monitoring and Readiness

The entity includes automatic readiness checks that monitor the database cluster status. It waits for the cluster to reach the "online" status before considering the deployment successful.

If the cluster is gone (DigitalOcean answers 404, e.g. it was deleted
outside Monk), the check fails at once with "not found" instead of waiting
out its attempts. Other failures (rate limits, 5xx, timeouts) are retried
and the check tries again on its next attempt.

A resize (changing `size`, `num_nodes` or `storage_size_mib`) starts the
resize and returns; readiness then waits for the cluster to be online again.

`name`, `engine` and `region` can't change: an update that changes one of
them fails, naming the field (an adopted cluster is never changed, so it
isn't checked). A change to `version`, `private_network_uuid`,
`project_id` or `tags` is ignored: version because DigitalOcean answers it in
two forms ("18.0", then "18"), the others because state doesn't keep them or
the API can't change them.

Earlier versions ignored a changed `name`, `engine` or `region`. A
deployment whose definition no longer matches its cluster (it says another
region, say) now fails its next update: set the definition back to what the
cluster is, or delete the cluster and create it again.

## Requests and failures

Requests go through the DigitalOcean provider (`monkec/digitalocean`):
rate limits and unavailability are waited out, and reads, PUTs and DELETEs
whose answer is lost are retried. A create whose answer is lost (no answer,
500/502/504 or a garbled answer) is not sent blindly again: the entity looks
for a cluster by its name carrying its owner tag, and takes it as its own
(never one without the tag). When it can't be found yet, the
create is left pending (`state.create_sent`): the readiness check and the next
update look for it (the update sends it again only if the lookups answer
that it isn't there), and a delete looks for it a while and deletes it. A
create DigitalOcean refuses (4xx) fails as it is. On delete, a cluster already
gone counts as deleted, and `state.existing` (true for an adopted cluster,
unset otherwise) is cleared.

Default readiness configuration:
- Initial delay: 5 seconds
- Check interval: 15 seconds
- Maximum attempts: 40 (10 minutes total)
