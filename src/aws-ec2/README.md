# AWS EC2 networking entities

Networking primitives for composing AWS stacks, on the EC2 Query API with
the Monk cluster's AWS credentials:

> **AWS credentials:** every instance needs `permissions: {cloud: [aws]}`, as in the examples here. Monk 4 gives an entity only the cloud access its own instance grants, so without it the entity fails at its first AWS call (the error says it "may not use cloud"). Deploying with monk-agent, also put a `PROVIDER aws` line in your MANIFEST.

| Entity | What it does |
|---|---|
| `aws-ec2/vpc` | Creates a VPC (or uses someone else's by `vpc_id` with `adopt: true`), sets DNS support/hostnames and tags |
| `aws-ec2/subnet` | Creates a subnet in a VPC, sets public IP on launch and tags; reports its availability zone |
| `aws-ec2/security-group` | Creates a security group (or uses someone else's with `adopt: true`) and keeps its rules in line with the definition |
| `aws-ec2/internet-gateway` | Creates an internet gateway and attaches it to a VPC |
| `aws-ec2/route-table` | Creates a route table with routes to gateways, and makes subnets use it |

None of these resources is billed by AWS, so the package has no cost
actions.

## Behaviour

- Everything an entity makes is tagged `monk.io/owner` with the entity's
  path. Creates look for that tag first, and again after a create whose
  answer was lost, so a retried step never makes a second VPC, subnet,
  group, gateway or route table.
- Requests EC2 throttles (`RequestLimitExceeded`, 503) are sent again;
  requests that may have gone through are sent again unless they make a new
  resource. Deleting something already gone counts as done.
- Deletes retry `DependencyViolation` for up to 10 minutes, so a stack can be
  deleted in any order while what uses a resource goes.
- **Resources someone else made**: a security group named `group_name` in
  the VPC (or the one `group_id` names), or the VPC `vpc_id` names, that
  doesn't carry the entity's owner tag is refused, unless the definition sets
  `adopt: true`. Then it is used as it is (`state.existing: true`), and
  Monk never changes or deletes it. Before `adopt` existed, a `vpc_id` or
  `group_id` alone adopted; a stack deployed that way stays adopted, but a
  new one needs `adopt: true`. Subnets, internet gateways and route tables
  have no name to collide with: an entity only ever finds what it made
  itself.
- **Security group rules**: on create and update, inbound rules not in
  `ingress` are revoked and missing ones allowed. Outbound rules are synced
  the same way, except that the allow-all rule every new group has is
  always kept. IPv6 and prefix-list rules made elsewhere are left alone.
- **Route tables**: routes not in the definition (other than `local` and
  ones AWS propagates) are removed; subnets not listed are let go. A subnet
  that another route table has is moved over to this one.
- Tag keys with slashes (`kubernetes.io/role/elb`) work. Tags are added and
  changed, not removed.

## Example

```yaml
namespace: net-demo

vpc:
  defines: aws-ec2/vpc
  region: us-east-1
  cidr_block: 10.0.0.0/16
  enable_dns_support: true
  enable_dns_hostnames: true
  tags:
    Name: demo-vpc
  permissions:
    cloud: [aws]
  services:
    data:
      protocol: custom

public-a:
  defines: aws-ec2/subnet
  region: us-east-1
  vpc_id: <- connection-target("vpc") entity-state get-member("vpc_id")
  cidr_block: 10.0.1.0/24
  availability_zone: us-east-1a
  map_public_ip_on_launch: true
  permissions:
    cloud: [aws]
  services:
    data:
      protocol: custom
  connections:
    vpc:
      runnable: net-demo/vpc
      service: data

app-sg:
  defines: aws-ec2/security-group
  region: us-east-1
  vpc_id: <- connection-target("vpc") entity-state get-member("vpc_id")
  group_name: app-sg
  group_description: App security group
  ingress:
    - ip_protocol: tcp
      from_port: 5432
      to_port: 5432
      cidr_blocks: ["10.0.0.0/16"]
  permissions:
    cloud: [aws]
  connections:
    vpc:
      runnable: net-demo/vpc
      service: data
```

`example.yaml` adds an internet gateway and a public route table;
`test/e2e/network.yaml` is a full public network; `aws-eks/example.yaml`
builds a VPC for EKS from these entities.

## State fields for composition

| Entity | Fields |
|---|---|
| vpc | `vpc_id`, `cidr_block`, `state` |
| subnet | `subnet_id`, `cidr_block`, `availability_zone`, `state` |
| security-group | `group_id`, `group_name` |
| internet-gateway | `internet_gateway_id`, `vpc_id` |
| route-table | `route_table_id`, `associations` |

## Testing

```bash
monk entity test src/aws-ec2            # offline tests (fake EC2 and a recorded run)
monk entity test --explore src/aws-ec2  # with faults injected

# Record the live run again (creates and deletes a VPC, subnet, security
# group, internet gateway and route table in us-east-1; all free):
(set -a; . <file with AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY>; set +a;
 monk entity test --record --run recorded src/aws-ec2)

# End to end on a Monk cluster with AWS credentials:
monk entity test --e2e src/aws-ec2
```

After recording, replace the AWS account ID in `test/recordings/` with
`123456789012`.
