# AWS SQS

Monk entity for Amazon SQS queues: `aws-sqs/sqs-queue`, standard or FIFO.
It creates the queue, keeps its attributes and tags in line with the
definition, deletes it with the entity, and has actions to send, receive and
purge messages and to estimate costs.

> **AWS credentials:** every instance needs `permissions: {cloud: [aws]}`, as in the examples here. Monk 4 gives an entity only the cloud access its own instance grants, so without it the entity fails at its first AWS call (the error says it "may not use cloud"). Deploying with monk-agent, also put a `PROVIDER aws` line in your MANIFEST.

Requests go to the SQS JSON API (`X-Amz-Target: AmazonSQS.<Action>`), signed
with the cluster's AWS credentials (`monk cluster provider add -p aws`).

## Files

- `queue.ts` - the `sqs-queue` entity
- `sqs-base.ts` - the SQS JSON API client: errors carry the AWS error type and
  are retried with `monkec/resilience` where that is safe
- `common.ts` - attribute conversion, name checks, price bands

## Usage

```yaml
namespace: my-app

dlq:
  defines: aws-sqs/sqs-queue
  region: us-east-1
  queue_name: orders-dlq
  message_retention_period: 1209600   # 14 days
  permissions:
    cloud: [aws]
  services:
    queue:
      protocol: custom

orders:
  defines: aws-sqs/sqs-queue
  region: us-east-1
  queue_name: orders
  visibility_timeout: 60
  receive_message_wait_time_seconds: 20
  redrive_policy:
    dead_letter_target_arn: <- connection-target("dlq") entity-state get-member("queue_arn")
    max_receive_count: 3
  tags:
    team: shop
  permissions:
    cloud: [aws]
  connections:
    dlq:
      runnable: my-app/dlq
      service: queue
  depends:
    wait-for:
      runnables: [my-app/dlq]

jobs:
  defines: aws-sqs/sqs-queue
  region: us-east-1
  queue_name: jobs.fifo
  fifo_queue: true
  content_based_deduplication: true
  permissions:
    cloud: [aws]
```

More in `example.yaml`.

## Definition

| Field | | |
|---|---|---|
| `region` | required | AWS region |
| `queue_name` | required | 1-80 letters, digits, `-`, `_`; a FIFO queue's ends with `.fifo` (added when `fifo_queue` is set). Can't change once created. |
| `fifo_queue` | false | FIFO queue; a `.fifo` name implies it. Can't change once created. |
| `content_based_deduplication` | false | FIFO only |
| `delay_seconds` | 0 | 0-900 |
| `maximum_message_size` | 262144 | 1024-1048576 bytes |
| `message_retention_period` | 345600 | 60-1209600 seconds |
| `receive_message_wait_time_seconds` | 0 | long polling, 0-20 |
| `visibility_timeout` | 30 | 0-43200 seconds |
| `kms_master_key_id`, `kms_data_key_reuse_period_seconds` | | SSE with a KMS key |
| `sqs_managed_sse_enabled` | (AWS default: on) | SSE with SQS-owned keys |
| `redrive_policy` | | `dead_letter_target_arn`, `max_receive_count` |
| `redrive_allow_policy` | | `redrive_permission` (`allowAll`, `denyAll`, `byQueue`), `source_queue_arns` |
| `policy` | | queue policy JSON |
| `tags` | | queue tags |
| `adopt` | | use a queue of this name that someone else made, as it is: Monk never changes or deletes it. Without it, such a queue is refused |

The defaults are set on every queue. On update only the attributes that
differ from the queue's are sent; an attribute removed from the definition
keeps its last value (except the defaulted ones, which go back to the
default). Tags follow the definition.

## State

- `queue_url`, `queue_arn`, `queue_name`
- `existing` - someone else made the queue and the definition adopts it

A queue the entity made carries a `monk.io/owner` tag. A queue of that name
with the entity's own tag (an earlier create that failed partway) is its
own, and is brought to the definition. A queue of that name without it is
someone else's, and is refused unless the definition sets `adopt: true`;
then it is used as it is: its attributes and tags are never changed, it is
left in place when the entity is deleted, and its costs are reported as 0.

## Actions

| Action | Args | |
|---|---|---|
| `send-message` | `body` (or `message`); FIFO: `group_id` (default `default`), `deduplication_id`; standard: `delay_seconds` | sends a message |
| `receive-messages` | `max_messages` (1-10), `wait_time_seconds` (0-20), `visibility_timeout`, `delete=true` | prints the messages as JSON; deletes them when asked |
| `purge-messages` | | PurgeQueue (one per 60 seconds) |
| `get-statistics` | | approximate message counts and timestamps |
| `get-attributes` | | all queue attributes |
| `get-cost-estimate` | | readable estimate |
| `costs` | | `{"type":"aws-sqs-queue","costs":{"month":{"amount":"...","currency":"USD"}}}` |

```bash
monk do my-app/orders/send-message body="hello"
monk do my-app/orders/receive-messages max_messages=10 wait_time_seconds=5 delete=true
monk do my-app/jobs/send-message body="job-1" group_id=g1
```

A FIFO send carries a deduplication ID (generated if not given, unless the
queue uses content-based deduplication), so it is safely retried; a standard
send whose answer is lost is not retried, as SQS would deliver it twice.

## Costs

SQS bills per request. The request price for the queue's type (standard or
FIFO) and region comes from the AWS Price List API (`AWSQueueService`,
`group` `SQS-APIRequest-Tier1`), with built-in us-east-1 prices as the
fallback ($0.40 / $0.50 per million requests, lower above 100 billion a
month). Usage is the last 30 days from CloudWatch: messages sent, received,
deleted and empty receives. It is an approximation: batched calls count once,
each 64 KiB of payload counts as a request, and the free tier (1 million
requests a month per account), KMS and data transfer are not counted.

## Testing

```bash
monk entity test src/aws-sqs                    # offline tests (fakes and recordings)
monk entity test --explore src/aws-sqs          # with faults injected; outcomes in test/faults.snap

# Record the live tests again (real queues, deleted at the end)
set -a; . <file with AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY>; set +a
SQS_TEST_SUFFIX=$(date +%s) monk entity test --record --run recorded src/aws-sqs

# End-to-end on a Monk cluster with AWS credentials
monk entity test --e2e src/aws-sqs
```

- `test/queue.test.ts`, `test/costs.test.ts` - against the fakes in `test/fake-sqs.ts` and `test/fake-aws-extras.ts`
- `test/recorded.test.ts` - a queue with a DLQ and a FIFO queue against real SQS, replayed from `test/recordings/`
- `test/queues.e2e.ts` - `test/e2e/queues.yaml` run on a cluster
- `test/stack-template.yaml` - a stack to load by hand
