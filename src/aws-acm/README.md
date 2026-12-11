# AWS Certificate Manager Entity for Monk

Requests public TLS certificates from AWS Certificate Manager (ACM),
validated by DNS. The certificate is ready once ACM has issued it.

> **AWS credentials:** every instance needs `permissions: {cloud: [aws]}`, as in the examples here. Monk 4 gives an entity only the cloud access its own instance grants, so without it the entity fails at its first AWS call (the error says it "may not use cloud"). Deploying with monk-agent, also put a `PROVIDER aws` line in your MANIFEST.

## Entity

| Entity | Description |
|--------|-------------|
| `aws-acm/certificate` | A public ACM certificate, with its DNS validation records |

## Authentication

Uses the AWS provider credentials of the Monk cluster
(`monk cluster provider add -p aws`). The credentials need
`acm:RequestCertificate`, `DescribeCertificate`, `ListCertificates`,
`ListTagsForCertificate`, `AddTagsToCertificate`,
`RemoveTagsFromCertificate` and `DeleteCertificate`, and, with
`hosted_zone_id`, `route53:ChangeResourceRecordSets` on that zone.

## Configuration

| Property | Type | Required | Description |
|----------|------|----------|-------------|
| `domain_name` | string | yes | Name the certificate is for, e.g. `example.com` or `*.example.com` |
| `subject_alternative_names` | string[] | no | Other names it covers |
| `region` | string | no | AWS region (default `us-east-1`, the region CloudFront takes certificates from) |
| `validation_method` | string | no | `DNS` (default) or `EMAIL` |
| `key_algorithm` | string | no | `RSA_2048` (default), `EC_prime256v1`, `EC_secp384r1`, ... |
| `hosted_zone_id` | string | no | Route 53 hosted zone to put the validation records in (`Z...` or `/hostedzone/Z...`) |
| `tags` | map | no | Tags for the certificate |

The names can't change once requested: ACM certificates are immutable. To
cover other names, delete the entity and create it again.

## State

| Field | Description |
|-------|-------------|
| `certificate_arn` | Certificate ARN, for CloudFront, load balancers, API Gateway |
| `status` | `PENDING_VALIDATION`, `ISSUED`, `FAILED`, ... |
| `validation_records` | DNS records ACM checks: `domain_name`, `name`, `record_type`, `value`, `validation_status` |
| `validation_record_name`, `validation_record_type`, `validation_record_value` | The record for `domain_name`, for wiring |
| `route53_zone_id`, `route53_records` | Records this entity put in Route 53 |
| `not_after` | Expiry time |
| `failure_reason` | Why it failed, if it did |

A name and its wildcard (`example.com`, `*.example.com`) are validated by
the same record, so it appears once.

## DNS validation with Route 53

Two ways, depending on where the domain's DNS is.

**The zone is in Route 53 (recommended).** Set `hosted_zone_id`, e.g. wired
from an `aws-route53/hosted-zone` entity. The certificate puts its
validation CNAMEs in the zone (`UPSERT`, TTL 300) as soon as ACM shows them,
and removes them after the certificate is deleted. If `hosted_zone_id`
changes, the records move to the new zone.

```yaml
site-cert:
  defines: aws-acm/certificate
  permissions:
    cloud: [aws]
  domain_name: example.com
  subject_alternative_names: ["*.example.com"]
  hosted_zone_id: <- connection-target("zone") entity-state get-member("zone_id")
  connections:
    zone:
      runnable: my-app/zone
      service: data
```

**DNS elsewhere.** Leave `hosted_zone_id` out. The records are in state
shortly after `create` and printed by `get-validation-records`; create them
in your DNS. To wire an `aws-route53/record` entity to them, read
`validation_record_name` and `validation_record_value` through a connection,
and do not make the record `wait-for` the certificate: the certificate is
ready only once the record exists, so that would wait forever. With several
names, add one record per entry in `validation_records`.

## Lifecycle

- **create**: `RequestCertificate` with an `IdempotencyToken` and a
  `monk.io/owner` tag. If the answer is lost, the certificate is found again
  by that tag rather than requested twice. Certificates someone else
  requested for the same domain are never used or changed: ACM takes any
  number of certificates for a domain, so this entity always has its own
  (there is no `adopt`). Waits a few seconds for ACM to
  publish the validation records, and puts them in Route 53 if
  `hosted_zone_id` is set.
- **readiness**: `DescribeCertificate` until `ISSUED`; a certificate that
  `FAILED`, timed out validating, or was revoked fails with the reason.
  Usually a few minutes; waits up to 30.
- **update**: tags, and the hosted zone of the records.
- **delete**: `DeleteCertificate` (fails, naming the users, while CloudFront
  or a load balancer uses it), then removes the Route 53 records it put.

## Actions

| Action | Description |
|--------|-------------|
| `get-validation-records` | The DNS records to create |
| `get-info` | Certificate details |
| `get-cost-estimate` | Monthly cost (public certificates are free) |
| `costs` | Monthly cost as JSON for billing (`0.00`) |

## Testing

```bash
monk entity test src/aws-acm            # offline tests
monk entity test --explore src/aws-acm  # with faults injected
monk entity test --e2e --socket <monkd socket> src/aws-acm  # on a Monk cluster
```

The end-to-end tests (`test/*.e2e.ts`, with the monk YAML they run in
`test/e2e/`) request a certificate for an unregistered name (so it stays
PENDING_VALIDATION), check its validation records and what an app wired to
it gets, retag it, on a Monk cluster with an AWS provider, and delete it
when they end. `test/stack-template.yaml` is an example stack to load and
run by hand.
