# AWS Lambda Entity

This entity manages AWS Lambda functions using the AWS REST API. The Lambda code is stored in blobs and deployed using the built-in blob storage system.

> **AWS credentials:** every instance needs `permissions: {cloud: [aws]}`, as in the examples here. Monk 4 gives an entity only the cloud access its own instance grants, so without it the entity fails at its first AWS call (the error says it "may not use cloud"). Deploying with monk-agent, also put a `PROVIDER aws` line in your MANIFEST.

## Features

- **Function Lifecycle Management**: Create, update, and delete Lambda functions
- **Blob Integration**: Deploy Lambda code from blob storage with automatic ZIP conversion
- **Configuration Management**: Full support for Lambda configuration options
- **State Tracking**: Comprehensive state management and readiness checks
- **Custom Actions**: Invoke functions, update code, and view logs
- **Error Handling**: Robust error handling with detailed AWS API error messages
- **Type Safety**: Full TypeScript support with comprehensive interfaces

## Entity Types

### LambdaFunction (`aws-lambda/lambda-function`)

Manages individual AWS Lambda functions with their code, configuration, and lifecycle.

A function is created with the tag `monk.io/owner` set to the entity's path. A
function of the same name that is already there is this entity's if that tag
says so (an earlier create whose answer was lost). Otherwise it is someone
else's, and is refused unless the definition sets `adopt: true`; then it is
used as it is (`existing: true`): its code and configuration are never
changed (`update` does nothing and `update-code` fails), it is never deleted,
and its costs are reported as 0. `invoke` and `get-logs` still work on it.

### Permission (`aws-lambda/permission`)

Adds one statement to a function's resource-based policy (`lambda:AddPermission`), so a
service such as Cognito (`cognito-idp.amazonaws.com`), API Gateway, S3 or EventBridge, or
another account, may invoke the function. The statement is removed on delete
(`lambda:RemovePermission`); readiness reads it back with `lambda:GetPolicy`.

| Field | Required | Description |
|-------|----------|-------------|
| `region` | yes | Region of the function |
| `function_name` | yes | Function name or ARN |
| `statement_id` | yes | Statement ID, unique within the function's policy |
| `principal` | yes | Service principal (e.g. `cognito-idp.amazonaws.com`) or account ID |
| `action` | no | Default `lambda:InvokeFunction` |
| `source_arn` | no | Only allow calls on behalf of this resource (e.g. the user pool ARN) |
| `source_account` | no | Only allow calls from resources in this account |
| `qualifier` | no | Version or alias |
| `principal_org_id` | no | Only allow principals in this AWS Organization |
| `adopt` | no | Use a statement with this ID that someone else added, as it is: Monk never changes or removes it. Without it, such a statement is refused |

A policy statement can't carry an owner tag, so a statement with the same ID
found before the create is someone else's: it is refused, or with
`adopt: true` used as it is and left in place on update and delete.
Changing the definition replaces the statement this entity added (Lambda
can't edit one in place); moving to a statement ID someone else uses is
refused the same way.

```yaml
cognito-pre-signup-permission:
  defines: aws-lambda/permission
  permissions:
    cloud: [aws]
  region: us-east-1
  function_name: <- connection-target("fn") entity-state get-member("function_name")
  statement_id: allow-cognito-pre-signup
  principal: cognito-idp.amazonaws.com
  source_arn: <- connection-target("pool") entity-state get-member("user_pool_arn")
  connections:
    fn:
      runnable: my-app/pre-signup-function
      service: function
    pool:
      runnable: my-app/user-pool
      service: user-pool
```

Action: `get-policy` prints the statement.

### Invocation (`aws-lambda/invocation`)

Invokes a function once with a JSON payload when it is created, and again only when its
definition changes (payload, function, qualifier, invocation type or `trigger`). Use it for
migrations, seeding and other one-off deploy steps. The result is kept in state:
`status_code`, `function_error`, `response_payload` (up to 32 KiB), `executed_version`,
`invoked_at`. Deleting it changes nothing in AWS.

| Field | Required | Description |
|-------|----------|-------------|
| `region` | yes | Region of the function |
| `function_name` | yes | Function name or ARN |
| `payload` | no | JSON event (default `{}`) |
| `qualifier` | no | Version or alias |
| `invocation_type` | no | `RequestResponse` (default) or `Event` |
| `fail_on_error` | no | A function error fails the deploy (default `true`) |
| `trigger` | no | Any value; changing it invokes again (e.g. the function's `code_sha256`) |
| `timeout_seconds` | no | How long to wait for the function (default 300) |

The invoke is never sent twice within a step: if a timeout or lost response leaves it
unknown whether the function ran, the step fails and the next reconcile invokes again, so
the handler should be idempotent. A function still being created (409) or throttled is
retried.

```yaml
run-migrations:
  defines: aws-lambda/invocation
  permissions:
    cloud: [aws]
  region: us-east-1
  function_name: <- connection-target("fn") entity-state get-member("function_name")
  payload: '{"action": "migrate"}'
  trigger: <- connection-target("fn") entity-state get-member("code_sha256")
  connections:
    fn:
      runnable: my-app/migrations-function
      service: function
  depends:
    wait-for:
      runnables:
        - my-app/migrations-function
      timeout: 300
```

Actions: `invoke` (invoke again now), `get-result` (print the last result).

## Usage

### Basic Function

```yaml
namespace: my-app

my-lambda:
  defines: aws-lambda/function
  permissions:
    cloud: [aws]
  region: us-east-1
  blob_name: my-lambda-code
  function_name: my-lambda-function
  runtime: nodejs20.x
  role: arn:aws:iam::123456789012:role/lambda-execution-role
  handler: index.handler
  description: "My Lambda function"
  timeout: 30
  memory_size: 256
```

### Advanced Configuration

```yaml
namespace: my-app

advanced-lambda:
  defines: aws-lambda/function
  permissions:
    cloud: [aws]
  region: us-west-2
  blob_name: advanced-lambda-code
  function_name: advanced-lambda-function
  runtime: python3.11
  role: arn:aws:iam::123456789012:role/lambda-execution-role
  handler: app.lambda_handler
  description: "Advanced Lambda with full configuration"
  timeout: 300
  memory_size: 1024
  environment:
    variables:
      ENV: production
      DEBUG: "false"
      DATABASE_URL: "postgresql://..."
  tracing_config:
    mode: Active
  tags:
    Environment: production
    Team: backend
  layers:
    - arn:aws:lambda:us-west-2:123456789012:layer:my-layer:1
  architectures:
    - arm64
  ephemeral_storage:
    size: 1024
  vpc_config:
    subnet_ids:
      - subnet-aaaa
      - subnet-bbbb
    security_group_ids:
      - sg-xxxx
  logging_config:
    log_format: JSON
    application_log_level: INFO
    system_log_level: WARN
```

### Container Image Function

```yaml
namespace: my-app

container-lambda:
  defines: aws-lambda/function
  permissions:
    cloud: [aws]
  region: eu-west-1
  image_uri: 123456789012.dkr.ecr.eu-west-1.amazonaws.com/my-lambda:latest
  function_name: container-lambda-function
  role: arn:aws:iam::123456789012:role/lambda-execution-role
  package_type: Image
  summary: "Lambda function deployed as container image"
  timeout: 60
  memory_size: 512
  image_config:
    entry_point:
      - "/lambda-entrypoint.sh"
    command:
      - "src/index.handler"
    working_directory: "/var/task"
  environment:
    variables:
      NODE_ENV: production
      LOG_LEVEL: info
  architectures:
    - x86_64
```

## Configuration

### Required Fields

#### For ZIP Package Deployments (default)
- `region`: AWS region for the Lambda function
- `blob_name`: Name of the blob containing the Lambda code (ZIP archive), or `zip_file`: the ZIP archive itself, base64-encoded (for small functions)
- `function_name`: Name of the Lambda function
- `runtime`: Lambda runtime (see supported runtimes below)
- `role`: IAM role ARN for Lambda execution
- `handler`: Function handler (e.g., `index.handler`)

#### For Container Image Deployments
- `region`: AWS region for the Lambda function
- `image_uri`: Container image URI (e.g., `123456789012.dkr.ecr.us-east-1.amazonaws.com/my-repo:latest`)
- `function_name`: Name of the Lambda function
- `role`: IAM role ARN for Lambda execution
- `package_type`: Must be set to `Image`

### Optional Fields

#### Common to Both Deployment Types
- `summary`: Function description
- `timeout`: Function timeout in seconds (1-900, default: 3)
- `memory_size`: Memory allocation in MB (128-10240, default: 128)
- `environment`: Environment variables configuration
- `dead_letter_config`: Dead letter queue configuration
- `kms_key_arn`: KMS key for encryption
- `tracing_config`: X-Ray tracing configuration
- `tags`: Function tags
- `layers`: Lambda layers ARNs
- `file_system_configs`: EFS file system configurations
- `code_signing_config_arn`: Code signing configuration
- `architectures`: Function architectures (x86_64, arm64)
- `ephemeral_storage`: Ephemeral storage configuration
- `snap_start`: SnapStart configuration
- `logging_config`: CloudWatch Logs configuration
- `publish`: Whether to publish a version (default: false)
- `adopt`: Use a function of this name that someone else made, as it is: Monk never changes its code or configuration, or deletes it. Without it, such a function is refused

#### Container Image Specific
- `image_config`: Container image configuration (entry_point, command, working_directory)

#### ZIP Package Specific
- `blob_name`: Name of the blob containing the Lambda code (required for ZIP unless `zip_file` is set)
- `zip_file`: Base64-encoded ZIP archive with the code, used instead of `blob_name` when set
- `runtime`: Lambda runtime (required for ZIP)
- `handler`: Function handler (required for ZIP)

## Supported Runtimes

### Node.js
- `nodejs18.x`
- `nodejs20.x`

### Python
- `python3.8`
- `python3.9`
- `python3.10`
- `python3.11`
- `python3.12`

### Java
- `java8`
- `java8.al2`
- `java11`
- `java17`
- `java21`

### .NET
- `dotnet6`
- `dotnet8`

### Go
- `go1.x`

### Ruby
- `ruby2.7`
- `ruby3.2`

### Custom
- `provided`
- `provided.al2`
- `provided.al2023`

## Actions

### invoke

Invokes the Lambda function with optional payload and invocation type.

```bash
monk do my-app/my-lambda/invoke payload='{"key": "value"}' invocation_type=RequestResponse
```

**Parameters:**
- `payload`: JSON payload to send as the event (default: "{}")
- `invocation_type` (or `invocationType`): RequestResponse, Event, or DryRun (default: RequestResponse)
- `qualifier`: version or alias to invoke

Prints the status code, executed version and the function's response. Fails if the
function returns an error (`X-Amz-Function-Error`).

### update-code

Updates the Lambda function code from the blob without changing configuration.
Fails on an adopted function.

```bash
monk do my-app/my-lambda update-code
```

### get-logs

Displays information about the CloudWatch Log Group for the function.

```bash
monk do my-app/my-lambda get-logs
```

## AWS Credentials

AWS credentials are automatically injected into the built-in `aws` module, so no manual credential configuration is required.

## Blob Storage

The Lambda code must be stored in a blob. The blob should contain a ZIP archive with your Lambda code.

### Creating a Blob

1. Create a ZIP archive of your Lambda code:
   ```bash
   zip -r my-lambda-code.zip index.js package.json node_modules/
   ```

2. Store it as a blob (implementation depends on your blob storage system):
   ```bash
   # Example - actual command may vary
   monk blob put my-lambda-code my-lambda-code.zip
   ```

### Supported Archive Formats

The entity uses the `blobs.zip()` function to convert blob content to ZIP format, so your blob can be in any format supported by the blob system (typically TAR archives that get converted to ZIP).

## State Management

The entity tracks the following state:

- `existing`: Someone else made the function and the definition adopts it (`adopt: true`)
- `function_name`: The function name
- `function_arn`: The function ARN
- `code_sha256`: SHA256 hash of the function code
- `last_modified`: Last modification timestamp
- `state`: Function state (Pending, Active, Inactive, Failed)
- `state_reason`: Reason for current state
- `runtime`: Function runtime
- `role`: Execution role ARN
- `handler`: Function handler
- `timeout`: Function timeout
- `memory_size`: Memory allocation
- `code_size`: Code package size
- `version`: Function version
- `last_update_status`: Last update status
- `revision_id`: Function revision ID

## Error Handling

The entity provides detailed error messages for common scenarios:

- **Invalid credentials**: Clear message about credential format
- **Function not found**: Handled gracefully during checks
- **Blob not found**: Error if the specified blob doesn't exist
- **AWS API errors**: Detailed error messages from AWS API responses
- **Validation errors**: Client-side validation for configuration parameters

## Readiness Checks

The entity implements comprehensive readiness checks:

- **Frequency**: Every 10 seconds
- **Initial Delay**: 5 seconds
- **Max Attempts**: 30 (5 minutes total)
- **Criteria**: Function state is "Active" and last update status is "Successful"

## Examples

### Simple Node.js Function

```yaml
namespace: hello-world

hello-lambda:
  defines: aws-lambda/function
  permissions:
    cloud: [aws]
  region: us-east-1
  blob_name: hello-world-code
  function_name: hello-world
  runtime: nodejs20.x
  role: arn:aws:iam::123456789012:role/lambda-role
  handler: index.handler
  timeout: 10
  memory_size: 128
```

### Python Function with Environment Variables

```yaml
namespace: data-processor

processor-lambda:
  defines: aws-lambda/function
  permissions:
    cloud: [aws]
  region: us-west-2
  blob_name: processor-code
  function_name: data-processor
  runtime: python3.11
  role: arn:aws:iam::123456789012:role/processor-role
  handler: app.process_data
  timeout: 120
  memory_size: 512
  environment:
    variables:
      S3_BUCKET: my-data-bucket
      DB_HOST: db.example.com
      LOG_LEVEL: INFO
  tags:
    Project: data-processing
    Environment: production
```

### Java Function with Layers

```yaml
namespace: api

api-lambda:
  defines: aws-lambda/function
  permissions:
    cloud: [aws]
  region: eu-central-1
  blob_name: api-code
  function_name: api-handler
  runtime: java21
  role: arn:aws:iam::123456789012:role/api-role
  handler: com.example.ApiHandler::handleRequest
  timeout: 30
  memory_size: 1024
  layers:
    - arn:aws:lambda:eu-central-1:123456789012:layer:aws-lambda-java-libs:2
    - arn:aws:lambda:eu-central-1:123456789012:layer:observability:1
  architectures:
    - arm64
  tracing_config:
    mode: Active
```

## Offline tests

`test/lambda.test.ts` covers the permission and invocation entities and the function's
`invoke` action, and `test/blob.test.ts` functions made from a blob (created with `t.blob`, as a
stack ships it; the code is uploaded again when the blob's content changes), both against a fake
Lambda API (`test/fake-lambda.ts`):

```bash
monk entity test src/aws-lambda
monk entity test --explore src/aws-lambda
```

`test/recorded.test.ts` runs a function made from a blob (and then from a changed blob), a
permission and invocations against the real Lambda API, and replays the recording in
`test/recordings/`; the comment at its top says how to record it again (it needs an execution
role, passed as `LAMBDA_ROLE_ARN`). `t.blob` needs a monk CLI with blob support in tests.

`update` uploads the code only when what it is made from changed (the blob's content hash,
`zip_file`, or `image_uri`, kept as `code_source` in state); configuration changes alone don't
upload it again. The `update-code` action always uploads it.

## End-to-end test

`test/function.e2e.ts` runs `test/e2e/function.yaml` on a Monk cluster: an execution role
(`aws-iam/iam-role`), a Node.js function whose code is a Monk blob, a permission and an
invocation; then it switches the function to another blob, updates the stack, and checks that the
new code was uploaded and the invocation ran again. The two code versions are blobs stored on the
cluster beforehand, and the aws-iam package must be loaded there too:

```bash
monk entity build -o /tmp/build src/aws-iam && monk load /tmp/build/aws-iam/MANIFEST
monk blobs store --name monk-entities-test-lambda-v1 src/aws-lambda/test/e2e/code-v1
monk blobs store --name monk-entities-test-lambda-v2 src/aws-lambda/test/e2e/code-v2
monk entity test --e2e src/aws-lambda
```

## Troubleshooting

### Common Issues

1. **Blob not found**: Ensure the blob exists and contains valid ZIP archive
2. **Invalid role**: Verify the IAM role exists and has necessary permissions
3. **Region mismatch**: Ensure the region matches your AWS setup
4. **Timeout errors**: Increase timeout for complex functions
5. **Memory errors**: Increase memory_size for memory-intensive functions

### Debug Tips

- Use `monk describe` to check entity state
- Check CloudWatch Logs for function execution logs
- Verify AWS credentials have necessary Lambda permissions
- Ensure blob contains valid Lambda deployment package

### Required AWS Permissions

The AWS credentials need the following Lambda permissions:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": [
        "lambda:CreateFunction",
        "lambda:GetFunction",
        "lambda:UpdateFunctionCode",
        "lambda:UpdateFunctionConfiguration",
        "lambda:DeleteFunction",
        "lambda:InvokeFunction",
        "lambda:AddPermission",
        "lambda:RemovePermission",
        "lambda:GetPolicy",
        "lambda:TagResource",
        "lambda:UntagResource"
      ],
      "Resource": "*"
    }
  ]
}
``` 

## Manual testing

`test/stack-template.yaml` is an example stack: an execution role, a function from the blob
`lambda-test-code` (stored by `test/MANIFEST`), a permission and an invocation.

```bash
monk load ./src/aws-lambda/test/MANIFEST
monk run -l aws-lambda-test/stack
monk do aws-lambda-test/lambda-function/invoke payload='{"name":"World"}'
monk delete --force aws-lambda-test/stack
```

To ship new code, change `test/lambda-test-code/`, load the MANIFEST again (it stores the blob
again) and run `monk update aws-lambda-test/stack`, or `monk do
aws-lambda-test/lambda-function/update-code`.

`test/lambda-go-test-code/` (a Go function for the `provided.al2023` runtime, built with
`GOOS=linux GOARCH=amd64 go build -tags lambda.norpc -o bootstrap main.go`) and
`test/lambda-container/` (a function shipped as a container image) are further examples to deploy
by hand.
