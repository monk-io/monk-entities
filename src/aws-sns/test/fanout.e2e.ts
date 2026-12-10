// End-to-end: a topic run by Monk from e2e/fanout.yaml, an SQS queue
// (aws-sqs) and the queue's subscription to the topic, wired by
// connections; a message is published to the topic.
//
// The test can't read the message from the queue: c.do returns what an
// action returns, and aws-sqs's receive-messages only prints. That the
// queue got it shows in CloudWatch afterwards (AWS/SQS NumberOfMessagesSent
// of the queue, AWS/SNS NumberOfNotificationsDelivered of the topic), and
// test/recorded.test.ts's comment says how to see it when recording.
//
// The harness loads only this package, so the cluster needs the aws-sqs
// package first:
//
//   monk entity build -o /tmp/build src/aws-sqs
//   monk load /tmp/build/aws-sqs/MANIFEST
//   monk entity test --e2e src/aws-sns
import { e2e, expect } from "monk/e2e";
import { SNSTopic } from "../topic.ts";
import { SNSSubscription } from "../subscription.ts";

e2e("a topic fans a published message out to a subscribed SQS queue", (c) => {
    c.load("e2e/fanout.yaml");
    // Run without waiting, so what was made is deleted even if it fails.
    c.run("aws-sns-e2e/topic", { wait: false });
    c.run("aws-sns-e2e/queue", { wait: false });
    c.run("aws-sns-e2e/subscription", { wait: false });
    c.waitReady("aws-sns-e2e/topic", { timeout: 300 });
    c.waitReady("aws-sns-e2e/queue", { timeout: 300 });
    c.waitReady("aws-sns-e2e/subscription", { timeout: 300 });

    const topic = c.entity(SNSTopic, "aws-sns-e2e/topic");
    expect(topic.state.topic_arn).toMatch(new RegExp(`^arn:aws:sns:us-east-1:\\d{12}:monk-entities-test-sns-${c.id}$`));
    expect(topic.state.existing).toBe(false);

    const sub = c.entity(SNSSubscription, "aws-sns-e2e/subscription");
    expect(sub.ready).toBe(true);
    expect(sub.state.subscription_arn).toContain(`${topic.state.topic_arn}:`);
    expect(sub.state.pending_confirmation).toBe(false);
    expect(sub.state.endpoint).toContain(`:monk-entities-test-sns-${c.id}`);

    c.do("aws-sns-e2e/topic", "publish", { message: `hello from monk-entities e2e ${c.id}` });

    c.do("aws-sns-e2e/topic", "list-subscriptions");
    c.do("aws-sns-e2e/topic", "costs");

    // Delete in order: the subscription, then what it joined.
    c.delete("aws-sns-e2e/subscription");
    c.delete("aws-sns-e2e/topic");
    c.delete("aws-sns-e2e/queue");
});
