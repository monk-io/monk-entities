# AWS IAM Entities for Monk

Monk entities for AWS Identity and Access Management: customer managed
policies, roles and users (with an access key kept in Monk secrets).

> **AWS credentials:** every instance needs `permissions: {cloud: [aws]}`, as in the examples here. Monk 4 gives an entity only the cloud access its own instance grants, so without it the entity fails at its first AWS call (the error says it "may not use cloud"). Deploying with monk-agent, also put a `PROVIDER aws` line in your MANIFEST.

## Entities

| Entity | Purpose |
|--------|---------|
| `aws-iam/iam-policy` | A customer managed policy |
| `aws-iam/iam-role` | A role with a trust policy and attached managed policies |
| `aws-iam/iam-user` | A user with attached managed policies and, optionally, an access key |

## Authentication

The entities use the AWS credentials of the Monk cluster (`monk cluster
provider add -p aws`). IAM is global: every call goes to
`https://iam.amazonaws.com`, signed for `us-east-1`, whatever `region` says.
`iam-policy` also calls STS `GetCallerIdentity` once per create to learn the
account ID its ARN is built with.

The credentials need the IAM permissions for what the entities do, e.g.
`iam:CreateRole`, `iam:GetRole`, `iam:AttachRolePolicy`, `iam:TagRole`,
`iam:CreatePolicy`, `iam:CreatePolicyVersion`, `iam:CreateUser`,
`iam:CreateAccessKey`, and their delete, list and detach counterparts.

## Configuration

### iam-policy

| Field | Required | Description |
|-------|----------|-------------|
| `policy_name` | yes | Policy name |
| `policy_document` | yes | Policy document, as YAML or a JSON string |
| `path` | no | Path, `/` by default; fixed once the policy exists |
| `policy_description` | no | Description; fixed once the policy exists |
| `tags` | no | Tags |
| `adopt` | no | Use a policy of this name that someone else made, as it is: Monk never changes or deletes it. Without it, such a policy is refused |
| `region` | no | Not used by IAM; kept for compatibility |

### iam-role

| Field | Required | Description |
|-------|----------|-------------|
| `role_name` | yes | Role name |
| `assume_role_policy_document` | yes | Trust policy, as YAML or a JSON string |
| `path` | no | Path, `/` by default; fixed once the role exists |
| `role_description` | no | Description |
| `max_session_duration` | no | Longest session in seconds, 3600 to 43200 (3600 by default) |
| `attached_policies` | no | ARNs of managed policies to attach |
| `tags` | no | Tags |
| `adopt` | no | Use a role of this name that someone else made, as it is: Monk never changes or deletes it. Without it, such a role is refused |
| `region` | no | Not used by IAM; kept for compatibility |

### iam-user

| Field | Required | Description |
|-------|----------|-------------|
| `user_name` | yes | User name; characters IAM does not allow are dropped |
| `path` | no | Path, `/` by default; fixed once the user exists |
| `permissions_boundary` | no | ARN of a managed policy bounding the user's permissions; fixed once the user exists |
| `attached_policy_arns` | no | ARNs of managed policies to attach |
| `create_access_keys` | no | Make an access key and write it to Monk secrets |
| `access_key_id_secret_ref` | no | Monk secret for the key ID, `<user_name>-access-key-id` by default |
| `secret_access_key_secret_ref` | no | Monk secret for the secret key, `<user_name>-secret-access-key` by default |
| `tags` | no | Tags |
| `adopt` | no | Use a user of this name that someone else made, as it is: Monk never changes or deletes it, nor gives it policies or keys. Without it, such a user is refused |
| `region` | no | Printed by `get-credentials` only |

Policy documents may be given as YAML maps. Monk turns a map key with a
slash into nested maps; in a policy that only happens to condition keys
(`aws:PrincipalTag/team`), and the entities join those up again. To be
sure a document reaches IAM exactly as written, give it as a JSON string.

## State

| Entity | Fields |
|--------|--------|
| `iam-policy` | `policy_arn`, `policy_id`, `default_version_id`, `attachment_count`, `create_date`, `update_date`, `existing` |
| `iam-role` | `role_arn`, `role_id`, `create_date`, `existing` |
| `iam-user` | `user_arn`, `user_id`, `create_date`, `access_key_id`, `access_keys_created`, `attached_policies`, `existing` |

Other entities read `role_arn` and `policy_arn`, e.g.
`<- connection-target("role") entity-state get-member("role_arn")`.

The secret access key is never in state, output or logs: only in the Monk
secret `secret_access_key_secret_ref`. The access key ID, an identifier
that also shows in CloudTrail, is in state and in its own Monk secret.

## Lifecycle

Every resource an entity makes carries a `monk.io/owner` tag naming the
entity. A create that finds a role, policy or user of its name already:

- with its own owner tag (made by an earlier run whose answer was lost)
  takes it as its own;
- otherwise it is someone else's, and is refused unless the definition
  sets `adopt: true`; then it is used as it is (`existing: true`): its trust
  policy, document, tags, policies and access keys are not changed, and
  delete leaves it in place.

**iam-policy.** Update writes a new default version when the document
differs from the one in force (comparing JSON, not text), deleting the
oldest version first when IAM's limit of five is reached, and brings the
tags in line. Delete detaches the policy from every user, group and role,
deletes its other versions, then the policy.

**iam-role.** Update brings the trust policy, description, session length,
tags and attached policies in line with the definition (policies not
listed are detached). Delete detaches all managed policies, deletes the
inline ones, then the role; a role still held (by an instance profile, for
example) is tried again for up to ten minutes.

**iam-user.** Create attaches the policies and, with `create_access_keys`,
makes an access key and writes its ID and secret to the Monk secrets.
Update attaches what is listed and detaches what this entity attached and
no longer lists (policies attached by others stay); makes a key when one is
asked for and the one it made is gone or its secrets are missing; and
deletes the key when `create_access_keys` is turned off. A user this
entity made is taken to hold only keys it made: a key it has no record of
(left by a create whose answer was lost, whose secret nobody knows) is
deleted before a new one is made. Delete removes the user's access keys
and their Monk secrets, managed and inline policies, group memberships and
login profile, then the user.

**Eventual consistency.** IAM can take seconds to show what was just made
everywhere. Readiness is false, not an error, while a new role, policy or
user is not shown yet. Attaching a policy, or making a key for a user,
that IAM does not see yet is tried again for up to 30 seconds. Creates are
never sent again after an answer that may hide a success; the entity looks
for what it made instead.

## Actions

| Entity | Action | Description |
|--------|--------|-------------|
| `iam-policy` | `get-info` | The policy and its document in force |
| `iam-role` | `get-info` | The role, its trust policy, attached policies and tags |
| `iam-user` | `get-user-info` | The user, its policies and the names of its key's secrets |
| `iam-user` | `list-access-keys` | The user's access key IDs and their status |
| `iam-user` | `get-credentials` | Where the access key is kept and how to read it |
| `iam-user` | `create-access-keys` | Makes an access key if the user has none from this entity |
| `iam-user` | `regenerate-access-keys` | Makes a new key, writes it to the secrets, then deletes the old one |

```bash
monk do my-app/ci-user/regenerate-access-keys
```

## Costs

IAM is free: there are no charges for users, roles or policies. The
entities have no cost actions.

## Example

```yaml
namespace: my-app

read-policy:
  defines: aws-iam/iam-policy
  policy_name: my-app-read
  policy_document:
    Version: "2012-10-17"
    Statement:
      - Effect: Allow
        Action: [s3:GetObject]
        Resource: ["arn:aws:s3:::my-app-bucket/*"]
  services:
    policy:
      protocol: custom
  permissions:
    cloud: [aws]

lambda-role:
  defines: aws-iam/iam-role
  role_name: my-app-lambda
  assume_role_policy_document:
    Version: "2012-10-17"
    Statement:
      - Effect: Allow
        Principal: { Service: lambda.amazonaws.com }
        Action: sts:AssumeRole
  attached_policies:
    - arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole
    - <- connection-target("policy") entity-state get-member("policy_arn")
  connections:
    policy:
      runnable: my-app/read-policy
      service: policy
  depends:
    wait-for:
      runnables: [my-app/read-policy]
  permissions:
    cloud: [aws]

ci-user:
  defines: aws-iam/iam-user
  user_name: my-app-ci
  create_access_keys: true
  access_key_id_secret_ref: my-app-ci-key-id
  secret_access_key_secret_ref: my-app-ci-secret-key
  attached_policy_arns:
    - arn:aws:iam::aws:policy/ReadOnlyAccess
  permissions:
    cloud: [aws]
    secrets: [my-app-ci-key-id, my-app-ci-secret-key]
```

A container can then use the key:

```yaml
app:
  defines: runnable
  permissions:
    secrets: [my-app-ci-key-id, my-app-ci-secret-key]
  variables:
    key-id: { type: string, env: AWS_ACCESS_KEY_ID, value: <- secret("my-app-ci-key-id") }
    secret-key: { type: string, env: AWS_SECRET_ACCESS_KEY, value: <- secret("my-app-ci-secret-key") }
```

See `example.yaml`, `example-role.yaml` and `example-user.yaml` for more.

## Testing

```bash
monk entity test src/aws-iam              # offline tests, against a fake IAM and a recording
monk entity test --explore src/aws-iam    # with faults injected

# record the live run again (creates and deletes real IAM resources):
(set -a; . <file with AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY>; set +a
 monk entity test --record --run recorded src/aws-iam)

# end-to-end on a Monk cluster with AWS credentials:
monk entity test --e2e src/aws-iam
```

After recording, replace the account ID and the IAM IDs (`AIDA…`, `AROA…`,
`ANPA…`, `AKIA…`) in `test/recordings/` with placeholders, and blank the
`SecretAccessKey` in the `CreateAccessKey` answers: the recorder does not
scrub it from IAM's XML.

The end-to-end test (`test/iam.e2e.ts`, `test/e2e/iam.yaml`) makes a
policy, a role with it attached, and a user with an access key written to
Monk secrets; a container started with that key calls
`aws sts get-caller-identity` and must find itself to be that user.
