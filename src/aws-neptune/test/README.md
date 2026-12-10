# aws-neptune tests

| File | What it is |
|------|------------|
| `neptune.test.ts` | Offline tests against the fake Neptune (RDS) and EC2 APIs in `fake-neptune.ts` |
| `recorded.test.ts` | A subnet group, parameter group, cluster, instance and access list against real AWS, replayed from `recordings/` |
| `faults.snap` | Fault exploration outcomes (`--explore --update`) |
| `graph.e2e.ts`, `e2e/graph.yaml` | End-to-end on a Monk cluster: a cluster and instance whose endpoints a container is given |
| `stack-template.yaml` | A stack to load and run by hand |

```bash
monk entity test src/aws-neptune
monk entity test --explore src/aws-neptune
(set -a; . <file with AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY>; set +a
 NEPTUNE_TEST_SUBNET_IDS=subnet-...,subnet-... monk entity test --record --run recorded src/aws-neptune)
NEPTUNE_TEST_SUBNET_IDS=subnet-...,subnet-... monk entity test --e2e -v src/aws-neptune
```

The recorded and end-to-end runs each create a real cluster and a `db.t4g.medium` instance: about
40 minutes and $0.10 each (Neptune has no free tier). `NEPTUNE_TEST_SUBNET_IDS` names two subnets in
different availability zones of one VPC; the default VPC's will do.

After recording, replace the account ID in `recordings/` with `123456789012`, and check that
nothing is left:

```bash
aws neptune describe-db-clusters --query 'DBClusters[].DBClusterIdentifier'
aws neptune describe-db-subnet-groups --query 'DBSubnetGroups[].DBSubnetGroupName'
aws neptune describe-db-cluster-parameter-groups --query 'DBClusterParameterGroups[].DBClusterParameterGroupName'
aws ec2 describe-security-groups --filters Name=group-name,Values='neptune-monk-entities-test-*'
```

By hand, with the cluster's AWS credentials (edit the subnet IDs first):

```bash
monk entity build -o /tmp/build src/aws-neptune && monk load /tmp/build/aws-neptune/MANIFEST
monk load src/aws-neptune/test/stack-template.yaml
monk run -l aws-neptune-test/stack
monk do aws-neptune-test/cluster/get-info
monk delete --force aws-neptune-test/stack
```
