AWS API Gateway (HTTP API v2)

Provides an `api-gateway` entity to create HTTP APIs and route to Lambda via AWS Proxy integrations,
with optional JWT authorizers (e.g. Cognito) per route and CORS.

> **AWS credentials:** every instance needs `permissions: {cloud: [aws]}`, as in the examples here. Monk 4 gives an entity only the cloud access its own instance grants, so without it the entity fails at its first AWS call (the error says it "may not use cloud"). Deploying with monk-agent, also put a `PROVIDER aws` line in your MANIFEST.

Example entity:

```yaml
api-gateway:
  defines: aws-api-gateway/api-gateway
  permissions:
    cloud: [aws]
  region: us-east-1
  name: lambda-dynamo-api
  protocol_type: HTTP
  routes:
    - path: /users
      method: ANY
      integration:
        type: lambda
        function: <- connection-target("lambda") entity-state get-member("function_arn")
  services:
    api:
      protocol: custom
  connections:
    lambda:
      runnable: lambda-dynamo-example/lambda-dynamo-function
      service: function
  depends:
    wait-for:
      runnables:
        - lambda-dynamo-example/lambda-dynamo-function
      timeout: 60
```

## Configuration

| Field | Required | Description |
|-------|----------|-------------|
| `region` | yes | AWS region |
| `name` | yes | API name. An API with this name that someone else made is refused unless `adopt` is set |
| `protocol_type` | yes | `HTTP` or `WEBSOCKET` |
| `routes` | no | List of routes (see below) |
| `tags` | no | Tags for a new API |
| `authorizers` | no | JWT authorizers (HTTP only, see below) |
| `cors` | no | CORS configuration (HTTP only, see below) |
| `manage_lambda_permissions` | no | Allow API Gateway to invoke the routes' functions (default `true`) |
| `adopt` | no | Use an API of this name that someone else made, as it is: Monk never changes its routes, CORS, authorizers, stages or permissions, or deletes it. Without it, such an API is refused |

### Routes

| Field | Description |
|-------|-------------|
| `path` | Route path, e.g. `/orders` or `/orders/{id}` |
| `method` | HTTP method or `ANY` |
| `integration.type` | `lambda` |
| `integration.function` | Lambda function ARN (a function name is resolved to its ARN) |
| `authorizer` | Name of an entry in `authorizers`; the route then needs a valid JWT |
| `authorization_scopes` | Scopes the token must have one of (optional) |
| `authorization_type` | `NONE` keeps the route public even with `authorizer` set; `JWT` requires `authorizer` |

Routes without an authorizer are public. Changing a route's authorizer or scopes updates it in place.

### JWT authorizers

```yaml
authorizers:
  - name: cognito
    issuer: https://cognito-idp.us-east-1.amazonaws.com/us-east-1_AbCdEf123
    audience:            # e.g. Cognito app client IDs
      - web-client-id
      - mobile-client-id
    identity_source: $request.header.Authorization   # default
```

For Cognito the issuer is `https://cognito-idp.<region>.amazonaws.com/<user pool id>`. AWS reads the
issuer's `/.well-known/openid-configuration` when the authorizer is created, so the issuer must exist
(create the user pool first). Authorizers removed from the definition are deleted after the routes
using them are made public (their scopes are cleared too, as AWS requires).

### CORS

```yaml
cors:
  allow_origins: [https://app.example.com]
  allow_methods: [GET, POST, OPTIONS]
  allow_headers: [Authorization, Content-Type, Idempotency-Key]
  expose_headers: [X-Request-Id]
  max_age: 600
  allow_credentials: true
```

API Gateway then answers preflight requests itself. Removing `cors` from the definition removes the
API's CORS configuration (only if this entity set it).

### Lambda invoke permissions

For each function behind a route, the entity adds a statement to the function's resource policy
(`lambda:AddPermission`, statement ID `monk-apigw-<api id>`, principal `apigateway.amazonaws.com`,
source ARN `arn:aws:execute-api:<region>:<account>:<api id>/*/*`). A statement that is already there
counts as added. Statements for functions no longer used, and all of them when the API is deleted,
are removed. Set `manage_lambda_permissions: false` to manage them yourself (e.g. with
`aws-lambda/permission`).

State exports:
- api_id
- api_endpoint
- authorizers (name and authorizer_id of each)
- lambda_permissions

Actions: `sync-routes`, `list-routes` (shows each route's authorizer), `get-endpoint`,
`get-cost-estimate`, `costs`.

Required permissions for AWS key:
```
{
    "Version": "2012-10-17",
    "Statement": [
        {
            "Effect": "Allow",
            "Action": "apigateway:*",
            "Resource": "arn:aws:apigateway:*::/*"
        },
        {
            "Effect": "Allow",
            "Action": [
                "lambda:AddPermission",
                "lambda:RemovePermission",
                "lambda:GetFunction"
            ],
            "Resource": "*"
        }
    ]
}
```

Notes:
- Uses API Gateway v2 endpoints and Lambda proxy integrations (payload format v2.0).
- Creates `$default` stage with auto-deploy.
- New APIs are tagged `monk.io/owner` with the entity's path, so a retried create recognises its own API.
- An API of the same name without that tag is someone else's: it is refused, unless the definition sets
  `adopt: true`. An adopted API is used as it is (`existing: true`, its ID and endpoint in state): its
  routes, CORS, authorizers, stage and Lambda permissions are never touched, `update` does nothing,
  `sync-routes` fails, `delete` leaves it in place, and its costs are reported as 0.
- Deleting after a create that failed midway still deletes the API, found by name and owner tag.
- AWS stores CORS headers lowercased; they are compared without case.
- Offline tests: `monk entity test src/aws-api-gateway` (fakes in `test/fake-apigw.ts`). `test/recorded.test.ts`
  replays a recorded run against real AWS; the comment at its top says how to record it again.
- End-to-end: `test/http-api.e2e.ts` runs `test/e2e/http-api.yaml` on a Monk cluster (a role, a
  function, an HTTP API with a public route, a JWT route and CORS, and a container that calls the
  API over HTTPS); the comment at its top says what the cluster needs first. Then:
  `monk entity test --e2e src/aws-api-gateway`.
- `test/stack-template.yaml` (loaded with `monk load src/aws-api-gateway/test/MANIFEST`, which also
  stores `test/hello-code/` as a blob) is an example stack to run by hand; it needs the aws-iam and
  aws-lambda packages loaded.
