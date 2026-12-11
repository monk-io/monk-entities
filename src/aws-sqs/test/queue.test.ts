// Tests for the aws-sqs queue, run by `monk entity test src/aws-sqs`,
// against the fake SQS API in fake-sqs.ts.
import { test, expect, json, Test } from "monk/test";
import { adoptionContract } from "../../monkec/test/adoption.ts";
import { SQSQueue, SQSQueueDefinition } from "../queue.ts";
import { sqs, preexisting, SQS } from "./fake-sqs.ts";

const QUEUE: SQSQueueDefinition = {
    region: "us-east-1",
    queue_name: "orders",
    visibility_timeout: 60,
    tags: { team: "shop" },
};

function aws(t: Test) {
    t.provider("aws", { Access: "AKIAEXAMPLE", Secret: "secret" });
}

test("a standard queue is created with its attributes and tags", (t) => {
    aws(t);
    const api = t.use(sqs);
    const q = t.entity(SQSQueue, QUEUE);
    q.create();
    q.waitReady();
    const live = api.state.queues.get("orders");
    expect(live?.attributes.VisibilityTimeout).toBe("60");
    expect(live?.attributes.MaximumMessageSize).toBe("262144");
    expect(live?.attributes.FifoQueue).toBe(undefined);
    expect(live?.tags.team).toBe("shop");
    expect(live?.tags["monk.io/owner"]).toContain("sqs-queue");
    expect(q.state.queue_url).toBe(`${SQS}/123456789012/orders`);
    expect(q.state.queue_arn).toBe("arn:aws:sqs:us-east-1:123456789012:orders");
    expect(q.state.queue_name).toBe("orders");
    expect(q.state.existing).toBe(false);
});

test("a FIFO queue gets the .fifo suffix, and a .fifo name makes a FIFO queue", (t) => {
    aws(t);
    const api = t.use(sqs);
    const a = t.entity(SQSQueue, { region: "us-east-1", queue_name: "jobs", fifo_queue: true, content_based_deduplication: true });
    a.create();
    expect(a.state.queue_name).toBe("jobs.fifo");
    expect(api.state.queues.get("jobs.fifo")?.attributes.FifoQueue).toBe("true");
    expect(api.state.queues.get("jobs.fifo")?.attributes.ContentBasedDeduplication).toBe("true");

    const b = t.entity(SQSQueue, { region: "us-east-1", queue_name: "events.fifo" });
    b.create();
    expect(api.state.queues.get("events.fifo")?.attributes.FifoQueue).toBe("true");
});

test("an invalid queue name is refused before any request", (t) => {
    aws(t);
    t.use(sqs);
    const q = t.entity(SQSQueue, { region: "us-east-1", queue_name: "bad name!" });
    expect(() => q.create()).toThrow(/Invalid queue name/);
    expect(t.http.requests().length).toBe(0);
}, { explore: false });

test("update sets only the attributes that changed, never FifoQueue, and syncs tags", (t) => {
    aws(t);
    const api = t.use(sqs);
    const q = t.entity(SQSQueue, { ...QUEUE, queue_name: "jobs.fifo", fifo_queue: true });
    q.create();
    q.redefine({ ...QUEUE, queue_name: "jobs.fifo", fifo_queue: true, visibility_timeout: 120, delay_seconds: 5, tags: { env: "prod" } });
    q.update();
    const live = api.state.queues.get("jobs.fifo");
    expect(live?.attributes.VisibilityTimeout).toBe("120");
    expect(live?.attributes.DelaySeconds).toBe("5");
    expect(live?.tags.env).toBe("prod");
    expect(live?.tags.team).toBe(undefined);
    expect(live?.tags["monk.io/owner"]).toContain("sqs-queue");
    if (!t.exploring) {
        expect(api.state.changes).toEqual([
            "CreateQueue jobs.fifo",
            "SetQueueAttributes jobs.fifo DelaySeconds,VisibilityTimeout",
            "UntagQueue jobs.fifo team",
            "TagQueue jobs.fifo env",
        ]);
    }
    // Nothing changed: nothing is sent.
    const before = api.state.changes.length;
    q.update();
    expect(api.state.changes.length).toBe(before);
});

test("a queue_name change is refused", (t) => {
    aws(t);
    t.use(sqs);
    const q = t.entity(SQSQueue, QUEUE);
    q.create();
    q.redefine({ ...QUEUE, queue_name: "orders-2" });
    expect(() => q.update()).toThrow(/cannot be renamed/);
}, { explore: false });

test("a queue that exists is adopted as it is, and left in place on delete, with adopt: true", (t) => {
    aws(t);
    const api = t.use(sqs);
    preexisting(api.state, "orders", { VisibilityTimeout: "10" });
    const q = t.entity(SQSQueue, { ...QUEUE, adopt: true });
    q.create();
    expect(q.state.existing).toBe(true);
    expect(q.state.queue_url).toBe(`${SQS}/123456789012/orders`);
    expect(api.state.queues.get("orders")?.attributes.VisibilityTimeout).toBe("10");
    expect(api.state.queues.get("orders")?.tags["monk.io/owner"]).toBe(undefined);
    // Update leaves its attributes and tags as they are.
    q.redefine({ ...QUEUE, adopt: true, visibility_timeout: 90 });
    q.update();
    expect(api.state.queues.get("orders")?.attributes.VisibilityTimeout).toBe("10");
    expect(api.state.queues.get("orders")?.tags.team).toBe("someone-else");
    q.do("costs");
    expect(JSON.parse(q.output[q.output.length - 1]).costs.month.amount).toBe("0");
    q.waitDeleted();
    expect(api.state.queues.has("orders")).toBe(true);
    if (!t.exploring) expect(api.state.changes).toEqual([]);
});

test("a queue this entity made in a failed earlier step is its own", (t) => {
    aws(t);
    const api = t.use(sqs);
    // The create goes through but its answer is lost, and looking for the
    // queue fails until the step gives up.
    api.fault("POST /", "lost", { times: 1, when: (req) => (req.headers["X-Amz-Target"] ?? "").indexOf("CreateQueue") >= 0 });
    let failing = true;
    api.fault("POST /", 500, { after: 1, times: 100, when: (req) => failing && (req.headers["X-Amz-Target"] ?? "").indexOf("GetQueueUrl") >= 0 });
    const q = t.entity(SQSQueue, QUEUE);
    expect(() => q.create()).toThrow();
    expect(api.state.queues.size).toBe(1);
    failing = false;
    // The next run finds the queue with its owner tag.
    q.create();
    expect(q.state.existing).toBe(false);
    q.waitDeleted();
    expect(api.state.queues.has("orders")).toBe(false);
}, { explore: false });

test("a queue whose create answer was lost is made once and is the entity's own", (t) => {
    aws(t);
    const api = t.use(sqs);
    api.fault("POST /", "lost", { times: 1, when: (req) => (req.headers["X-Amz-Target"] ?? "").indexOf("CreateQueue") >= 0 });
    const q = t.entity(SQSQueue, QUEUE);
    q.create();
    expect(api.state.queues.size).toBe(1);
    expect(q.state.existing).toBe(false);
    q.waitDeleted();
    expect(api.state.queues.size).toBe(0);
}, { explore: false });

test("delete removes the queue, and a queue gone already counts as deleted", (t) => {
    aws(t);
    const api = t.use(sqs);
    const q = t.entity(SQSQueue, QUEUE);
    q.create();
    q.waitDeleted();
    expect(api.state.queues.size).toBe(0);
    expect(q.state.queue_url ?? undefined).toBe(undefined);

    const r = t.entity(SQSQueue, QUEUE);
    r.create();
    api.state.queues.delete("orders");
    r.delete();
    expect(r.output.join("\n")).toContain("gone already");
});

test("delete of a queue never created touches nothing", (t) => {
    aws(t);
    t.use(sqs);
    const q = t.entity(SQSQueue, QUEUE);
    q.waitDeleted();
    expect(t.http.requests().length).toBe(0);
}, { explore: false });

test("update makes a queue deleted outside Monk again", (t) => {
    aws(t);
    const api = t.use(sqs);
    const q = t.entity(SQSQueue, QUEUE);
    q.create();
    api.state.queues.delete("orders");
    q.redefine({ ...QUEUE, visibility_timeout: 90 });
    q.update();
    expect(api.state.queues.get("orders")?.attributes.VisibilityTimeout).toBe("90");
    expect(q.state.existing).toBe(false);
});

test("a queue with a dead-letter queue gets its redrive policy", (t) => {
    aws(t);
    const api = t.use(sqs);
    const dlq = t.entity(SQSQueue, { region: "us-east-1", queue_name: "orders-dlq", message_retention_period: 1209600 });
    dlq.create();
    dlq.waitReady();
    const main = t.entity(SQSQueue, {
        ...QUEUE,
        redrive_policy: { dead_letter_target_arn: dlq.state.queue_arn!, max_receive_count: 3 },
    });
    main.create();
    const policy = JSON.parse(api.state.queues.get("orders")?.attributes.RedrivePolicy ?? "{}");
    expect(policy).toEqual({ deadLetterTargetArn: "arn:aws:sqs:us-east-1:123456789012:orders-dlq", maxReceiveCount: 3 });
    // The policy AWS reports as given counts as the same.
    const before = api.state.changes.length;
    main.update();
    expect(api.state.changes.length).toBe(before);
});

test("messages are sent, received, deleted and purged", (t) => {
    aws(t);
    const api = t.use(sqs);
    const q = t.entity(SQSQueue, QUEUE);
    q.create();
    q.do("send-message", { body: "hello" });
    expect(q.output.join("\n")).toContain("Message sent: msg-");
    q.do("send-message", { message: "again" });
    q.do("get-statistics");
    if (!t.exploring) expect(JSON.parse(q.output.join("\n")).approximateNumberOfMessages).toBe(2);

    q.do("receive-messages", { max_messages: "10", delete: "true" });
    const out = q.output.join("\n");
    expect(out).toContain("hello");
    expect(out).toContain("Deleted");
    if (!t.exploring) {
        expect(out).toContain("Received 2 messages");
        expect(api.state.queues.get("orders")?.messages.length).toBe(0);
    }

    q.do("send-message", { body: "to purge" });
    q.do("purge-messages");
    expect(api.state.queues.get("orders")?.messages.length).toBe(0);
    q.do("purge-messages");
    expect(q.output.join("\n")).toMatch(/purg/i);
});

test("a FIFO send has a group and a deduplication ID, and is not delivered twice when resent", (t) => {
    aws(t);
    const api = t.use(sqs);
    const q = t.entity(SQSQueue, { region: "us-east-1", queue_name: "jobs.fifo" });
    q.create();
    api.fault("POST /", "lost", { times: 1, when: (req) => (req.headers["X-Amz-Target"] ?? "").indexOf("SendMessage") >= 0 });
    q.do("send-message", { body: "job-1", group_id: "g1" });
    const live = api.state.queues.get("jobs.fifo");
    expect(live?.messages.length).toBe(1);
    expect(live?.messages[0].GroupId).toBe("g1");
}, { explore: false });

test("a standard send whose answer was lost is not sent again", (t) => {
    aws(t);
    const api = t.use(sqs);
    const q = t.entity(SQSQueue, QUEUE);
    q.create();
    api.fault("POST /", "lost", { times: 1, when: (req) => (req.headers["X-Amz-Target"] ?? "").indexOf("SendMessage") >= 0 });
    expect(() => q.do("send-message", { body: "once" })).toThrow();
    expect(api.state.queues.get("orders")?.messages.length).toBe(1);
}, { explore: false });

test("actions on a queue not created say so", (t) => {
    aws(t);
    t.use(sqs);
    const q = t.entity(SQSQueue, QUEUE);
    expect(() => q.do("send-message", { body: "x" })).toThrow(/not created/);
    expect(() => q.do("send-message")).toThrow();
}, { explore: false });

test("an AWS error is reported with its type and message", (t) => {
    aws(t);
    t.use(sqs);
    t.http.handle(`POST ${SQS}/`, () => json(403, { __type: "com.amazon.coral.service#AccessDeniedException", message: "not allowed" }));
    const q = t.entity(SQSQueue, QUEUE);
    expect(() => q.create()).toThrow(/403 AccessDeniedException: not allowed/);
}, { explore: false });

// The adoption rule (doc/resilience.md): someone else's queue is refused
// without adopt: true, used as it is with it, and a queue whose create
// answer was lost is this entity's.
let contractApi: any;
adoptionContract("an SQS queue", {
    entity: SQSQueue,
    definition: QUEUE,
    setup: (t) => { aws(t); contractApi = t.use(sqs); },
    foreign: (_t) => { preexisting(contractApi.state, "orders"); },
    exists: (_t) => contractApi.state.queues.has("orders"),
    writes: (_t) => contractApi.state.changes.length,
    loseCreate: (_t) => contractApi.fault("POST /", "lost", { times: 1, when: (req: any) => (req.headers["X-Amz-Target"] ?? "").indexOf("CreateQueue") >= 0 }),
});
