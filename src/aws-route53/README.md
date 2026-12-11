# AWS Route 53

Monk entities for managing Amazon Route 53 DNS resources.

> **AWS credentials:** every instance needs `permissions: {cloud: [aws]}`, as in the examples here. Monk 4 gives an entity only the cloud access its own instance grants, so without it the entity fails at its first AWS call (the error says it "may not use cloud"). Deploying with monk-agent, also put a `PROVIDER aws` line in your MANIFEST.

## Entities

| Entity | Description |
|--------|-------------|
| `aws-route53/hosted-zone` | Manages DNS hosted zones (public and private) |
| `aws-route53/record` | Manages DNS record sets within a hosted zone |
| `aws-route53/health-check` | Manages endpoint health checks for DNS failover |

## Prerequisites

- AWS Account with Route 53 access
- AWS credentials configured via `monk cluster provider add -p aws`

Route 53 is a global service: requests go to `https://route53.amazonaws.com`,
signed for us-east-1. The `region` field is accepted for compatibility but
has no effect.

## Required Permissions

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": [
        "route53:CreateHostedZone",
        "route53:GetHostedZone",
        "route53:ListHostedZonesByName",
        "route53:UpdateHostedZoneComment",
        "route53:DeleteHostedZone",
        "route53:ChangeResourceRecordSets",
        "route53:ListResourceRecordSets",
        "route53:GetChange",
        "route53:CreateHealthCheck",
        "route53:ListHealthChecks",
        "route53:GetHealthCheck",
        "route53:UpdateHealthCheck",
        "route53:DeleteHealthCheck",
        "route53:GetHealthCheckStatus",
        "route53:GetHealthCheckLastFailureReason",
        "route53:ChangeTagsForResource",
        "route53:ListTagsForResource",
        "pricing:GetProducts",
        "cloudwatch:GetMetricStatistics"
      ],
      "Resource": "*"
    }
  ]
}
```

Private hosted zones also need `ec2:DescribeVpcs` and
`route53:AssociateVPCWithHostedZone`.

## Hosted Zone Configuration

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `zone_name` | string | Yes | Domain name (e.g., example.com) |
| `is_private` | boolean | No | Whether this is a private hosted zone (default: false) |
| `vpc_id` | string | For private zones | VPC ID for private hosted zones |
| `vpc_region` | string | No | VPC region for private hosted zones (default: us-east-1) |
| `zone_comment` | string | No | Comment for the hosted zone |
| `tags` | map | No | Resource tags |
| `adopt` | boolean | No | Use a zone of this name and kind that someone else made, as it is: Monk never changes or deletes it. Without it, such a zone is refused |
| `region` | string | No | Ignored (Route 53 is global) |

State: `zone_id` (without the `/hostedzone/` prefix), `zone_name` (with a
trailing dot), `name_servers`, `record_set_count`, `existing`, `change_id`.
Wire `zone_id` into `aws-route53/record` or `aws-acm/certificate`
(`hosted_zone_id`) with `connection-target("zone") entity-state get-member("zone_id")`.

## Record Configuration

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `zone_id` | string | Yes | Hosted zone ID (with or without `/hostedzone/`) |
| `record_name` | string | Yes | Record name (FQDN; `*.example.com` for a wildcard) |
| `record_type` | string | Yes | Record type (A, AAAA, CNAME, MX, TXT, etc.) |
| `ttl` | number | No | TTL in seconds (default: 300, not used for alias records) |
| `record_values` | string[] | For non-alias records | Record values. TXT and SPF values are put in double quotes (and split into 255-character strings) unless they already start with `"` |
| `alias_dns_name` | string | No | Alias target DNS name |
| `alias_hosted_zone_id` | string | With `alias_dns_name` | Alias target hosted zone ID |
| `alias_evaluate_target_health` | boolean | No | Evaluate target health for alias |
| `weight` | number | No | Weight for weighted routing (0-255) |
| `set_identifier` | string | With any routing policy | Set identifier for routing policies |
| `failover` | string | No | Failover type: PRIMARY or SECONDARY |
| `latency_region` | string | No | Region for latency-based routing |
| `health_check_id` | string | No | Associated health check ID |
| `multi_value_answer` | boolean | No | Multi-value answer routing |
| `adopt` | boolean | No | Use a record set with this name, type and set identifier that is in the zone already, as it is: Monk never changes or deletes it. Without it, such a record set is refused, even if its values are the same |
| `region` | string | No | Ignored (Route 53 is global) |

## Health Check Configuration

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `check_type` | string | Yes | Check type (HTTP, HTTPS, TCP, HTTP_STR_MATCH, HTTPS_STR_MATCH) |
| `ip_address` | string | No | IP address to check (ip_address or fqdn required) |
| `fqdn` | string | No | Domain name to check |
| `port` | number | No | Port number (default: 80/443) |
| `resource_path` | string | No | URL path for HTTP/HTTPS checks |
| `search_string` | string | No | String to search for (STR_MATCH types) |
| `request_interval` | number | No | Check interval: 10 or 30 seconds (default: 30); fixed at creation |
| `failure_threshold` | number | No | Failures before unhealthy: 1-10 (default: 3) |
| `enable_sni` | boolean | No | Enable SNI for HTTPS (default: true) |
| `measure_latency` | boolean | No | Measure latency; fixed at creation |
| `check_regions` | string[] | No | Regions to check from (at least 3) |
| `endpoint_in_aws` | boolean | No | Whether the endpoint runs in AWS, for cost estimates (default: true for `*.amazonaws.com` and `*.cloudfront.net`) |
| `tags` | map | No | Resource tags |
| `region` | string | No | Ignored (Route 53 is global) |

## Behaviour

- **Readiness waits for INSYNC.** Zone creation and record writes are
  asynchronous in Route 53; the entities keep the change ID in
  `state.change_id` and are ready once `GetChange` reports `INSYNC`
  (usually under a minute).
- **Resources that exist already.** A zone with the same name (and the
  same public/private kind) that someone else made, or a record set with the
  same name, type and set identifier that is in the zone before the entity
  writes it, is refused: the create fails with an error that says
  `adopt: true`. A record set is refused even when its values are the same
  as the definition's, since Route 53 can't tag a record set to say who made
  it. With `adopt: true` it is used as it is (`state.existing: true`): an
  update leaves it alone (a record's values are not UPSERTed over it, a
  zone's comment and tags are not set), delete leaves it in place, and its
  costs count as 0. A zone this entity made is told apart by its caller
  reference; a record set by this entity's state. A record moved to a new
  name, type or set identifier is refused there the same way when someone
  else's record set is in the way.
- **Adopting a record you made by hand.** To take over a record set that
  is already in the zone, set `adopt: true`; Monk then reads it but never
  changes or deletes it. To have Monk manage it instead, delete it in Route
  53 (or let the entity create it under another name) and create the entity
  without `adopt`. Entities whose state already records a resource as
  adopted (from before `adopt` existed) keep it adopted.
- **Deleting a zone** this entity made deletes every record left in it except
  the SOA and apex NS records, then the zone.
- **No duplicates on retries.** Requests Route 53 throttles
  (`Throttling`, `PriorRequestNotComplete`) are retried. Record writes use
  UPSERT and are safe to resend. A zone create whose answer was lost is
  found again by name; a health check create is resent with the same caller
  reference (derived from the entity's path), which Route 53 answers with
  the check it already made.
- **Health checks** can't change `check_type`, `request_interval` or
  `measure_latency` in place; an update says so and keeps the rest.
  Route 53 lets a health check be deleted while a record still references
  it, so delete such records first.

## Actions

### Hosted Zone

| Action | Description |
|--------|-------------|
| `get-zone-info` | Display zone information and name servers |
| `list-records` | List all DNS records in the zone |
| `get-cost-estimate` | Show estimated monthly cost |
| `costs` | Output costs as JSON |

### Record

| Action | Description |
|--------|-------------|
| `get-record-info` | Display record details and the last change's status |
| `get-cost-estimate` | Show cost info (included in zone) |
| `costs` | Output costs as JSON (always 0) |

### Health Check

| Action | Description |
|--------|-------------|
| `get-status` | Show health check status from all regions |
| `get-last-failure-reason` | Show last failure reason |
| `get-cost-estimate` | Show estimated monthly cost |
| `costs` | Output costs as JSON |

## Costs

Prices come from the AWS Price List API (`AmazonRoute53`, by usage type),
with built-in prices from https://aws.amazon.com/route53/pricing/ when it
can't be read:

| Item | Price |
|------|-------|
| Hosted zone | $0.50/month for the first 25 in an account, $0.10 after (estimates use $0.50); not charged if deleted within 12 hours |
| Standard queries | $0.40 per million (first billion a month); queries for alias records to AWS resources are free |
| Health check, AWS endpoint | $0.50/month (the first 50 in an account are free) |
| Health check, other endpoint | $0.75/month |
| Optional features (HTTPS, string matching, 10-second interval, latency measurement) | $1.00 each/month for AWS endpoints, $2.00 for others |
| Records | No charge of their own |

The zone estimate adds the last 30 days' `DNSQueries` from CloudWatch (public
zones only) at the standard query price.

## Example

See `example.yaml`.

## Testing

```bash
monk entity test src/aws-route53            # offline tests (fake Route 53 and a recorded run)
monk entity test --explore src/aws-route53  # with faults injected

# Record the live run again (creates and deletes a zone, records and a health check):
(set -a; . <file with AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY>; set +a;
 monk entity test --record --run recorded src/aws-route53)

# End to end on a Monk cluster with AWS credentials:
monk entity test --e2e src/aws-route53
```
