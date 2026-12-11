# aws-eks

Amazon EKS clusters, made by Monk with its own AWS credentials, so the k8s
entities can use them straight away: no kubeconfig, no `aws eks
update-kubeconfig`. The AWS identity that creates a cluster is its admin,
and the k8s entities reach it as that identity with `eks_cluster` and
`eks_region`. A cluster can also write a kubeconfig to a Monk secret
(`kubeconfig_secret`) for k8s entities that take one; it holds no token.

> **AWS credentials:** every instance needs `permissions: {cloud: [aws]}`, as in the examples here. Monk 4 gives an entity only the cloud access its own instance grants, so without it the entity fails at its first AWS call (the error says it "may not use cloud"). Deploying with monk-agent, also put a `PROVIDER aws` line in your MANIFEST.

The package runs on Monk's TypeScript runtime (paserati); it is not built
with monkec.

## Entities

| Entity | What it does |
|---|---|
| `aws-eks/cluster` | The control plane. Ready when ACTIVE (10 to 15 minutes). Version upgrades and endpoint, network and logging changes are applied in place. `kubeconfig_secret` names a Monk secret to write a kubeconfig to. Actions: `status`, `get-cost-estimate`, `costs`. |
| `aws-eks/node-group` | A managed node group. Size, labels and version change in place. Actions: `status`, `get-cost-estimate`, `costs`. |
| `aws-eks/addon` | An EKS add-on, e.g. `aws-ebs-csi-driver` for volumes. `service_account_roles` gives its service accounts IAM roles through EKS Pod Identity (with the `eks-pod-identity-agent` add-on); pods on managed nodes can not reach the node role. An add-on someone else installed (vpc-cni, coredns and kube-proxy may come with the cluster) needs `adopt: true`, and is then left as it is. |
| `aws-eks/access-entry` | Lets an IAM user or role in with an EKS access policy, cluster-wide or for some namespaces. A principal that has an entry someone else made (the cluster creator's, say) needs `adopt: true`, and its entry is then left as it is: no policy is granted. |

## One stack, from VPC to app

`example.yaml` makes everything an app on EKS needs, from an empty account:

```
aws-ec2/vpc ─┬─ aws-ec2/internet-gateway ─┐
             ├─ aws-ec2/subnet (a, b) ────┴─ aws-ec2/route-table
aws-iam/iam-role (cluster, nodes)
aws-eks/cluster ── aws-eks/node-group ── aws-eks/addon (EBS CSI)
k8s/cluster, k8s/resource (gp3 StorageClass), k8s/deployment (LoadBalancer)
```

### Before you run it

- **AWS credentials on the Monk cluster.** Every resource is made with
  them, and the identity they belong to becomes the EKS cluster's admin.
  Add them in the Monk dashboard or with `monk cluster provider add -p AWS`.
- **The packages the stack uses, loaded.** From a checkout of this
  repository, build them and load each one:

  ```bash
  monk entity build -o dist src/monkec src/aws-ec2 src/aws-iam src/aws-eks src/k8s
  for p in monkec aws-ec2 aws-iam aws-eks k8s; do monk load dist/$p/MANIFEST; done
  ```

- **A Monk recent enough for the k8s module and deletes that wait**
  (`checkDeleted`): the nightly, or a release after October 2026.

The example uses us-east-1, a cluster named `shop` and fixed IAM role
names, so one copy runs per AWS account; change them in `example.yaml` for
another.

### Run it

```bash
monk load src/aws-eks/example.yaml
monk run aws-eks-example/stack
```

The cluster takes 10 to 15 minutes, the nodes a few more. `monk delete
aws-eks-example/stack` removes it all again, each resource after the ones
that depend on it.

## How the entities behave

- **Creates are safe to retry.** Every create sends a `clientRequestToken`,
  so AWS carries it out once however often it is sent. Clusters, node
  groups, add-ons and access entries are tagged `monk.io/owner` with the
  entity's path: one whose create response was lost is recognised as the
  entity's own.
- **Someone else's resources are refused unless `adopt: true`.** A
  cluster, node group, add-on or access entry that exists and doesn't
  carry the entity's owner tag is refused. With `adopt: true` it is used
  as it is (`state.existing: true`): Monk never changes or deletes it,
  whatever the definition says, and its costs report 0. Before this, add-ons
  and access entries that were there already were taken over and changed;
  ones recorded that way (`state.adopted`) are now left as they are.
- **Updates converge.** EKS runs one update at a time. The entity starts
  the first change the cluster or node group needs, and its readiness
  check starts the next one when that is done. The entity is ready when
  everything matches its definition.
- **Deletes wait until AWS is done.** Each entity starts its delete and
  Monk then checks until the resource is gone, so one `monk delete` takes
  a stack down in order: node groups, then the cluster, then the VPC. EKS
  refuses to delete a cluster while it has node groups; the cluster's
  delete is retried until they are gone. Anything that can't be deleted in
  time is kept and reported; run `monk delete` again later, or `monk delete --forget` to stop tracking it.
  A cluster with `logging` leaves its CloudWatch log group
  (`/aws/eks/<name>/cluster`) behind: AWS does not delete it with the
  cluster.
- **Versions are strings.** Quote them (`version: "1.30"`); YAML reads
  1.30 as the number 1.3.
- **Tags and labels with slashes work.** Monk keeps a definition's maps as
  a tree, so `kubernetes.io/role/elb` comes back nested; the entities join
  it up again.

## Costs

- **Cluster**: the control plane's hourly price from the AWS Price List API
  ($0.10 an hour, about $73 a month), plus extended support ($0.50 an hour
  more) while the cluster's Kubernetes version is past standard support.
  Nodes, load balancers, volumes and logs are not included.
- **Node group**: the Linux on-demand price of its first instance type
  times the nodes it runs now, plus their root volumes priced as gp3.
  Spot nodes are priced at on-demand rates.
- Without the Price List API, built-in us-east-1 prices of 2026-12-10 are
  used, and the estimate says so.

## Testing

```bash
monk entity test src/aws-eks             # offline tests (fakes and a recording)
monk entity test --explore src/aws-eks   # with faults injected; outcomes in test/faults.snap

# Record the live test again: a real cluster, deleted at the end (about 20 minutes)
set -a; . <file with AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY>; set +a
EKS_ROLE_ARN=... EKS_VIEWER_ARN=... EKS_SUBNETS=subnet-...,subnet-... \
  monk entity test --record --run recorded src/aws-eks

# End-to-end on a Monk cluster with AWS credentials, with the k8s package loaded
monk entity build -o dist src/k8s && monk load dist/k8s/MANIFEST
EKS_ROLE_ARN=... EKS_SUBNET_A=subnet-... EKS_SUBNET_B=subnet-... monk entity test --e2e src/aws-eks
```

- `test/eks.test.ts`, `test/costs.test.ts` - against the fakes in `test/fake-eks.ts` and `test/fake-pricing.ts`
- `test/recorded.test.ts` - a cluster's life against real EKS, replayed from `test/recordings/`; the header says what it needs
- `test/cluster.e2e.ts` - `test/e2e/cluster.yaml` run on a cluster: an EKS cluster, its kubeconfig in a Monk secret, and a k8s namespace made with it
