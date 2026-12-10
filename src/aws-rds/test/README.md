# aws-rds tests

## Offline

```bash
monk entity check src/aws-rds
monk entity test src/aws-rds
monk entity test --explore src/aws-rds              # faults injected, compared to faults.snap
monk entity test --explore --update src/aws-rds     # accept new outcomes (review them first)
```

- `instance.test.ts` — `rds-instance` against `fake-rds.ts` (RDS and EC2;
  instances take a few describes to come up, change and go, and a security
  group stays in use for a while after its instance): create with its own
  security group and a generated password, adoption (never modified,
  password never reset, never deleted), lost creates recognized by the
  `monk.io/owner` tag, updates that send only what differs, deletes and the
  security group cleanup, rules, snapshots, restore, costs.
- `subnet-group.test.ts` — `db-subnet-group` and `rds-access-list`.
- `recorded.test.ts` — the same against real AWS, replayed from
  `recordings/`.

## Recording against real AWS

`recorded.test.ts` creates a real db.t4g.micro PostgreSQL instance (20 GB
gp3, single-AZ, no backups) and deletes it: about 15 minutes and a few cents.

```bash
set -a; . <file with AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY>; set +a
RDS_TEST_SUBNETS=<three default-VPC subnet IDs in different AZs, comma-separated> \
  monk entity test --record --run recorded src/aws-rds
```

Then, in `recordings/`: replace the account ID with `123456789012`, and the
`MasterUserPassword` in the CreateDBInstance request body with `REDACTED`
(the recorder keeps request bodies and does not scrub them). Check nothing
is left:

```bash
aws rds describe-db-instances --query 'DBInstances[?starts_with(DBInstanceIdentifier, `monk-entities-test-`)]'
aws rds describe-db-subnet-groups --query 'DBSubnetGroups[?starts_with(DBSubnetGroupName, `monk-entities-test-`)]'
aws ec2 describe-security-groups --filters Name=group-name,Values='monk-entities-test-*'
```

## End to end on a Monk cluster

`rds.e2e.ts` runs `e2e/rds.yaml`: a publicly accessible PostgreSQL instance,
an `rds-access-list` opening its security group to the client's address, and
a `postgres:16-alpine` container that connects with the endpoint from the
instance's state and the password from the Monk secret and runs `select 1`.
It takes about 20 minutes. `RDS_E2E_CLIENT_CIDR` is the address the cluster's
containers reach the internet from:

```bash
RDS_E2E_CLIENT_CIDR=$(curl -s https://checkip.amazonaws.com)/32 \
  monk entity test --e2e -v src/aws-rds
monk entity test --e2e --socket <socket> src/aws-rds   # another cluster
```

## By hand

`stack-template.yaml` has a PostgreSQL and a MySQL instance and an access
list:

```bash
monk load dist/aws-rds/MANIFEST
monk load src/aws-rds/test/stack-template.yaml
monk run aws-rds-test/stack
monk do aws-rds-test/test-postgres-instance/get-connection-info
monk delete --force aws-rds-test/stack
```
