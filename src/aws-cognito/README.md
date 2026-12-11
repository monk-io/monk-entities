# AWS Cognito entities

Monk entities for Amazon Cognito: user pools with Lambda triggers, user groups,
app clients (public and machine-to-machine), OAuth resource servers, hosted UI
domains, identity providers and identity pools.

> **AWS credentials:** every instance needs `permissions: {cloud: [aws]}`, as in the examples here. Monk 4 gives an entity only the cloud access its own instance grants, so without it the entity fails at its first AWS call (the error says it "may not use cloud"). Deploying with monk-agent, also put a `PROVIDER aws` line in your MANIFEST.

| Entity | Manages |
|---|---|
| `aws-cognito/user-pool` | User pool, including Lambda triggers (`lambda_config`) |
| `aws-cognito/user-pool-client` | App client; a generated client secret is written to a Monk secret |
| `aws-cognito/user-group` | Group of users (e.g. `admin`), listed in tokens' `cognito:groups` claim |
| `aws-cognito/resource-server` | OAuth resource server and its custom scopes |
| `aws-cognito/user-pool-domain` | Hosted UI / OAuth domain (Cognito prefix or custom domain) |
| `aws-cognito/identity-provider` | Social, SAML or OIDC identity provider of a user pool |
| `aws-cognito/identity-pool` | Identity pool for temporary AWS credentials |

All entities authenticate with the cluster's AWS provider
(`monk cluster provider add -p aws`) and take a `region`.

### Resources that exist already

A resource with the same name (user pool name, identity pool name, client name in the
pool, group name, resource server identifier, domain, identity provider name) that this
entity didn't make is **refused**, unless the definition sets `adopt: true`. Then it is
used as it is: the entity reports it in its state with `existing: true`, never changes or
deletes it, and its costs are reported as 0.

How an entity tells its own resource (one whose create answer was lost) from someone
else's:

- User pools and identity pools are created with the tag `monk.io/owner` set to the
  entity's path; one of the same name carrying it is the entity's own.
- Clients, groups, resource servers, domains and identity providers can't be tagged, so
  one found before the create is someone else's; only one the entity's state records (or
  one its create made in the same step, whose answer was lost) is its own. A group's
  description could have held a marker, but it is the definition's `group_description`.

Actions that work on what is inside a resource still work on an adopted one: on an
adopted user pool, `create-user`, `set-user-password` and `list-users` add, change and
list its users (not the pool's settings); on an adopted group, `add-user` and
`remove-user` change its members. They run only when asked for, and change the users,
not the pool or group, so adopting a pool to manage its users is allowed.

See `example.yaml` for a complete serverless setup.

## Outputs other entities use

| Entity | State field | Value |
|---|---|---|
| user-pool | `user_pool_id` | e.g. `us-east-1_AbCdEfGhI` |
| user-pool | `user_pool_arn` | pool ARN, for IAM policies and Lambda permissions |
| user-pool | `issuer_url` | `https://cognito-idp.<region>.amazonaws.com/<user_pool_id>` (JWT issuer) |
| user-pool | `jwks_uri` | `<issuer_url>/.well-known/jwks.json` |
| user-pool-client | `client_id` | app client ID |
| user-pool-client | `client_secret_ref` | name of the Monk secret holding the client secret (unset for public clients) |
| user-group | `group_name` | e.g. `admin`, as it appears in the `cognito:groups` claim |
| resource-server | `identifier`, `scope_identifiers` | e.g. `api`, `["api/read", "api/write"]` |

Wire them with `connection-target`:

```yaml
user_pool_id: <- connection-target("pool") entity-state get-member("user_pool_id")
```

## User pool

```yaml
user-pool:
  defines: aws-cognito/user-pool
  permissions:
    cloud: [aws]
  region: us-east-1
  pool_name: my-app-users
  username_attributes: [email]
  auto_verified_attributes: [email]
  password_policy:
    MinimumLength: 12
  lambda_config:
    custom_message: arn:aws:lambda:us-east-1:123456789012:function:custom-message
    pre_token_generation_config:
      lambda_arn: arn:aws:lambda:us-east-1:123456789012:function:pre-token
      lambda_version: V2_0
```

Settings: `pool_name`, `mfa_configuration`, `schema`, `password_policy`,
`admin_create_user_config`, `device_configuration`, `email_configuration`,
`sms_configuration`, `auto_verified_attributes`, `alias_attributes`,
`username_attributes`, `verification_message_template`, `account_recovery_setting`,
`username_configuration`, `user_pool_add_ons`, `user_attribute_update_settings`,
`lambda_config`, `tags`. `schema`, `alias_attributes`, `username_attributes` and
`username_configuration` are fixed when the pool is created.

On update the entity sends the whole configuration (Cognito's UpdateUserPool resets
anything it is not sent), so the pool always matches the definition; removing a
trigger from `lambda_config` removes it from the pool.

### Lambda triggers

`lambda_config` keys and the Cognito triggers they set:

| Key | Trigger |
|---|---|
| `pre_sign_up` | PreSignUp |
| `custom_message` | CustomMessage |
| `post_confirmation` | PostConfirmation |
| `pre_authentication` | PreAuthentication |
| `post_authentication` | PostAuthentication |
| `define_auth_challenge` | DefineAuthChallenge |
| `create_auth_challenge` | CreateAuthChallenge |
| `verify_auth_challenge_response` | VerifyAuthChallengeResponse |
| `pre_token_generation` | PreTokenGeneration (V1_0 events) |
| `pre_token_generation_config` | PreTokenGenerationConfig: `{ lambda_arn, lambda_version: V1_0 \| V2_0 \| V3_0 }` |
| `user_migration` | UserMigration |
| `custom_sms_sender` | CustomSMSSender: `{ lambda_arn, lambda_version: V1_0 }` (needs `kms_key_id`) |
| `custom_email_sender` | CustomEmailSender: `{ lambda_arn, lambda_version: V1_0 }` (needs `kms_key_id`) |
| `kms_key_id` | KMSKeyID |

**Cognito also needs permission to invoke each function.** Setting a trigger does
not grant it; without it sign-ups and sign-ins that fire the trigger fail. Add a
resource-based permission on the function for principal `cognito-idp.amazonaws.com`,
scoped to the pool's ARN, e.g. with an `aws-lambda/permission` entity:

```yaml
custom-message-permission:
  defines: aws-lambda/permission
  permissions:
    cloud: [aws]
  region: us-east-1
  function_name: my-app-custom-message
  statement_id: cognito-custom-message
  action: lambda:InvokeFunction
  principal: cognito-idp.amazonaws.com
  source_arn: <- connection-target("pool") entity-state get-member("user_pool_arn")
  connections:
    pool:
      runnable: my-app/user-pool
      service: default
```

## User group

```yaml
admins:
  defines: aws-cognito/user-group
  permissions:
    cloud: [aws]
  region: us-east-1
  user_pool_id: <- connection-target("pool") entity-state get-member("user_pool_id")
  group_name: admin
  group_description: May manage customers
  precedence: 0
```

The groups a user is in are listed in the `cognito:groups` claim of their ID
and access tokens; an HTTP API's JWT authorizer passes it to the function
(as `"[admin staff]"`), which can let only some groups through. `role_arn`
gives the group's members an IAM role through an identity pool. `group_name`
cannot be changed after creation; the rest can.

Users are put in a group with its `add-user` action and taken out with
`remove-user`. Make them with the user pool's `create-user`; with
`password_secret` (the name of a Monk secret the pool is permitted to read)
the user gets that password and is confirmed, ready to sign in:

```bash
monk secrets add --global alice-password     # asks for the value
monk do my-app/user-pool/create-user username=alice message_action=SUPPRESS password_secret=alice-password
monk do my-app/admins/add-user username=alice
```

## Resource server

```yaml
api-resource-server:
  defines: aws-cognito/resource-server
  permissions:
    cloud: [aws]
  region: us-east-1
  user_pool_id: <- connection-target("pool") entity-state get-member("user_pool_id")
  identifier: api
  name: My App API
  scopes:
    - scope_name: read
      scope_description: Read access to the API
```

Clients request the scopes as `<identifier>/<scope_name>` (here `api/read`).
`identifier` cannot be changed after creation; `name` and `scopes` can.

## User pool client

Public web client (no secret):

```yaml
web-client:
  defines: aws-cognito/user-pool-client
  permissions:
    cloud: [aws]
  region: us-east-1
  user_pool_id: <- connection-target("pool") entity-state get-member("user_pool_id")
  client_name: my-app-web
  generate_secret: false
  explicit_auth_flows: [ALLOW_USER_SRP_AUTH, ALLOW_REFRESH_TOKEN_AUTH]
  allowed_oauth_flows: [code]
  allowed_oauth_scopes: [openid, email]
  supported_identity_providers: [COGNITO]
  callback_urls: [https://app.example.com/callback]
```

Machine-to-machine client (client_credentials):

```yaml
m2m-client:
  defines: aws-cognito/user-pool-client
  permissions:
    cloud: [aws]
  region: us-east-1
  user_pool_id: <- connection-target("pool") entity-state get-member("user_pool_id")
  client_name: my-app-m2m
  generate_secret: true
  client_secret_ref: my-app-m2m-client-secret
  allowed_oauth_flows: [client_credentials]
  allowed_oauth_scopes: [api/read]
  allowed_oauth_flows_user_pool_client: true
  depends:
    wait-for:
      runnables: [my-app/api-resource-server]
```

- With `generate_secret: true` the client secret is written to the Monk secret
  named by `client_secret_ref` (default `<client_name>-client-secret`). State holds
  only that name (`client_secret_ref`), never the secret. Readiness checks write it
  again if it was removed. Deleting the client removes the secret.
- Read it in another runnable with `permitted-secrets` and `<- secret("my-app-m2m-client-secret")`.
- `client_credentials` cannot be combined with `code`/`implicit`, needs
  `generate_secret: true` and at least one scope; the custom scopes must exist
  (depend on the resource server). The token endpoint is on the pool's domain
  (`aws-cognito/user-pool-domain`).
- `allowed_oauth_flows_user_pool_client` defaults to true when `allowed_oauth_flows` is set.
- `generate_secret` and `user_pool_id` cannot be changed after creation.

## Actions

| Entity | Actions |
|---|---|
| user-pool | `get-cost-estimate`, `costs`, `get-pool-info`, `list-users` (`limit`, `pagination_token`), `create-user` (`username`, `message_action`, `temporary_password`, `user_attributes`, `password_secret`), `set-user-password` (`username`, `password_secret`) |
| user-group | `add-user` (`username`), `remove-user` (`username`), `list-users` |
| user-pool-client | `get-cost-estimate`, `costs`, `get-client-info`, `get-oauth-config`, `test-auth-config` |
| resource-server | `get-resource-server` |
| user-pool-domain | `get-domain-info`, `get-hosted-ui-url`, `debug-domain`, `test-domain-access` |
| identity-provider | `get-provider-info`, `test-provider-config`, `list-providers` |
| identity-pool | `get-pool-info`, `get-credentials-for-identity`, `get-identity-id` |

## IAM permissions

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": [
        "cognito-idp:CreateUserPool", "cognito-idp:DescribeUserPool", "cognito-idp:UpdateUserPool",
        "cognito-idp:DeleteUserPool", "cognito-idp:ListUserPools",
        "cognito-idp:CreateUserPoolClient", "cognito-idp:DescribeUserPoolClient",
        "cognito-idp:UpdateUserPoolClient", "cognito-idp:DeleteUserPoolClient", "cognito-idp:ListUserPoolClients",
        "cognito-idp:CreateResourceServer", "cognito-idp:DescribeResourceServer",
        "cognito-idp:UpdateResourceServer", "cognito-idp:DeleteResourceServer",
        "cognito-idp:CreateUserPoolDomain", "cognito-idp:DescribeUserPoolDomain",
        "cognito-idp:UpdateUserPoolDomain", "cognito-idp:DeleteUserPoolDomain",
        "cognito-idp:CreateIdentityProvider", "cognito-idp:DescribeIdentityProvider",
        "cognito-idp:UpdateIdentityProvider", "cognito-idp:DeleteIdentityProvider", "cognito-idp:ListIdentityProviders",
        "cognito-idp:CreateGroup", "cognito-idp:GetGroup", "cognito-idp:UpdateGroup", "cognito-idp:DeleteGroup",
        "cognito-idp:AdminCreateUser", "cognito-idp:AdminGetUser", "cognito-idp:AdminSetUserPassword", "cognito-idp:ListUsers",
        "cognito-idp:AdminAddUserToGroup", "cognito-idp:AdminRemoveUserFromGroup", "cognito-idp:ListUsersInGroup",
        "cognito-identity:*",
        "pricing:GetProducts"
      ],
      "Resource": "*"
    }
  ]
}
```

Adding the trigger invoke permission (`aws-lambda/permission`) needs
`lambda:AddPermission` and `lambda:RemovePermission` on the function.

## Errors and retries

Requests are retried when Cognito throttles (`TooManyRequestsException`, 429, 503)
and, for reads, updates and deletes, on timeouts and 5xx. Creates are never sent
twice: after a create whose outcome is unknown the entity looks the resource up by
name (or identifier) before giving up. Deleting something already gone counts as
done.

## Testing

Offline tests (fake Cognito API, no AWS account needed):

```bash
monk entity check src/aws-cognito
monk entity test src/aws-cognito
monk entity test --explore src/aws-cognito   # with faults injected; outcomes in test/faults.snap
```

`test/adoption.test.ts` holds the adoption rule's tests for every entity that finds
existing resources (refused without `adopt: true`, read-only with it, its own after a
lost create answer).

End-to-end tests on a Monk cluster with the AWS provider (`test/*.e2e.ts`,
running the monk YAML in `test/e2e/`): a user pool with a resource server, a
public web client, a client_credentials client whose secret goes to a Monk
secret, a domain and a container that gets a token from it; a pool with a
PreSignUp Lambda trigger; and a serverless customers API (`serverless.e2e.ts`):
an admin group, users and an M2M client calling an HTTP API with a Cognito
JWT authorizer, in front of two Lambda functions running the TypeScript
handler in `test/serverless/` (one zip, one container image), with DynamoDB
tables for customers and idempotency keys. The trigger and serverless tests
use aws-iam, aws-lambda, aws-api-gateway and aws-dynamo-db entities from the
catalog; the serverless test needs its code stored and its image pushed first
(see the top of `serverless.e2e.ts`):

```bash
monk entity test --e2e src/aws-cognito
```

To try every entity by hand, `test/stack-template.yaml` has instructions at the top.

## Cost

The billable entities have `get-cost-estimate` (readable breakdown) and `costs`
(JSON for Monk billing) actions:

- **user-pool**: monthly active users (MAUs) at the pool's feature plan
  (`UserPoolTier` from DescribeUserPool: LITE, ESSENTIALS or PLUS).
  - Lite and Essentials: 10,000 free MAUs. Lite is tiered ($0.0055, $0.0046,
    $0.00325, $0.0025 in us-east-1). Essentials costs $0.015 per MAU and Plus
    $0.020 per MAU, with no free tier on Plus.
  - Lite pools created on or before 2024-11-22 keep the older 50,000 free MAUs.
  - Users signing in through SAML/OIDC (`estimated_monthly_federated_users`)
    are billed at $0.015 after 50 free on Lite. On Essentials and Plus they
    count as ordinary MAUs. They are counted on the pool only, never on
    `identity-provider`.
  - Advanced security (`user_pool_add_ons.AdvancedSecurityMode` AUDIT or
    ENFORCED) adds $0.05 per MAU (lower above 50,000) on Lite and Essentials;
    it is included in Plus.
  - MAUs come from `estimated_monthly_active_users`. Cognito reports no MAU
    figure, so without it all users in the pool (`EstimatedNumberOfUsers`)
    are counted, which is an upper bound.
  - The free tier is per AWS account, not per pool: with several pools in one
    account, set `apply_free_tier: false` on all but one.
- **user-pool-client** with `client_credentials`: no charge per client;
  $0.00225 per successful token request (lower above 250,000 and 5,000,000)
  from `estimated_monthly_token_requests`. No usage metric is read. Other
  clients cost nothing.
- **resource-server, user-pool-domain, identity-provider, identity-pool**:
  free; they have no cost actions.

Prices come from the AWS Price List API (service code `AmazonCognito`, filtered by
the entity's region), which needs `pricing:GetProducts`. When it cannot be read the
actions fall back to built-in us-east-1 prices from the public price list and
https://aws.amazon.com/cognito/pricing/ (read 2026-12-10), and say so. SMS (SNS)
and SES email are not included.
