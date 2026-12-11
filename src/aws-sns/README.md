# AWS SNS

Amazon Simple Notification Service topics and subscriptions, managed by Monk.

> **AWS credentials:** every instance needs `permissions: {cloud: [aws]}`, as in the examples here. Monk 4 gives an entity only the cloud access its own instance grants, so without it the entity fails at its first AWS call (the error says it "may not use cloud"). Deploying with monk-agent, also put a `PROVIDER aws` line in your MANIFEST.

| Entity | What it manages |
|--------|-----------------|
| `aws-sns/sns-topic` | A standard or FIFO topic: attributes, tags, access and delivery policies |
| `aws-sns/sns-subscription` | A subscription of an endpoint (SQS, Lambda, HTTP/HTTPS, email, SMS, Firehose, mobile push) to a topic |

Both use the AWS credentials of the Monk cluster (`monk cluster provider add -p aws`); templates
need `permissions: { cloud: [aws] }`.

## Topic

```yaml
orders:
  defines: aws-sns/sns-topic
  region: us-east-1
  topic_name: order-events
  display_name: Order events
  tags:
    team: shop
  services:
    topic:
      protocol: custom
  permissions:
    cloud: [aws]
```

| Field | Required | Description |
|-------|----------|-------------|
| `region` | yes | AWS region |
| `topic_name` | yes | 1-256 letters, digits, `-` and `_`; `.fifo` is appended for FIFO topics |
| `display_name` | no | Up to 100 characters; the sender name of SMS and email |
| `fifo_topic` | no | Make a FIFO topic (only at creation) |
| `content_based_deduplication` | no | FIFO topics: deduplicate by message body |
| `kms_master_key_id` | no | KMS key for encryption at rest, e.g. `alias/aws/sns` |
| `policy` | no | Access policy (JSON) |
| `delivery_policy` | no | Delivery retry policy for HTTP/HTTPS subscriptions (JSON) |
| `tags` | no | Tags |
| `estimated_monthly_messages` | no | Messages a month, for cost estimates (CloudWatch's last 30 days otherwise) |
| `adopt` | no | Use a topic of this name that someone else made, as it is: Monk never changes or deletes it. Without it, such a topic is refused |

State: `topic_arn`, `topic_name`, `is_fifo`, `existing`.

- Topics Monk makes carry a `monk.io/owner` tag, so a create retried after a lost answer
  recognises its own topic. A topic of that name without it is someone else's, and is refused
  unless the definition sets `adopt: true`; then it is used as it is (`existing: true`): its
  attributes and tags are never changed, it is left in place on delete, and its costs are 0.
- Every `monk update` brings the topic back to the definition: a topic deleted outside Monk is made
  again, attributes that differ are set, and tags follow the definition.

Actions:

| Action | Arguments | |
|--------|-----------|---|
| `get-attributes` | | The topic's attributes, as JSON |
| `list-subscriptions` | | Its subscriptions, pending ones included |
| `subscribe` | `protocol`, `endpoint` | Subscribe an endpoint (outside Monk's management) |
| `unsubscribe` | `subscription_arn` | |
| `publish` | `message`, `subject`, `message_group_id`, `message_deduplication_id` | Publish; FIFO topics use group `default` unless given. Not retried after a failure that may have gone through, so a message is never sent twice by Monk |
| `add-permission` | `label`, `aws_account_id`, `action_name` | |
| `remove-permission` | `label` | |
| `get-cost-estimate` | | Monthly cost, explained |
| `costs` | | Monthly cost as JSON, for Monk's billing |

```bash
monk do aws-sns-example/notifications/publish message="hello" subject="greeting"
```

## Subscription

```yaml
queue-subscription:
  defines: aws-sns/sns-subscription
  region: us-east-1
  topic_arn: <- connection-target("topic") entity-state get-member("topic_arn")
  protocol: sqs
  endpoint: <- connection-target("queue") entity-state get-member("queue_arn")
  raw_message_delivery: true
  filter_policy: '{"event_type":["order"]}'
  connections:
    topic:
      runnable: aws-sns-example/notifications
      service: topic
    queue:
      runnable: aws-sns-example/notifications-queue
      service: queue
  depends:
    wait-for:
      runnables: [aws-sns-example/notifications, aws-sns-example/notifications-queue]
      timeout: 120
  permissions:
    cloud: [aws]
```

| Field | Required | Description |
|-------|----------|-------------|
| `region` | yes | AWS region |
| `topic_arn` | yes | Topic to subscribe to |
| `protocol` | yes | `sqs`, `lambda`, `http`, `https`, `email`, `email-json`, `sms`, `application` or `firehose` |
| `endpoint` | yes | Queue ARN, function ARN, URL, address, phone number, ... |
| `filter_policy` | no | Message filter policy (JSON) |
| `delivery_policy` | no | HTTP/HTTPS retry policy (JSON) |
| `redrive_policy` | no | Dead-letter queue (JSON with `deadLetterTargetArn`) |
| `raw_message_delivery` | no | Deliver the message as published, without the SNS envelope (SQS, HTTP/S, Firehose) |
| `attributes` | no | Other subscription attributes, e.g. `FilterPolicyScope`, `SubscriptionRoleArn` |
| `wait_for_confirmation` | no | Be ready only once the endpoint has confirmed |
| `adopt` | no | Use a subscription of this endpoint to the topic that someone else made, as it is: Monk never changes or deletes it. Without it, such a subscription is refused |

State: `subscription_arn`, `pending_confirmation`, `protocol`, `endpoint`, `topic_arn`, `existing`.

- SQS and Lambda subscriptions are confirmed at once. For SQS, the queue's policy must let SNS
  send to it (`sqs:SendMessage` for `sns.amazonaws.com`, see `example.yaml`).
- Email and HTTP/HTTPS subscriptions stay pending until the endpoint confirms (an HTTP endpoint can
  pass its token to the `confirm-subscription` action). Monk asks SNS for the subscription's ARN
  even while pending, so `subscription_arn` is always a real ARN and `pending_confirmation` says
  whether it is confirmed; readiness refreshes it. A pending subscription is ready, unless
  `wait_for_confirmation` is set.
- SNS refuses to unsubscribe a pending subscription: deleting one leaves it for SNS to expire after
  a few days (even when its topic is deleted), and says so.
- Attributes of a pending subscription can't be set; `monk update` sets them once it is confirmed.
  Changing `topic_arn`, `protocol` or `endpoint` replaces the subscription.
- Subscriptions take no tags, so a subscription is this entity's when its ARN is the one in its
  state. A confirmed subscription of the same endpoint that exists already is someone else's, and
  is refused unless the definition sets `adopt: true`; then it is used as it is (`existing: true`):
  its attributes are never changed and it is left in place on delete. A pending one can't be
  told apart (SNS lists it without an ARN), and is taken as this entity's.

Actions: `get-attributes`, `set-filter-policy` (`filter_policy`), `set-redrive-policy`
(`redrive_policy`), `confirm-subscription` (`token`).

## Costs

SNS has no fixed cost. `get-cost-estimate` and `costs` price a topic's usage over a month:

- Publishes: `NumberOfMessagesPublished` from CloudWatch over the last 30 days, or
  `estimated_monthly_messages`; standard and FIFO topics have their own rates.
- Deliveries: `NumberOfNotificationsDelivered`, split evenly among the topic's confirmed
  subscriptions (CloudWatch doesn't count them per protocol), each priced by its protocol:
  HTTP/HTTPS, email, Firehose and mobile push are billed; SQS and Lambda are free (FIFO topics bill
  deliveries to SQS); SMS, priced per destination country, is not estimated.
- Prices come from the AWS Price List API for the topic's region (`regionCode` filter); when it
  can't be reached, us-east-1 list prices (December 2026) are used and the estimate says so.
- Free tiers (1M publishes, 100K HTTP and 1K email deliveries a month per account) are not
  subtracted, and per-GB payload and filtering charges are not included.

## Testing

- Offline: `monk entity test src/aws-sns` runs `test/topic.test.ts` and `test/subscription.test.ts`
  against the fake SNS in `test/fake-sns.ts`, and `test/recorded.test.ts` from recordings of real
  SNS; `monk entity test --explore src/aws-sns` reruns them with faults injected (accepted outcomes
  in `test/faults.snap`). The comment at the top of `test/recorded.test.ts` says how to record again.
- End-to-end: `test/fanout.e2e.ts` runs `test/e2e/fanout.yaml` on a Monk cluster: a topic, an SQS
  queue and the queue's subscription, a message published and read from the queue. It needs the
  aws-sqs package loaded first (see the comment at its top); then
  `monk entity test --e2e src/aws-sns`.
- `test/stack-template.yaml` is an example stack to run by hand.
