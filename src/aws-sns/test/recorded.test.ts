// Topics and subscriptions against the real SNS API, replayed from
// test/recordings/ on plain runs.
//
// The SQS subscription needs a queue that lets SNS send to it, which the
// test can't make (SQS is another package). Record it again with one:
//   aws sqs create-queue --queue-name monk-entities-test-sns-queue \
//     --attributes '{"Policy":"{\"Version\":\"2012-10-17\",\"Statement\":[{\"Effect\":\"Allow\",\"Principal\":{\"Service\":\"sns.amazonaws.com\"},\"Action\":\"sqs:SendMessage\",\"Resource\":\"*\",\"Condition\":{\"ArnLike\":{\"aws:SourceArn\":\"arn:aws:sns:us-east-1:*:monk-entities-test-sns-*\"}}}]}"}'
//   set -a; . <file with AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY>; set +a
//   SNS_TEST_QUEUE_ARN=arn:aws:sqs:us-east-1:<account>:monk-entities-test-sns-queue \
//     monk entity test --record --run recorded src/aws-sns
//   aws sqs receive-message --queue-url <its URL>   # the published message is there
//   aws sqs delete-queue --queue-url <its URL>
// then replace the account ID in test/recordings/ with 123456789012. The
// pending HTTPS subscription (to https://example.com) can't be unsubscribed;
// SNS expires it after a few days.
import { test, expect, Test } from "monk/test";
import { SNSTopic } from "../topic.ts";
import { SNSSubscription } from "../subscription.ts";
import { form } from "./fake-sns.ts";

const SNS = "https://sns.us-east-1.amazonaws.com";
const PRICING = "https://api.pricing.us-east-1.amazonaws.com";
const CLOUDWATCH = "https://monitoring.us-east-1.amazonaws.com";

function live(t: Test) {
    t.recorded(SNS);
    t.recorded(PRICING);
    t.recorded(CLOUDWATCH);
    t.provider("aws", {
        Access: t.env("AWS_ACCESS_KEY_ID", "AKIAEXAMPLE", { secret: true }),
        Secret: t.env("AWS_SECRET_ACCESS_KEY", "secret", { secret: true }),
    });
    rememberCreated(t);
}

/**
 * A recording holds what SNS answered, not what SNS holds: a topic or
 * subscription made by a call whose response was lost is in no recorded
 * listing. This keeps what creates made and adds it to later listings, as
 * SNS would.
 */
function rememberCreated(t: Test): void {
    if (t.live) return;
    const topics: string[] = [];
    const subs: { topic: string; protocol: string; endpoint: string; arn: string }[] = [];
    t.http.use(`POST ${SNS}/`, (req, next) => {
        const p = form(req);
        const resp = next();
        if (resp.fault || resp.status !== 200) return resp;
        const body = resp.body ?? "";
        const value = (tag: string) => new RegExp(`<${tag}>([^<]*)</${tag}>`).exec(body)?.[1];
        switch (p.Action) {
            case "CreateTopic": {
                const arn = value("TopicArn");
                if (arn && topics.indexOf(arn) < 0) topics.push(arn);
                return resp;
            }
            case "Subscribe": {
                const arn = value("SubscriptionArn");
                if (arn?.startsWith("arn:") && p.Protocol === "sqs") subs.push({ topic: p.TopicArn, protocol: p.Protocol, endpoint: p.Endpoint, arn });
                return resp;
            }
            case "ListTopics": {
                const missing = topics.filter((a) => body.indexOf(a) < 0);
                if (missing.length === 0) return resp;
                const add = missing.map((a) => `<member><TopicArn>${a}</TopicArn></member>`).join("");
                return { ...resp, body: body.replace("<Topics/>", "<Topics></Topics>").replace("<Topics>", `<Topics>${add}`) };
            }
            case "ListSubscriptionsByTopic": {
                // The topics are made by the tests, so a confirmed subscription
                // no Subscribe of this run made isn't there yet: a later
                // recorded listing, served when an earlier one was lost.
                const known = (a: string) => subs.some((s) => s.arn === a);
                const trimmed = body.replace(/<member>[\s\S]*?<\/member>/g, (m) => {
                    const a = /<SubscriptionArn>(arn:[^<]*)<\/SubscriptionArn>/.exec(m)?.[1];
                    return a && /<Protocol>sqs<\/Protocol>/.test(m) && !known(a) ? "" : m;
                });
                const missing = subs.filter((s) => s.topic === p.TopicArn && trimmed.indexOf(s.arn) < 0);
                if (missing.length === 0) return trimmed === body ? resp : { ...resp, body: trimmed };
                const add = missing.map((s) => `<member><TopicArn>${s.topic}</TopicArn><Protocol>${s.protocol}</Protocol><SubscriptionArn>${s.arn}</SubscriptionArn><Endpoint>${s.endpoint}</Endpoint></member>`).join("");
                return { ...resp, body: trimmed.replace("<Subscriptions/>", "<Subscriptions></Subscriptions>").replace("<Subscriptions>", `<Subscriptions>${add}`) };
            }
        }
        return resp;
    });
}

test("recorded: a topic fans a message out to an SQS subscription", (t) => {
    live(t);
    const queue = t.env("SNS_TEST_QUEUE_ARN", "arn:aws:sqs:us-east-1:123456789012:monk-entities-test-sns-queue");
    const topic = t.entity(SNSTopic, {
        region: "us-east-1",
        topic_name: "monk-entities-test-sns-topic",
        display_name: "monk-entities test",
        tags: { purpose: "monk-entities-test" },
    });
    topic.create();
    topic.waitReady();
    const arn = topic.state.topic_arn!;
    expect(arn).toMatch(/^arn:aws:sns:us-east-1:\d{12}:monk-entities-test-sns-topic$/);
    expect(topic.state.existing).toBe(false);

    topic.redefine({ ...topic.definition, display_name: "monk-entities test topic", tags: { purpose: "monk-entities-test", run: "recorded" } });
    topic.update();
    topic.do("get-attributes");
    expect(topic.output.join("\n")).toContain(`"DisplayName": "monk-entities test topic"`);

    const sub = t.entity(SNSSubscription, {
        region: "us-east-1",
        topic_arn: arn,
        protocol: "sqs",
        endpoint: queue,
        raw_message_delivery: false,
    });
    sub.create();
    sub.waitReady();
    expect(sub.state.subscription_arn).toContain(`${arn}:`);
    expect(sub.state.pending_confirmation).toBe(false);
    // A replay holds no state: when exploration loses the first listing,
    // the next recorded one already holds the subscription.
    if (!t.exploring) expect(sub.state.existing).toBe(false);

    sub.redefine({ ...sub.definition, raw_message_delivery: true });
    sub.update();
    sub.do("get-attributes");
    expect(sub.output.join("\n")).toContain(`"RawMessageDelivery": true`);

    topic.do("list-subscriptions");
    expect(topic.output.join("\n")).toContain(`sqs ${queue} ${sub.state.subscription_arn}`);

    topic.do("publish", { message: "hello from monk-entities", subject: "monk" });
    expect(topic.output.join("\n")).toContain("Message ID: ");

    topic.do("get-cost-estimate");
    expect(topic.output.join("\n")).toContain("Prices (AWS Price List API)");
    expect(topic.output.join("\n")).toContain("Confirmed subscriptions: sqs x1");
    topic.do("costs");
    expect(JSON.parse(topic.output[topic.output.length - 1]).type).toBe("aws-sns-topic");

    sub.delete();
    topic.delete();
});

test("recorded: a FIFO topic publishes with a message group", (t) => {
    live(t);
    const topic = t.entity(SNSTopic, {
        region: "us-east-1",
        topic_name: "monk-entities-test-sns-fifo",
        fifo_topic: true,
        content_based_deduplication: true,
        tags: { purpose: "monk-entities-test" },
    });
    topic.create();
    topic.waitReady();
    expect(topic.state.topic_name).toBe("monk-entities-test-sns-fifo.fifo");
    expect(topic.state.is_fifo).toBe(true);
    topic.do("publish", { message: "ordered", message_group_id: "g1" });
    expect(topic.output.join("\n")).toContain("Message ID: ");
    topic.delete();
});

test("recorded: an HTTPS subscription stays pending, and SNS won't unsubscribe it", (t) => {
    live(t);
    const topic = t.entity(SNSTopic, { region: "us-east-1", topic_name: "monk-entities-test-sns-http", tags: { purpose: "monk-entities-test" } });
    topic.create();
    // An endpoint that answers but never confirms (SNS refuses one it can't
    // reach), so the subscription stays pending.
    const sub = t.entity(SNSSubscription, {
        region: "us-east-1",
        topic_arn: topic.state.topic_arn!,
        protocol: "https",
        endpoint: "https://example.com/monk-entities-test-sns",
    });
    sub.create();
    expect(sub.state.subscription_arn).toContain(`${topic.state.topic_arn}:`);
    expect(sub.state.pending_confirmation).toBe(true);
    sub.waitReady();
    sub.do("get-attributes");
    expect(sub.output.join("\n")).toContain(`"PendingConfirmation": true`);

    sub.delete();
    if (!t.exploring) expect(sub.output.join("\n")).toContain("won't unsubscribe");
    // The pending subscription outlives the topic until SNS expires it.
    topic.delete();
});
