# Amazon ECR Entity for Monk

Manages private container image repositories in Amazon Elastic Container
Registry (ECR): tag mutability, scan on push, lifecycle and repository
policies, and tags.

> **AWS credentials:** every instance needs `permissions: {cloud: [aws]}`, as in the examples here. Monk 4 gives an entity only the cloud access its own instance grants, so without it the entity fails at its first AWS call (the error says it "may not use cloud"). Deploying with monk-agent, also put a `PROVIDER aws` line in your MANIFEST.

> **Needs Monk 4.0.3 or later.** Monk 4.0.2 signs requests to ECR for the
> service `api.ecr`, and ECR only accepts `ecr`, so every call fails with
> `InvalidSignatureException: Credential should be scoped to correct
> service: 'ecr'`.

## Entity

| Entity | Description |
|--------|-------------|
| `aws-ecr/repository` | A private ECR repository |

## Authentication

Uses the AWS provider credentials of the Monk cluster
(`monk cluster provider add -p aws`). The credentials need
`ecr:CreateRepository`, `DescribeRepositories`, `DeleteRepository`,
`ListTagsForResource`, `TagResource`, `UntagResource`,
`PutImageTagMutability`, `PutImageScanningConfiguration`,
`GetLifecyclePolicy`, `PutLifecyclePolicy`, `DeleteLifecyclePolicy`,
`GetRepositoryPolicy`, `SetRepositoryPolicy`, `DeleteRepositoryPolicy` and
`DescribeImages`; `kms:CreateGrant`, `kms:DescribeKey` and
`kms:RetireGrant` for a KMS-encrypted repository; and
`pricing:GetProducts` for the cost actions.

## Configuration

| Property | Type | Required | Description |
|----------|------|----------|-------------|
| `region` | string | yes | AWS region, e.g. `us-east-1` |
| `repository_name` | string | yes | e.g. `my-app` or `team/my-app`: lowercase letters, digits, `.`, `_`, `-`, `/`. Fixed once created |
| `image_tag_mutability` | string | no | `MUTABLE` (default) or `IMMUTABLE` (a tag can't be pushed again) |
| `scan_on_push` | bool | no | Basic vulnerability scan of each pushed image (default false) |
| `encryption_type` | string | no | `AES256` (default) or `KMS`. Fixed once created |
| `kms_key` | string | no | KMS key ARN or ID with `KMS` (the `aws/ecr` key when left out). Fixed once created |
| `lifecycle_policy` | object or string | no | Lifecycle policy (`{"rules": [...]}`) as YAML or a JSON string. Left out: none |
| `repository_policy` | object or string | no | Repository policy as YAML or a JSON string. Left out: none |
| `tags` | map | no | Tags for the repository |
| `force_delete` | bool | no | Delete the repository's images with it (default false) |
| `docker_password_secret` | string | no | Monk secret `docker-login` writes the registry password to; removed with the entity |
| `adopt` | bool | no | Use a repository of this name that someone else made, as it is: Monk never changes or deletes it. Without it, such a repository is refused |

Changing `encryption_type` or `kms_key` after the repository exists fails
with an error: ECR can't change a repository's encryption. Delete the entity
and create it again.

Policies are compared by their content, so ECR reformatting a policy is not
a change. A policy taken out of the definition is removed from the
repository.

## State

| Field | Description |
|-------|-------------|
| `repository_name` | Repository name |
| `repository_uri` | `<account>.dkr.ecr.<region>.amazonaws.com/<name>`, to push to and pull from, e.g. a Lambda `image_uri` (with a tag) |
| `repository_arn` | Repository ARN, for IAM policies |
| `registry_id` | The account ID of the registry |
| `existing` | Someone else made the repository and the definition adopts it |
| `encryption_type`, `kms_key` | Encryption it was created with |
| `image_count` | Images, as last counted by `list-images` or a cost action |

## Lifecycle

- **create**: `CreateRepository` with a `monk.io/owner` tag holding the
  entity's path. Then the lifecycle and repository policies, if given. If
  the create's response is lost, the repository is looked up by name
  instead of created twice. A repository of that name that is already there
  is this entity's if its owner tag says so (an earlier create that failed
  partway), and is then brought to the definition. Otherwise it is someone
  else's, and is refused unless the definition sets `adopt: true`; then it
  is used as it is (`existing: true`), and never changed or deleted.
- **update**: runs on every `monk update`, so changes made outside Monk are
  put back: tag mutability, scan on push, the lifecycle and repository
  policies (put, replaced or deleted), and tags (the owner tag is kept). A
  repository deleted outside Monk is created again. An adopted repository
  is left as it is.
- **delete**: `DeleteRepository`. A repository that still holds images is
  not deleted: the delete fails, saying so, unless `force_delete` is set. A
  repository that is gone already counts as deleted. A repository with
  `existing: true` is left in place.

Throttling is retried. Calls that are safe to send again are retried after
timeouts and 5xx answers. `CreateRepository` is not: a lost create is
checked by looking the repository up.

## Pushing images without the AWS CLI

`docker-login` gets a password for the repository's registry from ECR and
writes it to a Monk secret; Docker then logs in with it, and pushes:

```bash
monk do my-app/repository/docker-login secret=registry-password
monk secrets get --global registry-password \
  | docker login --username AWS --password-stdin 123456789012.dkr.ecr.us-east-1.amazonaws.com
docker push 123456789012.dkr.ecr.us-east-1.amazonaws.com/my-app:v1
```

The password lasts 12 hours, as ECR passwords do; run the action again for
a new one. It is never printed or put in state.

## Actions

| Action | Description |
|--------|-------------|
| `docker-login` | Writes a registry password, valid 12 hours, to a Monk secret (`docker_password_secret`, or `secret=<name>`), and prints the `docker login` to use it with |
| `list-images` | Images with their tags, digests, sizes and push times |
| `get-cost-estimate` | Monthly storage cost from the images' sizes |
| `costs` | Monthly cost as JSON for billing |

### Costs

ECR charges for storage: the size of the images, per GB-month. The price
comes from the AWS Price List API (`AmazonECR`, usage type
`TimedStorage-ByteHrs` for the region). If the API can't be reached or has
no price for the region, the built-in $0.10 per GB-month (the Price List
price on 2026-12-10) is used, and the estimate says so. Image sizes are as
`DescribeImages` reports them (compressed). Layers that images share are
counted once per image, so the estimate can be more than ECR bills. Data
transfer is not included. `costs` reports 0 for a repository with
`existing: true`.

## Testing

```bash
monk entity test src/aws-ecr            # offline tests, against a fake ECR
monk entity test --explore src/aws-ecr  # with faults injected
monk entity test --e2e --socket <monkd socket> src/aws-ecr  # on a Monk cluster
```

The end-to-end test (`test/repository.e2e.ts`, running
`test/e2e/repository.yaml`) creates a repository with a lifecycle policy
and a policy letting Lambda pull. It wires an app to its URI, changes the
repository in place, and deletes it when it ends.

`test/recorded.pending.ts` is a test against the real ECR API. It is not
run until Monk can sign ECR requests (see above); its header says how to
turn it on and record it. `test/stack-template.yaml` is an example stack to
load and run by hand.
