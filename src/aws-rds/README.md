# AWS RDS

Amazon RDS database instances, DB subnet groups and the security group rules
that let clients reach an instance. All requests go to the RDS and EC2 Query
APIs in the entity's region, signed with the Monk cluster's AWS credentials
(`monk cluster provider add -p aws`); entities need `permissions: cloud: [aws]`.

> **AWS credentials:** every instance needs `permissions: {cloud: [aws]}`, as in the examples here. Monk 4 gives an entity only the cloud access its own instance grants, so without it the entity fails at its first AWS call (the error says it "may not use cloud"). Deploying with monk-agent, also put a `PROVIDER aws` line in your MANIFEST.

| Entity | What it manages |
|---|---|
| `aws-rds/rds-instance` | A DB instance (MySQL, PostgreSQL, MariaDB, Oracle, SQL Server), its master password in a Monk secret, and optionally its own security group |
| `aws-rds/rds-access-list` | The TCP rules on one port of a security group (usually an instance's) |
| `aws-rds/db-subnet-group` | A DB subnet group: the subnets instances are placed in |

Files: `instance.ts`, `access-list.ts`, `db-subnet-group.ts`; `rds-base.ts`
(Query API calls, XML, the shared base class), `security-group.ts` (EC2
security groups), `common.ts` (validation, parsing), `pricing.ts` (cost
actions).

## Resources someone else made

What an entity makes carries the tag `monk.io/owner` with the entity's path,
so one it made on an earlier run whose answer was lost is recognized as its
own. An instance, subnet group or security group of the same name that
someone else made is **refused**, unless the definition sets `adopt: true`.
It is then **adopted** (`state.existing: true`; for the instance's security
group, `created_security_group_existing: true`): its state is read, but it
is never modified, an instance's password is never changed, it is not
deleted, and an adopted instance's `costs` are 0. Instances and subnet
groups recorded as adopted before `adopt` existed stay adopted.

## rds-instance

```yaml
database:
  defines: aws-rds/rds-instance
  region: us-east-1
  db_instance_identifier: shop-db
  db_instance_class: db.t4g.micro
  engine: postgres
  engine_version: "16"
  master_username: shop
  password_secret_ref: shop-db-password
  allocated_storage: 20
  storage_type: gp3
  backup_retention_period: 7
  publicly_accessible: false
  services:
    db:
      protocol: custom
  permissions:
    cloud: [aws]
    secrets: [shop-db-password]
```

| Field | | |
|---|---|---|
| `region` | required | AWS region |
| `db_instance_identifier` | required | 1-63 letters, digits, hyphens; starts with a letter |
| `db_instance_class` | required | e.g. `db.t4g.micro` |
| `engine` | required | `mysql`, `postgres`, `mariadb`, `oracle-ee`, `oracle-se2`, `sqlserver-ex/web/se/ee` |
| `master_username` | required | |
| `allocated_storage` | required | GB, at least 20; RDS can only grow it |
| `engine_version` | | `"16"` matches any 16.x; a new major version is upgraded to |
| `port` | | default: the engine's |
| `db_name` | | database created on the instance |
| `password_secret_ref` | | Monk secret with the master password (default `<db_instance_identifier>-master-password`); generated when empty |
| `vpc_security_group_ids` | | use these security groups; none is created |
| `auto_create_security_group` | | default true when `vpc_security_group_ids` is not set |
| `security_group_name`, `security_group_description`, `vpc_id` | | the created security group (default name `<db_instance_identifier>-sg`, in the default VPC) |
| `allowed_cidr_blocks`, `allowed_security_group_names` | | when set, the created group's rules on the port are kept to exactly these; leave unset to use `rds-access-list` |
| `db_subnet_group_name` | | |
| `backup_retention_period`, `preferred_backup_window`, `preferred_maintenance_window` | | |
| `multi_az`, `publicly_accessible`, `storage_type`, `auto_minor_version_upgrade`, `deletion_protection` | | |
| `storage_encrypted`, `kms_key_id` | | at creation only |
| `skip_final_snapshot` | | default true; when false the delete leaves `final_db_snapshot_identifier` (default `<id>-final-<time>`) |
| `tags` | | |
| `adopt` | | use an instance with this identifier (or a security group named `security_group_name`) that someone else made, as it is; without it, such an instance or group is refused |

State: `existing`, `db_instance_identifier`, `db_instance_arn`,
`db_instance_status`, `endpoint_address`, `endpoint_port`,
`allocated_storage`, `creation_time`, `last_modified`,
`created_security_group_id`, `created_security_group_existing`.

**Password.** The master password is read from the Monk secret
`password_secret_ref`; when the secret is empty, a 20-character password is
generated into it. It never appears in state or output. Clients read it with
`<- secret("shop-db-password")` (and `permissions: secrets: [...]`). A
generated password's secret is removed when the instance is deleted without
a final snapshot; with one (`skip_final_snapshot: false`) it is kept, since
an instance restored from the snapshot has that password. A password you put
in the secret yourself is never removed.

**Lifecycle.** `create` sends CreateDBInstance once (it is not idempotent;
after a lost answer the instance is found by its identifier). The instance is
ready once RDS reports it `available` (5-15 minutes); a status it can't leave
by waiting (`failed`, `incompatible-*`, `storage-full`) fails readiness.
`update` compares the definition with the instance and sends ModifyDBInstance
with only what differs, applied immediately, waiting up to 10 minutes for a
busy instance first; changes RDS has pending count as made. Tags are brought
to the definition. `delete` starts DeleteDBInstance and returns; Monk then
checks until the instance is gone (5-10 minutes), and deletes the
instance's own security group once RDS lets go of it.

| Action | |
|---|---|
| `get-instance-info` | status, engine, storage, endpoint, settings, pending changes |
| `get-connection-info` | host, port, user, the secret holding the password, a `psql`/`mysql` command |
| `update-password` | sets the instance's password to the secret's (generating one when empty); `rotate=true` makes a new one. Not for adopted instances |
| `get-backup-info` | retention, window, latest restorable time |
| `create-snapshot` | `snapshot_id` (default `<id>-snapshot-<time>`), `description` |
| `list-snapshots` | `limit` (10), `snapshot_type` |
| `describe-snapshot` | `snapshot_id` |
| `delete-snapshot` | `snapshot_id`; manual snapshots only |
| `restore` | `snapshot_id`, `target_id`, and optionally `instance_class`, `port`, `availability_zone`, `db_subnet_group_name`, `multi_az`, `publicly_accessible`, `storage_type`, `vpc_security_group_ids`: a new instance, not managed by Monk |
| `get-restore-status` | `instance_id` |
| `get-cost-estimate`, `costs` | see Costs |

## rds-access-list

Keeps the TCP rules on `port` of `security_group_id` to exactly
`allowed_cidr_blocks` (single IPs become /32) and `allowed_security_group_names`
(resolved in `vpc_id`, default the default VPC); other rules on that port are
removed, rules on other ports are left alone. Deleting it removes the rules on
its port. Actions: `get-access-info`, `sync-rules`.

```yaml
access:
  defines: aws-rds/rds-access-list
  region: us-east-1
  security_group_id: <- connection-target("db") entity-state get-member("created_security_group_id")
  port: <- connection-target("db") entity-state get-member("endpoint_port")
  allowed_security_group_names: <- runnable-peers("shop/api")         # clients on AWS nodes in the VPC
  # allowed_cidr_blocks: <- runnable-peers-public-ips("shop/api")     # clients elsewhere (publicly_accessible: true)
  connections:
    db:
      runnable: shop/database
      service: db
  depends:
    wait-for:
      runnables: [shop/database, shop/api]
      timeout: 1800
  permissions:
    cloud: [aws]
```

Don't also set `allowed_*` on the instance: both would keep the same rules.
See `ACCESS_README.md` and `PLAYBOOK.md` for access patterns.

## db-subnet-group

| Field | |
|---|---|
| `region`, `db_subnet_group_name`, `subnet_ids` (two AZs at least) | required |
| `db_subnet_group_description`, `tags` | |
| `adopt` | use a subnet group of this name that someone else made, as it is; without it, such a group is refused |

State: `db_subnet_group_name`, `db_subnet_group_arn`, `vpc_id`,
`subnet_group_status`, `existing`. `update` changes its subnets and
description; it is deleted once no instance uses it.

## Costs

`get-cost-estimate` (detailed JSON) and `costs` (Monk's billing format) price
an instance at on-demand rates from the AWS Price List API (GetProducts in
us-east-1, filtered by `regionCode`, engine, edition and license model, and
Single-AZ or Multi-AZ):

- instance hours × 730;
- allocated storage × the per-GB-month rate of its storage type (`gp2`,
  `gp3`, `io1`, `io2`, `standard`);
- provisioned IOPS × the per-IOPS-month rate (io1/io2);
- backup storage beyond the free allowance, from CloudWatch's
  `TotalBackupStorageBilled` when it reports it, × the backup rate.

When the Price List API can't be reached or has no price, storage, IOPS and
backup use the us-east-1 list prices of December 2026 (gp2/gp3 $0.115,
io1/io2 $0.125, magnetic $0.10 per GB-month, doubled for Multi-AZ; IOPS $0.10;
backups $0.095). There is no fallback for instance hours: `costs` then
reports `0` with an `error`, and `get-cost-estimate` fails. Network traffic is
shown (CloudWatch `NetworkTransmitThroughput`) but not added: most of it is
free inside the VPC. Reserved instances, savings plans and extra gp3
IOPS/throughput are not included. A db.t4g.micro PostgreSQL instance with 20
GB of gp3 in us-east-1 comes to $13.98 a month.

Needed permissions: `pricing:GetProducts`, `cloudwatch:GetMetricStatistics`,
`rds:DescribeDBInstances`.

## Testing

```bash
monk entity check src/aws-rds
monk entity test src/aws-rds              # offline: fakes of RDS/EC2 and the recordings
monk entity test --explore src/aws-rds    # with faults injected; compares to test/faults.snap
```

See `test/README.md` for recording against real AWS (`--record`) and the
end-to-end run on a Monk cluster (`--e2e`), and
`test/stack-template.yaml` for trying the entities by hand.
