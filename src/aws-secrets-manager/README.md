# AWS Secrets Manager Entity for Monk

Manages AWS Secrets Manager secrets whose values come from Monk secrets.
The value lives in a Monk secret (`secret_ref`); the entity copies it into
Secrets Manager, writes a new version whenever the Monk secret changes, and
schedules the secret for deletion when the entity is deleted. State holds
only a salted SHA-256 of the value, never the value itself.

## Entity

| Entity | Description |
|--------|-------------|
| `aws-secrets-manager/secret` | A secret in Secrets Manager, fed from a Monk secret |

## Authentication

Uses the AWS provider credentials of the Monk cluster
(`monk cluster provider add -p aws`). The credentials need
`secretsmanager:CreateSecret`, `DescribeSecret`, `PutSecretValue`,
`UpdateSecret`, `TagResource`, `UntagResource`, `DeleteSecret` and
`RestoreSecret`, plus `kms:Encrypt`/`kms:GenerateDataKey` on `kms_key_id` if
you set one.

## Configuration

| Property | Type | Required | Description |
|----------|------|----------|-------------|
| `region` | string | yes | AWS region, e.g. `us-east-1` |
| `name` | string | yes | Secret name, e.g. `prod/app/db-password` |
| `secret_ref` | string | yes | Monk secret that holds the value; list it in `permissions: secrets` |
| `generate_if_missing` | boolean | no | Generate a random value into `secret_ref` when it is empty (default `false`: fail instead) |
| `generated_length` | number | no | Length of a generated value (default `32`) |
| `kms_key_id` | string | no | KMS key ID, ARN or alias (default: `aws/secretsmanager`) |
| `secret_description` | string | no | Description shown in Secrets Manager |
| `tags` | map | no | Tags for the secret |
| `recovery_window_in_days` | number | no | 7 to 30 days before a deleted secret is gone for good (default `30`) |
| `force_delete` | boolean | no | Delete at once, with no recovery window |
| `adopt` | boolean | no | Take over a secret of this name that exists already (it is left in place on delete) |
| `estimated_monthly_api_calls` | number | no | For cost estimates |

## State

| Field | Description |
|-------|-------------|
| `arn` | Secret ARN |
| `name` | Secret name |
| `version_id` | Version this entity last wrote (labelled `AWSCURRENT`) |
| `value_hash` | Salted SHA-256 of the value last written |
| `existing` | The secret was adopted |

## Lifecycle

- **create**: reads the Monk secret (generating it if allowed), then
  `CreateSecret` with a `ClientRequestToken`. If the secret exists already
  it is refused unless `adopt: true`, except when it carries this entity's
  `monk.io/owner` tag: a create whose answer was lost, or a secret this
  entity scheduled for deletion, which is restored.
- **update**: runs on every `monk update` (the value is not part of the
  definition). Updates description, KMS key and tags, and writes a new
  version with `PutSecretValue` when the Monk secret's value changed.
- **delete**: `DeleteSecret` with `RecoveryWindowInDays`, or
  `ForceDeleteWithoutRecovery` when `force_delete` is set. Adopted secrets
  are left in place. A secret already gone or scheduled counts as deleted.
- **readiness**: the secret exists and is not scheduled for deletion.

To rotate the value, change the Monk secret and run `monk update`:

```bash
monk secrets add -g app-db-password='new-value'
monk update aws-secrets-manager-example/db-password
```

## Actions

| Action | Description |
|--------|-------------|
| `get-info` | Secret metadata (no value) |
| `get-cost-estimate` | Monthly cost breakdown |
| `costs` | Monthly cost as JSON for billing |

## Costs

$0.40 per secret per month plus $0.05 per 10,000 API calls (list prices).
New secrets have a 30-day free trial, which the estimate does not subtract.
Adopted secrets report 0 in `costs`.

## Example

See `example.yaml`.

```yaml
db-password:
  defines: aws-secrets-manager/secret
  region: us-east-1
  name: example/app/db-password
  secret_ref: app-db-password
  permissions:
    cloud: [aws]
    secrets: [app-db-password]
```

Wire the ARN into other entities with
`<- connection-target("db-password") entity-state get-member("arn")`.

## Testing

```bash
monk entity test src/aws-secrets-manager            # offline tests
monk entity test --explore src/aws-secrets-manager  # with faults injected
monk entity test --e2e --socket <monkd socket> src/aws-secrets-manager  # on a Monk cluster
```

The end-to-end tests (`test/*.e2e.ts`, with the monk YAML they run in
`test/e2e/`) create secrets from a generated and from a set Monk secret,
write a new version when the value changes, check what an app wired to a
secret gets, on a Monk cluster with an AWS provider, and delete it
when they end. `test/stack-template.yaml` is an example stack to load and
run by hand.
