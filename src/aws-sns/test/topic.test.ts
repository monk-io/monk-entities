// Tests for the aws-sns topic, run by `monk entity test src/aws-sns`,
// against the fake in fake-sns.ts.
import { test, expect, Test, json, text } from "monk/test";
import { adoptionContract } from "../../monkec/test/adoption.ts";
import { SNSTopic, SNSTopicDefinition } from "../topic.ts";
import { sns, SNS, form } from "./fake-sns.ts";

const TOPIC: SNSTopicDefinition = {
    region: "us-east-1",
    topic_name: "orders",
    display_name: "Orders",
    tags: { team: "shop" },
};
const ARN = "arn:aws:sns:us-east-1:123456789012:orders";

function aws(t: Test) {
    t.provider("aws", { Access: "AKIAEXAMPLE", Secret: "secret" });
}

test("a topic is created with its attributes and tags, and is ready", (t) => {
    aws(t);
    const api = t.use(sns);
    const topic = t.entity(SNSTopic, TOPIC);
    topic.create();
    topic.waitReady();
    expect(topic.state.topic_arn).toBe(ARN);
    expect(topic.state.topic_name).toBe("orders");
    expect(topic.state.is_fifo).toBe(false);
    expect(topic.state.existing).toBe(false);
    const live = api.state.topics.get(ARN);
    expect(live?.attributes.DisplayName).toBe("Orders");
    expect(live?.tags.team).toBe("shop");
    expect(live?.tags["monk.io/owner"]).toContain("topic");
    if (!t.exploring) expect(api.state.changes).toEqual(["CreateTopic orders"]);
});

test("a FIFO topic gets .fifo appended and publishes with a message group", (t) => {
    aws(t);
    const api = t.use(sns);
    const topic = t.entity(SNSTopic, { region: "us-east-1", topic_name: "events", fifo_topic: true, content_based_deduplication: true });
    topic.create();
    expect(topic.state.topic_name).toBe("events.fifo");
    expect(topic.state.is_fifo).toBe(true);
    expect(api.state.topics.get(`${ARN.replace("orders", "events.fifo")}`)?.attributes.ContentBasedDeduplication).toBe("true");
    topic.do("publish", { message: "hello", message_group_id: "g1" });
    const last = api.state.published[api.state.published.length - 1];
    expect(last.message).toBe("hello");
    expect(last.group).toBe("g1");
    expect(last.dedup).toBe(undefined);
});

test("a topic name that ends with .fifo needs fifo_topic, and a bad name fails before any call", (t) => {
    aws(t);
    const api = t.use(sns);
    expect(() => t.entity(SNSTopic, { region: "us-east-1", topic_name: "x.fifo" }).create()).toThrow(/fifo_topic: true/);
    expect(() => t.entity(SNSTopic, { region: "us-east-1", topic_name: "bad name" }).create()).toThrow(/Invalid topic name/);
    expect(api.state.topics.size).toBe(0);
});

test("a topic that exists already is adopted with adopt: true, left as it is, and left in place on delete", (t) => {
    aws(t);
    const api = t.use(sns);
    api.state.pageSize = 1;
    for (const name of ["a", "b", "orders"]) {
        const arn = `arn:aws:sns:us-east-1:123456789012:${name}`;
        api.state.topics.set(arn, { arn, name, attributes: {}, tags: { owner: "someone-else" } });
    }
    const topic = t.entity(SNSTopic, { ...TOPIC, adopt: true });
    topic.create();
    expect(topic.state.topic_arn).toBe(ARN);
    expect(topic.state.existing).toBe(true);
    topic.update();
    const live = api.state.topics.get(ARN);
    expect(live?.tags).toEqual({ owner: "someone-else" });
    expect(live?.attributes.DisplayName).toBe(undefined);
    topic.do("costs");
    expect(JSON.parse(topic.output[topic.output.length - 1]).costs.month.amount).toBe("0.00");
    topic.delete();
    expect(api.state.topics.has(ARN)).toBe(true);
    if (!t.exploring) expect(api.state.changes).toEqual([]);
});

test("a topic this entity made earlier is its own, not adopted", (t) => {
    aws(t);
    const api = t.use(sns);
    const first = t.entity(SNSTopic, TOPIC);
    first.create();
    // The same entity runs create again, as after a step that failed later.
    first.create();
    expect(first.state.existing).toBe(false);
    first.delete();
    expect(api.state.topics.has(ARN)).toBe(false);
});

test("update sets only attributes that differ, and brings tags to the definition", (t) => {
    aws(t);
    const api = t.use(sns);
    const topic = t.entity(SNSTopic, { ...TOPIC, policy: `{"Version":"2012-10-17","Statement":[]}` });
    topic.create();
    topic.redefine({ ...TOPIC, display_name: "All orders", policy: `{ "Statement": [], "Version": "2012-10-17" }`, tags: { env: "prod" } });
    topic.update();
    const live = api.state.topics.get(ARN);
    expect(live?.attributes.DisplayName).toBe("All orders");
    expect(live?.tags.env).toBe("prod");
    expect(live?.tags.team).toBe(undefined);
    expect(live?.tags["monk.io/owner"]).toContain("topic");
    if (!t.exploring) expect(api.state.changes).toEqual(["CreateTopic orders", "SetTopicAttributes orders DisplayName"]);
});

test("a topic deleted behind Monk's back is made again on update", (t) => {
    aws(t);
    const api = t.use(sns);
    const topic = t.entity(SNSTopic, TOPIC);
    topic.create();
    api.state.topics.delete(ARN);
    expect(() => topic.checkReadiness()).toThrow();
    topic.update();
    expect(api.state.topics.has(ARN)).toBe(true);
    topic.waitReady();
});

test("delete removes the topic, and a topic gone already counts as deleted", (t) => {
    aws(t);
    const api = t.use(sns);
    const topic = t.entity(SNSTopic, TOPIC);
    topic.create();
    topic.waitDeleted();
    expect(api.state.topics.size).toBe(0);

    const gone = t.entity(SNSTopic, { ...TOPIC, topic_name: "gone" });
    gone.create();
    api.state.topics.clear();
    gone.delete();
    expect(gone.output.join("\n")).toContain("gone already");
});

test("actions: attributes, subscriptions, publish and permissions", (t) => {
    aws(t);
    const api = t.use(sns);
    const topic = t.entity(SNSTopic, { ...TOPIC, policy: `{"Statement":[{"Sid":"a&b"}]}` });
    topic.create();

    topic.do("get-attributes");
    expect(topic.output.join("\n")).toContain(`"Policy": "{\\"Statement\\":[{\\"Sid\\":\\"a&b\\"}]}"`);
    expect(topic.output.join("\n")).toContain(`"DisplayName": "Orders"`);

    topic.do("subscribe", { protocol: "sqs", endpoint: "arn:aws:sqs:us-east-1:123456789012:q" });
    topic.do("subscribe", { protocol: "email", endpoint: "ops@example.com" });
    expect(topic.output.join("\n")).toContain("pending until ops@example.com confirms");
    topic.do("list-subscriptions");
    expect(topic.output.join("\n")).toContain("Subscriptions of topic");
    expect(topic.output.join("\n")).toContain("email ops@example.com (pending confirmation)");
    expect(topic.output.join("\n")).toContain("sqs arn:aws:sqs:us-east-1:123456789012:q arn:aws:sns:");

    const sqs = [...api.state.subscriptions.values()].find((x) => x.protocol === "sqs");
    topic.do("unsubscribe", { subscription_arn: sqs!.arn });
    expect(api.state.subscriptions.size).toBe(1);
    topic.do("unsubscribe", { subscription_arn: sqs!.arn });
    expect(topic.output.join("\n")).toContain("gone already");

    topic.do("publish", { message: "hi & bye", subject: "greeting" });
    expect(topic.output.join("\n")).toContain("Message ID: m-");
    const last = api.state.published[api.state.published.length - 1];
    expect(last.message).toBe("hi & bye");
    expect(last.subject).toBe("greeting");

    topic.do("add-permission", { label: "p1", aws_account_id: "210987654321", action_name: "Publish" });
    topic.do("remove-permission", { label: "p1" });
    if (!t.exploring) expect(api.state.changes.slice(-2)).toEqual(["AddPermission p1", "RemovePermission p1"]);

    expect(() => topic.do("publish", {})).toThrow(/'message' is required/);
});

test("a publish whose answer is lost is not sent again", (t) => {
    aws(t);
    const api = t.use(sns);
    const topic = t.entity(SNSTopic, TOPIC);
    topic.create();
    t.fault(`POST ${SNS}/`, "lost", { when: (req) => form(req).Action === "Publish" });
    expect(() => topic.do("publish", { message: "once" })).toThrow();
    expect(api.state.published.length).toBe(1);
}, { explore: false });

test("throttled calls are retried", (t) => {
    aws(t);
    const api = t.use(sns);
    t.http.use(`POST ${SNS}/`, (req, next) => {
        if (form(req).Action === "CreateTopic" && api.state.changes.length === 0 && !throttled.done) {
            throttled.done = true;
            return text(400, `<ErrorResponse><Error><Type>Sender</Type><Code>Throttling</Code><Message>Rate exceeded</Message></Error></ErrorResponse>`);
        }
        return next();
    });
    const throttled = { done: false };
    const topic = t.entity(SNSTopic, TOPIC);
    topic.create();
    expect(topic.state.topic_arn).toBe(ARN);
}, { explore: false });

/** Answers the Price List API with SNS products of us-east-1, and CloudWatch with the given sums. */
function pricesAndMetrics(t: Test, metrics: Record<string, number>) {
    const product = (attrs: Record<string, string>, usd: string) => JSON.stringify({
        product: { attributes: { servicecode: "AmazonSNS", regionCode: "us-east-1", ...attrs } },
        terms: { OnDemand: { t: { priceDimensions: {
            free: { unit: "Requests", pricePerUnit: { USD: "0.0000000000" } },
            paid: { unit: "Requests", pricePerUnit: { USD: usd } },
        } } } },
    });
    t.http.handle("POST https://api.pricing.us-east-1.amazonaws.com/", (req) => {
        expect(req.json().Filters[0]).toEqual({ Type: "TERM_MATCH", Field: "regionCode", Value: "us-east-1" });
        return json(200, { PriceList: [
            product({ group: "SNS-Requests-Tier1" }, "0.0000005000"),
            product({ group: "SNS-FIFO-Requests" }, "0.0000003000"),
            product({ group: "SNS-FIFO-Subscription-Messages" }, "0.0000000100"),
            product({ endpointType: "HTTP" }, "0.0000006000"),
            product({ endpointType: "SMTP" }, "0.0000200000"),
            product({ endpointType: "Amazon Kinesis Data Firehose" }, "0.0000001900"),
            product({ endpointType: "Google Cloud Messaging for Android (GCM)" }, "0.0000005000"),
            product({ endpointType: "Amazon SQS" }, "0.0000000000"),
        ] });
    });
    t.http.handle("POST https://monitoring.us-east-1.amazonaws.com/", (req) => {
        const p = form(req);
        expect(p["Dimensions.member.1.Value"]).toBe("orders");
        return text(200, `<GetMetricStatisticsResponse xmlns="http://monitoring.amazonaws.com/doc/2010-08-01/">
  <GetMetricStatisticsResult>
    <Datapoints>
      <member><Sum>${metrics[p.MetricName] ?? 0}</Sum><Unit>Count</Unit></member>
    </Datapoints>
    <Label>${p.MetricName}</Label>
  </GetMetricStatisticsResult>
</GetMetricStatisticsResponse>`);
    });
}

test("costs price publishes, and deliveries by the protocols of confirmed subscriptions", (t) => {
    aws(t);
    t.use(sns);
    const topic = t.entity(SNSTopic, TOPIC);
    topic.create();
    topic.do("subscribe", { protocol: "https", endpoint: "https://hooks.example.com/sns" });
    topic.do("subscribe", { protocol: "sqs", endpoint: "arn:aws:sqs:us-east-1:123456789012:q" });
    topic.do("subscribe", { protocol: "lambda", endpoint: "arn:aws:lambda:us-east-1:123456789012:function:f" });
    // The https one is pending: it gets nothing delivered, so only sqs and
    // lambda (free) count.
    pricesAndMetrics(t, { NumberOfMessagesPublished: 4_000_000, NumberOfNotificationsDelivered: 8_000_000 });
    topic.do("costs");
    expect(JSON.parse(topic.output[topic.output.length - 1])).toEqual({ type: "aws-sns-topic", costs: { month: { amount: "2.00", currency: "USD" } } });

    topic.do("get-cost-estimate");
    expect(topic.output.join("\n")).toContain("Prices (AWS Price List API)");
    expect(topic.output.join("\n")).toContain("Messages published:      4000000");
    expect(topic.output.join("\n")).toContain("Confirmed subscriptions: sqs x1, lambda x1");
    expect(topic.output.join("\n")).toContain("Total:      $2.00 per month");
});

test("costs of HTTP and email deliveries, from an estimate of messages", (t) => {
    aws(t);
    const api = t.use(sns);
    const topic = t.entity(SNSTopic, { ...TOPIC, estimated_monthly_messages: 1_000_000 });
    topic.create();
    topic.do("subscribe", { protocol: "https", endpoint: "https://hooks.example.com/sns" });
    topic.do("subscribe", { protocol: "email", endpoint: "ops@example.com" });
    for (const x of api.state.subscriptions.values()) x.pending = false;
    pricesAndMetrics(t, {});
    topic.do("costs");
    // $0.50 publishes + 1M HTTP at $0.06/100K + 1M email at $2.00/100K
    expect(JSON.parse(topic.output[topic.output.length - 1]).costs.month.amount).toBe("21.10");
});

test("cost estimates fall back to list prices when the Price List API fails", (t) => {
    aws(t);
    t.use(sns);
    const topic = t.entity(SNSTopic, { ...TOPIC, estimated_monthly_messages: 2_000_000 });
    topic.create();
    t.http.handle("POST https://api.pricing.us-east-1.amazonaws.com/", () => json(400, { __type: "AccessDeniedException" }));
    topic.do("get-cost-estimate");
    expect(topic.output.join("\n")).toContain("us-east-1 list prices (Price List API failed");
    expect(topic.output.join("\n")).toContain("Total:      $1.00 per month");
    topic.do("costs");
    expect(JSON.parse(topic.output[topic.output.length - 1]).costs.month.amount).toBe("1.00");
});

test("costs of a topic not created yet are zero", (t) => {
    aws(t);
    t.use(sns);
    const topic = t.entity(SNSTopic, TOPIC);
    topic.do("costs");
    expect(JSON.parse(topic.output[topic.output.length - 1])).toEqual({ type: "aws-sns-topic", costs: { month: { amount: "0.00", currency: "USD" } } });
});

// The adoption rule (doc/resilience.md): someone else's topic is refused
// without adopt: true, used as it is with it, and a topic whose create
// answer was lost is this entity's.
let contractApi: any;
adoptionContract("an SNS topic", {
    entity: SNSTopic,
    definition: TOPIC,
    setup: (t) => { aws(t); contractApi = t.use(sns); },
    foreign: (_t) => { contractApi.state.topics.set(ARN, { arn: ARN, name: "orders", attributes: {}, tags: { owner: "someone-else" } }); },
    exists: (_t) => contractApi.state.topics.has(ARN),
    writes: (_t) => contractApi.state.changes.length,
    loseCreate: (t) => t.fault(`POST ${SNS}/`, "lost", { times: 1, when: (req) => form(req).Action === "CreateTopic" }),
});
