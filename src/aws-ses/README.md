# AWS SES

Amazon Simple Email Service identities and configuration sets, managed by Monk through the SES v2
API.

> **AWS credentials:** every instance needs `permissions: {cloud: [aws]}`, as in the examples here. Monk 4 gives an entity only the cloud access its own instance grants, so without it the entity fails at its first AWS call (the error says it "may not use cloud"). Deploying with monk-agent, also put a `PROVIDER aws` line in your MANIFEST.

| Entity | What it manages |
|--------|-----------------|
| `aws-ses/ses-email-identity` | An email address SES may send from, once its owner verifies it |
| `aws-ses/ses-domain-identity` | A domain SES may send from, with Easy DKIM and an optional MAIL FROM domain |
| `aws-ses/ses-configuration-set` | A configuration set: sending, reputation, delivery, tracking and suppression options |

All use the AWS credentials of the Monk cluster (`monk cluster provider add -p aws`); templates
need `permissions: { cloud: [aws] }`.

Common to all three:

- What Monk makes carries a `monk.io/owner` tag, so a create retried after a lost answer finds its
  own identity or set. Something SES already has without it is someone else's, and is refused
  unless the definition sets `adopt: true`; then it is used as it is (`existing: true`): read,
  never changed, left in place on delete, and its costs are 0.
- Every `monk update` compares with SES: what was deleted outside Monk is made again and settings
  that differ from the definition are set. A setting left out of the definition is left as SES has
  it.

## Email identity

```yaml
sender:
  defines: aws-ses/ses-email-identity
  region: us-east-1
  email_address: noreply@example.com
  configuration_set_name: transactional
  permissions:
    cloud: [aws]
```

| Field | Required | Description |
|-------|----------|-------------|
| `region` | yes | AWS region |
| `email_address` | yes | Address to verify and send from |
| `configuration_set_name` | no | Default configuration set of the identity |
| `estimated_monthly_messages` | no | Messages sent a month, for cost estimates |
| `adopt` | no | Use an identity of this name that someone else made, as it is: Monk never changes or deletes it. Without it, such an identity is refused |
| `dkim_signing_enabled` | no | Not used: an address is DKIM-signed by its domain's identity |

State: `email_address`, `verification_status`, `verified`, `dkim_status`, `dkim_tokens`,
`configuration_set_name`, `existing`.

Creating the identity makes SES email a verification link to the address. The identity is ready as
soon as SES has it: verification needs a person and may never come, so `verification_status` stays
`PENDING` until then and `verified` says whether it can send. SES marks an identity `FAILED` after
72 hours unverified; it is then not ready.

Actions:

| Action | Arguments | |
|--------|-----------|---|
| `get-verification-status` | | Verification, DKIM and configuration set |
| `send-test-email` | `to` (default: the address), `subject`, `body` | Send one email; needs a verified identity. Never resent after a failure that may have gone through |
| `get-dkim-tokens` | | DKIM records, when SES has any for the address |
| `get-cost-estimate` | | Monthly cost, explained |
| `costs` | | Monthly cost as JSON, for Monk's billing |

## Domain identity

```yaml
domain:
  defines: aws-ses/ses-domain-identity
  region: us-east-1
  domain_name: example.com
  mail_from_domain: mail.example.com
  mail_from_behavior_on_mx_failure: USE_DEFAULT_VALUE
  services:
    domain:
      protocol: custom
  permissions:
    cloud: [aws]
```

| Field | Required | Description |
|-------|----------|-------------|
| `region` | yes | AWS region |
| `domain_name` | yes | Domain to verify and send from |
| `dkim_signing_enabled` | no | DKIM signing; SES enables it on new domains, so leave out to keep that |
| `mail_from_domain` | no | Custom MAIL FROM domain, a subdomain of `domain_name` |
| `mail_from_behavior_on_mx_failure` | no | `USE_DEFAULT_VALUE` (default) or `REJECT_MESSAGE`; `UseDefaultValue` and `RejectMessage` work too |
| `configuration_set_name` | no | Default configuration set of the domain |
| `estimated_monthly_messages` | no | Messages sent a month, for cost estimates |
| `adopt` | no | Use an identity of this name that someone else made, as it is: Monk never changes or deletes it. Without it, such an identity is refused |

State: `domain_name`, `verification_status`, `verified`, `dkim_status`, `dkim_tokens`,
`dkim_records` (`name`, `record_type`, `value`), `dkim_zone_records` (the same as zone file lines),
`mail_from_domain`, `mail_from_domain_status`, `configuration_set_name`, `existing`.
`verification_token` is no longer set: SES verifies domains by their DKIM records.

SES verifies the domain once the three DKIM CNAME records are published in its DNS. The identity is
ready before that, with `verification_status: PENDING`; wire `dkim_records` or `dkim_zone_records`
to whatever publishes DNS records:

```yaml
dns-publisher:
  defines: runnable
  connections:
    domain:
      runnable: my-app/domain
      service: domain
  variables:
    dkim-records:
      env: DKIM_RECORDS
      value: <- connection-target("domain") entity-state get-member("dkim_zone_records")
      type: string
```

Actions: `get-verification-status`, `get-dns-records` (DKIM, SPF, DMARC and MAIL FROM records),
`send-test-email` (`to` required, `from` default `noreply@<domain>`, `subject`, `body`),
`get-cost-estimate`, `costs`.

## Configuration set

```yaml
transactional:
  defines: aws-ses/ses-configuration-set
  region: us-east-1
  configuration_set_name: transactional
  reputation_metrics_enabled: true
  tls_policy: REQUIRE
  suppression_list_reasons: [BOUNCE, COMPLAINT]
  services:
    config-set:
      protocol: custom
  permissions:
    cloud: [aws]
```

| Field | Required | Description |
|-------|----------|-------------|
| `region` | yes | AWS region |
| `configuration_set_name` | yes | 1-64 letters, digits, `_` and `-` |
| `reputation_metrics_enabled` | no | Bounce and complaint metrics in CloudWatch |
| `sending_enabled` | no | Sending through the set (default true) |
| `custom_redirect_domain` | no | Domain for open and click tracking links |
| `tls_policy` | no | `REQUIRE` or `OPTIONAL` |
| `suppression_list_reasons` | no | `BOUNCE`, `COMPLAINT`; `[]` for none, leave out for the account's setting |
| `estimated_monthly_messages` | no | Messages sent a month through the set, for cost estimates |
| `adopt` | no | Use a configuration set of this name that someone else made, as it is: Monk never changes or deletes it. Without it, such a configuration set is refused |

State: `configuration_set_name`, `sending_enabled`, `reputation_metrics_enabled`, `tls_policy`,
`existing`.

Actions: `get-info`, `enable-sending`, `disable-sending` (a definition with `sending_enabled` sets
it back on the next update), `get-cost-estimate`, `costs`.

## Costs

Identities and configuration sets cost nothing by themselves; SES bills each message sent ($0.10
per 1,000 recipients in us-east-1), and counts sending per account, not per identity or set. So
`get-cost-estimate` and `costs` price `estimated_monthly_messages` (one recipient each) at the
region's price from the AWS Price List API; without it the cost is $0. The estimate also shows the
account's sending of the last 24 hours, for reference. When the Price List API can't be reached,
us-east-1 list prices (December 2026) are used and the estimate says so. The free tier, attachments
($0.12/GB) and dedicated IPs (not managed here) are not included. Set `estimated_monthly_messages`
on one entity per sending stream, so the same messages aren't counted twice.

## Sandbox

New accounts are in the SES sandbox: they send only from verified identities, only to verified
addresses or the [mailbox simulator](https://docs.aws.amazon.com/ses/latest/dg/send-an-email-from-console.html)
(e.g. `success@simulator.amazonses.com`), 200 messages a day. Request production access in the SES
console.

## Testing

- Offline: `monk entity test src/aws-ses` runs `test/identity.test.ts` and
  `test/configuration-set.test.ts` against the fake SES in `test/fake-ses.ts`, and
  `test/recorded.test.ts` from recordings of real SES; `monk entity test --explore src/aws-ses`
  reruns them with faults injected (accepted outcomes in `test/faults.snap`). The comment at the top
  of `test/recorded.test.ts` says how to record again.
- End-to-end: `test/ses.e2e.ts` runs `test/e2e/ses.yaml` on a Monk cluster: a configuration set,
  an email and a domain identity given it by connections, and an app given the domain's DKIM
  records: `monk entity test --e2e src/aws-ses`.
- `test/stack-template.yaml` is an example stack to run by hand.
