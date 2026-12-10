// End-to-end: queues run by Monk from e2e/queues.yaml against the cluster's
// AWS credentials: a standard queue whose redrive policy points at a
// dead-letter queue through connection-target, and a FIFO queue. Messages
// go through the queues' own actions, so nothing else needs AWS credentials.
//
//   monk entity test --e2e src/aws-sqs
//
// The queues are deleted when the test ends.
import { e2e, expect } from "monk/e2e";
import { SQSQueue } from "../queue.ts";

e2e("a queue with a dead-letter queue, and a FIFO queue, carry messages", (c) => {
    c.load("e2e/queues.yaml");
    c.run("aws-sqs-e2e/stack", { wait: false });
    c.waitReady("aws-sqs-e2e/stack", { timeout: 600 });

    const dlq = c.entity(SQSQueue, "aws-sqs-e2e/dlq");
    const main = c.entity(SQSQueue, "aws-sqs-e2e/main");
    const fifo = c.entity(SQSQueue, "aws-sqs-e2e/fifo");
    expect(dlq.state.queue_arn).toContain(`:monk-entities-test-e2e-dlq-${c.id}`);
    expect(main.state.queue_url).toContain(`/monk-entities-test-e2e-main-${c.id}`);
    expect(main.state.existing ?? false).toBe(false);
    expect(fifo.state.queue_name).toBe(`monk-entities-test-e2e-fifo-${c.id}.fifo`);

    // c.do says whether an action succeeded, not what it printed; the
    // recorded test checks message contents.
    const actions: [string, string, Record<string, string>][] = [
        ["aws-sqs-e2e/main", "get-attributes", {}],
        ["aws-sqs-e2e/main", "send-message", { body: `hello-${c.id}` }],
        ["aws-sqs-e2e/main", "receive-messages", { max_messages: "10", wait_time_seconds: "10", delete: "true" }],
        ["aws-sqs-e2e/fifo", "send-message", { body: `job-${c.id}`, group_id: "g1" }],
        ["aws-sqs-e2e/fifo", "receive-messages", { max_messages: "10", wait_time_seconds: "5" }],
        ["aws-sqs-e2e/fifo", "purge-messages", {}],
        ["aws-sqs-e2e/main", "get-statistics", {}],
        ["aws-sqs-e2e/main", "get-cost-estimate", {}],
        ["aws-sqs-e2e/main", "costs", {}],
    ];
    for (const [path, name, args] of actions) expect(c.do(path, name, args)).toBe(true);
});
