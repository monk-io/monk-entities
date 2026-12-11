# AWS Neptune

Amazon Neptune graph databases (Gremlin, openCypher, SPARQL), managed by Monk through the RDS API.

> **AWS credentials:** every instance needs `permissions: {cloud: [aws]}`, as in the examples here. Monk 4 gives an entity only the cloud access its own instance grants, so without it the entity fails at its first AWS call (the error says it "may not use cloud"). Deploying with monk-agent, also put a `PROVIDER aws` line in your MANIFEST.

| Entity | What it manages |
|--------|-----------------|
| `aws-neptune/cluster` | A cluster: storage, endpoints, backups, and (by default) a security group made for it |
| `aws-neptune/instance` | An instance in a cluster: the compute that answers queries; the first one is the writer |
| `aws-neptune/neptune-access-list` | Who may connect: the TCP rules for the Neptune port on a security group |
| `aws-neptune/subnet-group` | The subnets clusters are placed in |
| `aws-neptune/cluster-parameter-group` | Cluster parameters |

All use the AWS credentials of the Monk cluster (`monk cluster provider add -p aws`); templates need
`permissions: { cloud: [aws] }`.

**Neptune has no public endpoint.** Clients must run in the cluster's VPC (or reach it through
peering, a VPN or Direct Connect), and the cluster's security group must let them in
(`neptune-access-list`). A container on a Monk cluster outside that VPC can be given the endpoints,
but can't connect.

Clusters and instances each take 5-15 minutes to create and minutes to delete. Neptune has no free
tier: the smallest instance, `db.t4g.medium`, costs about $0.09 an hour in us-east-1.

## Cluster

```yaml
graph:
  defines: aws-neptune/cluster
  region: us-east-1
  db_cluster_identifier: my-graph
  engine_version: "1.4.8.0"
  db_subnet_group_name: my-graph-subnets
  backup_retention_period: 7
  storage_encrypted: true
  tags:
    team: data
  services:
    data:
      protocol: custom
  permissions:
    cloud: [aws]
```

| Field | Required | Description |
|-------|----------|-------------|
| `region` | yes | AWS region |
| `db_cluster_identifier` | yes | 1-63 letters, digits and hyphens, starting with a letter |
| `engine_version` | no | e.g. `1.4.8.0`; AWS's default version when left out |
| `port` | no | Default 8182 |
| `db_subnet_group_name` | no | Subnet group; the default VPC's subnets when left out |
| `vpc_security_group_ids` | no | Security groups to use; when given, none is made |
| `auto_create_security_group` | no | Make a security group for the cluster (default: true unless `vpc_security_group_ids`) |
| `security_group_name` | no | Its name (default `neptune-<cluster>-sg`) |
| `vpc_id` / `vpc_name` | no | Its VPC, by ID or `Name` tag (default: the subnet group's VPC, else the default VPC) |
| `db_cluster_parameter_group_name` | no | Cluster parameter group |
| `backup_retention_period` | no | Days of automated backups, 1-35 |
| `preferred_backup_window`, `preferred_maintenance_window` | no | UTC windows |
| `storage_encrypted`, `kms_key_id` | no | Encryption at rest (only at creation) |
| `storage_type` | no | `standard` (pay per I/O) or `iopt1` (I/O-Optimized) |
| `iam_database_authentication_enabled` | no | IAM authentication |
| `deletion_protection` | no | AWS refuses to delete the cluster; Monk turns it off when it deletes the cluster |
| `skip_final_snapshot` | no | Default true; false keeps a final snapshot on delete |
| `final_db_snapshot_identifier` | no | Its name (default `<cluster>-final-<time>`) |
| `enable_cloudwatch_logs_exports` | no | `audit`, `slowquery` |
| `serverless_v2_scaling_configuration` | no | `min_capacity`, `max_capacity` in NCUs, for `db.serverless` instances |
| `tags` | no | Tags |
| `adopt` | no | Use a cluster with this identifier (or a security group named `security_group_name`) that someone else made, as it is: Monk never modifies or deletes it. Without it, such a cluster or group is refused |

State: `db_cluster_identifier`, `db_cluster_arn`, `status`, `endpoint` (writer), `reader_endpoint`,
`port`, `engine_version`, `storage_encrypted`, `storage_type`, `hosted_zone_id`,
`db_cluster_resource_id`, `created_security_group_id`, `created_security_group_existing`, `vpc_id`,
`existing`.

- The security group the cluster makes has no inbound rules: add them with `neptune-access-list`.
  It is tagged `monk.io/owner` and deleted after the cluster; a group of that name that someone
  else made is refused unless `adopt: true`, and then used and left in place.
- A cluster that exists already and doesn't carry the entity's `monk.io/owner` tag is someone
  else's: it is refused unless `adopt: true`. Then it is used as it is (`existing: true`): Monk
  never modifies, tags or deletes it, and its `costs` are 0. Clusters Monk makes carry the owner
  tag, so a create retried after a lost answer recognises its own cluster. `CreateDBCluster` is
  never sent twice.
- Every `monk update` compares the cluster with the definition and modifies (at once) only what
  differs: parameter group, backups, windows, IAM authentication, deletion protection, security
  groups, storage type, log exports, serverless capacity, tags. A cluster deleted outside Monk is
  made again.
- Delete waits until the cluster is gone, then deletes its security group. A cluster with
  instances can't be deleted: Monk deletes the instances that depend on it first.

Actions:

| Action | Arguments | |
|--------|-----------|---|
| `get-info` | | Status, endpoints, instances, security groups |
| `list-instances` | | The cluster's instances |
| `create-snapshot` | `snapshot_identifier` | A manual snapshot (kept when the cluster is deleted) |
| `list-snapshots` | | |
| `failover` | `target_instance` | Make another instance the writer |
| `start`, `stop` | | Start or stop the cluster (AWS starts a stopped cluster after 7 days) |
| `get-cost-estimate` | | Storage, I/O and backup costs, explained |
| `costs` | | The same as JSON, for Monk's billing |

## Instance

```yaml
graph-writer:
  defines: aws-neptune/instance
  region: us-east-1
  db_instance_identifier: my-graph-1
  db_cluster_identifier: <- connection-target("cluster") entity-state get-member("db_cluster_identifier")
  db_instance_class: db.t4g.medium
  services:
    data:
      protocol: custom
  connections:
    cluster:
      runnable: my-ns/graph
      service: data
  depends:
    wait-for:
      runnables: [my-ns/graph]
      timeout: 1800
  permissions:
    cloud: [aws]
```

| Field | Required | Description |
|-------|----------|-------------|
| `region` | yes | AWS region |
| `db_instance_identifier` | yes | 1-63 letters, digits and hyphens, starting with a letter |
| `db_cluster_identifier` | yes | The cluster |
| `db_instance_class` | yes | e.g. `db.t4g.medium`, `db.r6g.large`, `db.serverless` |
| `engine_version` | no | The cluster's by default |
| `availability_zone` | no | |
| `db_parameter_group_name` | no | Instance parameter group |
| `preferred_maintenance_window` | no | |
| `auto_minor_version_upgrade` | no | |
| `promotion_tier` | no | 0-15; lower is promoted first on failover |
| `enable_performance_insights`, `performance_insights_retention_period` | no | |
| `apply_immediately` | no | Apply changes (a new class) at once (default) rather than in the maintenance window |
| `tags` | no | Tags |
| `adopt` | no | Use an instance with this identifier that someone else made, as it is: Monk never modifies or deletes it. Without it, such an instance is refused |

State: `db_instance_identifier`, `db_instance_arn`, `db_cluster_identifier`, `status`,
`endpoint_address`, `endpoint_port`, `db_instance_class`, `engine_version`, `availability_zone`,
`dbi_resource_id`, `is_cluster_writer`, `existing`.

Adoption (`adopt: true`, refused without it, read-only with it), owner tags and updates work as
for clusters; an instance of the same name in another cluster is an error. Delete waits until the instance is gone.

Actions: `get-info`, `reboot` (`force_failover=true`), `promote` (fail the cluster over to this
instance), `get-logs` (where its CloudWatch logs are), `get-cost-estimate`, `costs`.

## Access list

```yaml
graph-access:
  defines: aws-neptune/neptune-access-list
  region: <- connection-target("cluster") entity get-member("region")
  security_group_id: <- connection-target("cluster") entity-state get-member("created_security_group_id")
  port: <- connection-target("cluster") entity-state get-member("port")
  allowed_cidr_blocks: ["10.0.0.0/16"]
  allowed_security_group_names: <- runnable-peers("my-ns/client")
  connections:
    cluster:
      runnable: my-ns/graph
      service: data
  depends:
    wait-for:
      runnables: [my-ns/graph, my-ns/client]
      timeout: 1800
  permissions:
    cloud: [aws]
```

| Field | Required | Description |
|-------|----------|-------------|
| `region` | yes | AWS region |
| `security_group_id` | yes | The security group, usually the cluster's `created_security_group_id` |
| `port` | yes | The Neptune port |
| `allowed_cidr_blocks` | no | CIDR blocks or single IPv4 addresses |
| `allowed_security_group_names` | no | Security groups by name, e.g. `runnable-peers()` of a client on AWS nodes |
| `vpc_id` | no | Where to look the names up (default: the security group's VPC) |

The access list owns the TCP rules for the port on that group: it adds what the definition lists,
removes the rest, and removes them all on delete. Rules for other ports are left alone. With
`runnable-peers()`, wait for the client too, or the list is empty.

## Subnet group

```yaml
graph-subnets:
  defines: aws-neptune/subnet-group
  region: us-east-1
  db_subnet_group_name: my-graph-subnets
  subnet_ids: [subnet-aaaa, subnet-bbbb]
  services:
    data:
      protocol: custom
  permissions:
    cloud: [aws]
```

`subnet_ids` needs at least two subnets in different availability zones. State:
`db_subnet_group_name`, `db_subnet_group_arn`, `vpc_id`, `subnet_ids`, `subnet_group_status`.
Actions: `get-info`, `list-subnet-groups`.

## Cluster parameter group

```yaml
graph-params:
  defines: aws-neptune/cluster-parameter-group
  region: us-east-1
  db_cluster_parameter_group_name: my-graph-params
  db_parameter_group_family: neptune1.4
  parameters:
    neptune_query_timeout: "60000"
    neptune_enable_audit_log: "1"
  permissions:
    cloud: [aws]
```

The family must match the cluster's engine version (`neptune1.4` for 1.4.x). Parameters that differ
are set on create and update; they take effect when the cluster's instances reboot. State:
`db_cluster_parameter_group_name`, `db_cluster_parameter_group_arn`, `db_parameter_group_family`.
Actions: `get-info`, `list-parameters`, `reset-parameters` (`parameter_names`, comma-separated;
all when left out).

Subnet and parameter groups carry the owner tag like clusters: one of the same name that someone
else made is refused unless the definition sets `adopt: true`, and is then used as it is (Monk
never changes its subnets or parameters, its tags, or deletes it). They can only be deleted once no
cluster uses them; Monk deletes a cluster that depends on them first.

`neptune-access-list` manages the rules for one port in the security group it is given; it has
nothing of its own to adopt.

## Costs

`costs` and `get-cost-estimate` price Neptune with the AWS Price List API (us-east-1 list prices
when it can't be reached), and usage with CloudWatch over the last 30 days:

- **Instance**: instance-hours of its class for a month (730 hours), at the Standard or
  I/O-Optimized rate of its cluster's storage. `db.serverless` is priced per NCU-hour at its average
  `ServerlessDatabaseCapacity`, or the cluster's minimum capacity before there is any.
- **Cluster**: storage (`VolumeBytesUsed`), I/O requests (`VolumeReadIOPs` + `VolumeWriteIOPs`;
  none for I/O-Optimized storage) and backups beyond the cluster's size
  (`TotalBackupStorageBilled`).

Not included: T3/T4g CPU credits beyond the baseline, data transfer, Neptune Analytics.

## IAM permissions

`rds:` Create/Describe/Modify/Delete of `DBCluster`, `DBInstance`, `DBSubnetGroup`,
`DBClusterParameterGroup`; `rds:DescribeDBClusterParameters`, `rds:ResetDBClusterParameterGroup`,
`rds:CreateDBClusterSnapshot`, `rds:DescribeDBClusterSnapshots`, `rds:StartDBCluster`,
`rds:StopDBCluster`, `rds:FailoverDBCluster`, `rds:RebootDBInstance`, `rds:AddTagsToResource`,
`rds:RemoveTagsFromResource`, `rds:ListTagsForResource`; `ec2:CreateSecurityGroup`,
`ec2:DeleteSecurityGroup`, `ec2:DescribeSecurityGroups`, `ec2:AuthorizeSecurityGroupIngress`,
`ec2:RevokeSecurityGroupIngress`, `ec2:DescribeVpcs`, `ec2:CreateTags`; for costs,
`pricing:GetProducts` and `cloudwatch:GetMetricStatistics`. Creating a cluster also needs
`iam:CreateServiceLinkedRole` the first time Neptune/RDS is used in an account.

## Connecting

Gremlin over WebSocket at `wss://<endpoint>:<port>/gremlin`, openCypher at
`https://<endpoint>:<port>/openCypher`, SPARQL at `https://<endpoint>:<port>/sparql`, from inside
the VPC. `example.yaml` shows a cluster, an instance, a client given the endpoints, and an access
list for the client's nodes.

## Testing

```bash
monk entity test src/aws-neptune                       # offline, against a fake API
monk entity test --explore src/aws-neptune             # with faults injected
(set -a; . <file with AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY>; set +a
 NEPTUNE_TEST_SUBNET_IDS=subnet-...,subnet-... monk entity test --record --run recorded src/aws-neptune)
NEPTUNE_TEST_SUBNET_IDS=subnet-...,subnet-... monk entity test --e2e -v src/aws-neptune
```

See `test/README.md`.
