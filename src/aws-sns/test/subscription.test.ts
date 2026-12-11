// Tests for the aws-sns subscription, run by `monk entity test src/aws-sns`,
// against the fake in fake-sns.ts.
import { test, expect, Test } from "monk/test";
import { adoptionContract } from "../../monkec/test/adoption.ts";
import { SNSSubscription, SNSSubscriptionDefinition } from "../subscription.ts";
import { sns, SNSState, SNS, form } from "./fake-sns.ts";

const TOPIC = "arn:aws:sns:us-east-1:123456789012:orders";
const QUEUE = "arn:aws:sqs:us-east-1:123456789012:orders-queue";

const SQS_SUB: SNSSubscriptionDefinition = {
    region: "us-east-1",
    topic_arn: TOPIC,
    protocol: "sqs",
    endpoint: QUEUE,
    raw_message_delivery: true,
    filter_policy: `{"kind":["order"]}`,
};

function aws(t: Test) {
    t.provider("aws", { Access: "AKIAEXAMPLE", Secret: "secret" });
}

function withTopic(s: SNSState, arn = TOPIC) {
    s.topics.set(arn, { arn, name: arn.split(":")[5], attributes: {}, tags: {} });
}

test("an SQS subscription is confirmed at once, with its attributes, and is deleted", (t) => {
    aws(t);
    const api = t.use(sns);
    withTopic(api.state);
    const sub = t.entity(SNSSubscription, SQS_SUB);
    sub.create();
    sub.waitReady();
    expect(sub.state.subscription_arn).toContain(`${TOPIC}:`);
    expect(sub.state.pending_confirmation).toBe(false);
    expect(sub.state.existing).toBe(false);
    expect(sub.state.topic_arn).toBe(TOPIC);
    const live = api.state.subscriptions.get(sub.state.subscription_arn);
    expect(live?.attributes.RawMessageDelivery).toBe("true");
    expect(live?.attributes.FilterPolicy).toBe(`{"kind":["order"]}`);

    sub.do("get-attributes");
    expect(sub.output.join("\n")).toContain(`"RawMessageDelivery": true`);
    expect(sub.output.join("\n")).toContain(`"kind": [`);

    sub.waitDeleted();
    expect(api.state.subscriptions.size).toBe(0);
});

test("an email subscription has an ARN while pending, is ready unless asked to wait, and confirms", (t) => {
    aws(t);
    const api = t.use(sns);
    withTopic(api.state);
    const sub = t.entity(SNSSubscription, { region: "us-east-1", topic_arn: TOPIC, protocol: "email", endpoint: "ops@example.com" });
    sub.create();
    expect(sub.state.subscription_arn).toContain(`${TOPIC}:`);
    expect(sub.state.pending_confirmation).toBe(true);
    expect(sub.output.join("\n")).toContain("pending until ops@example.com confirms");
    sub.checkReadiness();

    const waiting = t.entity(SNSSubscription, { region: "us-east-1", topic_arn: TOPIC, protocol: "email", endpoint: "ops@example.com", wait_for_confirmation: true });
    waiting.create();
    expect(waiting.state.subscription_arn).toBe(sub.state.subscription_arn);
    expect(() => waiting.checkReadiness()).toThrow();

    // Attributes of a pending subscription can't be set; update waits.
    sub.redefine({ ...sub.definition, filter_policy: `{"a":["b"]}` });
    sub.update();
    expect(sub.output.join("\n")).toContain("pending confirmation");
    expect(() => sub.do("set-filter-policy", { filter_policy: "{}" })).toThrow(/pending confirmation/);

    const n = api.state.subscriptions.get(sub.state.subscription_arn)!.n;
    waiting.do("confirm-subscription", { token: `token-${n}` });
    expect(waiting.state.pending_confirmation).toBe(false);
    waiting.checkReadiness();
    sub.update();
    expect(api.state.subscriptions.get(sub.state.subscription_arn)?.attributes.FilterPolicy).toBe(`{"a":["b"]}`);

    sub.delete();
    expect(api.state.subscriptions.size).toBe(0);
});

test("a pending subscription, which SNS won't unsubscribe, is left to expire on delete", (t) => {
    aws(t);
    const api = t.use(sns);
    withTopic(api.state);
    const sub = t.entity(SNSSubscription, { region: "us-east-1", topic_arn: TOPIC, protocol: "https", endpoint: "https://hooks.example.com/sns" });
    sub.create();
    expect(sub.state.pending_confirmation).toBe(true);
    sub.delete();
    expect(sub.output.join("\n")).toContain("pending confirmation, which SNS won't unsubscribe");
    expect(api.state.subscriptions.size).toBe(1);
});

test("a confirmed subscription that exists already is adopted with adopt: true and left in place", (t) => {
    aws(t);
    const api = t.use(sns);
    withTopic(api.state);
    api.state.pageSize = 1;
    for (const [i, endpoint] of [QUEUE.replace("orders-queue", "other"), QUEUE].entries()) {
        const arn = `${TOPIC}:pre-${i}`;
        api.state.subscriptions.set(arn, { arn, topic: TOPIC, protocol: "sqs", endpoint, attributes: {}, pending: false, n: 100 + i });
    }
    const sub = t.entity(SNSSubscription, { region: "us-east-1", topic_arn: TOPIC, protocol: "sqs", endpoint: QUEUE, adopt: true });
    sub.create();
    expect(sub.state.subscription_arn).toBe(`${TOPIC}:pre-1`);
    expect(sub.state.existing).toBe(true);
    sub.redefine({ region: "us-east-1", topic_arn: TOPIC, protocol: "sqs", endpoint: QUEUE, adopt: true, raw_message_delivery: true });
    sub.update();
    expect(api.state.subscriptions.get(`${TOPIC}:pre-1`)?.attributes).toEqual({});
    sub.delete();
    expect(api.state.subscriptions.size).toBe(2);
    if (!t.exploring) expect(api.state.changes).toEqual([]);
});

test("update sets changed attributes, and a new endpoint replaces the subscription", (t) => {
    aws(t);
    const api = t.use(sns);
    withTopic(api.state);
    const sub = t.entity(SNSSubscription, SQS_SUB);
    sub.create();
    const first = sub.state.subscription_arn;

    sub.update();
    expect(sub.output.join("\n")).toContain("up to date");

    sub.redefine({ ...SQS_SUB, filter_policy: `{ "kind": ["refund"] }`, raw_message_delivery: false });
    sub.update();
    const live = api.state.subscriptions.get(first);
    expect(live?.attributes.FilterPolicy).toBe(`{ "kind": ["refund"] }`);
    expect(live?.attributes.RawMessageDelivery).toBe("false");

    const other = QUEUE.replace("orders-queue", "audit-queue");
    sub.redefine({ ...SQS_SUB, endpoint: other });
    sub.update();
    expect(sub.state.subscription_arn).not.toBe(first);
    expect(sub.state.endpoint).toBe(other);
    expect(api.state.subscriptions.has(first)).toBe(false);
    expect(api.state.subscriptions.size).toBe(1);
});

test("a subscription whose topic was deleted first counts as deleted", (t) => {
    aws(t);
    const api = t.use(sns);
    withTopic(api.state);
    const sub = t.entity(SNSSubscription, SQS_SUB);
    sub.create();
    api.state.topics.clear();
    api.state.subscriptions.clear();
    expect(() => sub.checkReadiness()).toThrow();
    sub.delete();
    expect(sub.output.join("\n")).toContain("gone already");
});

test("subscribing to a topic that does not exist fails clearly", (t) => {
    aws(t);
    t.use(sns);
    const sub = t.entity(SNSSubscription, SQS_SUB);
    expect(() => sub.create()).toThrow(/NotFound: Topic does not exist/);
});

// The adoption rule (doc/resilience.md): someone else's subscription of the
// same endpoint is refused without adopt: true, used as it is with it, and a
// subscription whose Subscribe answer was lost is this entity's.
let contractApi: any;
adoptionContract("an SNS subscription", {
    entity: SNSSubscription,
    definition: SQS_SUB,
    setup: (t) => { aws(t); contractApi = t.use(sns); withTopic(contractApi.state); },
    foreign: (_t) => {
        const arn = `${TOPIC}:theirs`;
        contractApi.state.subscriptions.set(arn, { arn, topic: TOPIC, protocol: "sqs", endpoint: QUEUE, attributes: {}, pending: false, n: 100 });
    },
    exists: (_t) => [...contractApi.state.subscriptions.values()].some((s: any) => s.endpoint === QUEUE),
    writes: (_t) => contractApi.state.changes.length,
    loseCreate: (t) => t.fault(`POST ${SNS}/`, "lost", { times: 1, when: (req) => form(req).Action === "Subscribe" }),
});
