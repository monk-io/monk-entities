// Queues against the real SQS, replayed from test/recordings/ on plain runs.
// Record them again with:
//   set -a; . <file with AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY>; set +a
//   monk entity test --record --run recorded src/aws-sqs
// A deleted queue's name can't be used again for 60 seconds, so the names
// carry the time of the recording.
import { test, expect, json, text, Test } from "monk/test";
import { SQSQueue } from "../queue.ts";

const API = "https://sqs.us-east-1.amazonaws.com";
const PRICING = "https://api.pricing.us-east-1.amazonaws.com";
const CLOUDWATCH = "https://monitoring.us-east-1.amazonaws.com";

function live(t: Test) {
    t.recorded(API);
    t.recorded(PRICING);
    t.recorded(CLOUDWATCH);
    t.provider("aws", {
        Access: t.env("AWS_ACCESS_KEY_ID", "AKIAEXAMPLE", { secret: true }),
        Secret: t.env("AWS_SECRET_ACCESS_KEY", "secret", { secret: true }),
    });
    rememberCreated(t);
    metricsAnyTime(t);
}

/**
 * get-cost-estimate asks CloudWatch for the last 30 days up to the current
 * hour, and the times are in the URL. A replay asks with today's times, which
 * the recording can't match. Replays answer as the recording did: no
 * datapoints for a fresh queue.
 */
function metricsAnyTime(t: Test): void {
    t.http.use(`GET ${CLOUDWATCH}/`, (req, next) => {
        if (t.live || req.query.Action !== "GetMetricStatistics") return next();
        return text(200, `<GetMetricStatisticsResponse xmlns="http://monitoring.amazonaws.com/doc/2010-08-01/">
  <GetMetricStatisticsResult>
    <Datapoints/>
    <Label>${req.query.MetricName}</Label>
  </GetMetricStatisticsResult>
</GetMetricStatisticsResponse>
`, { "Content-Type": "text/xml" });
    });
}

/** The JSON object an action printed, among retry messages. */
function printed(output: string[]): any {
    const text = output.join("\n");
    return JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));
}

/**
 * A recording holds what SQS answered, not what it holds: a queue made by a
 * create whose answer was lost is unknown to the recorded GetQueueUrl. This
 * keeps the queues creates made, and answers GetQueueUrl and ListQueueTags
 * for them as SQS would.
 */
function rememberCreated(t: Test): void {
    const created = new Map<string, { url: string; tags: Record<string, string> }>();
    t.http.use(`POST ${API}/`, (req, next) => {
        const target = String(req.headers["X-Amz-Target"] ?? "");
        const b = req.json();
        if (!t.live && target.endsWith(".GetQueueUrl") && created.has(b.QueueName)) {
            return json(200, { QueueUrl: created.get(b.QueueName)!.url });
        }
        if (!t.live && target.endsWith(".ListQueueTags")) {
            for (const q of created.values()) if (q.url === b.QueueUrl) return json(200, { Tags: q.tags });
        }
        const resp = next();
        if (target.endsWith(".CreateQueue") && resp.status === 200) {
            try {
                const url = JSON.parse(resp.body ?? "").QueueUrl;
                if (url) created.set(b.QueueName, { url, tags: b.tags ?? {} });
            } catch (_e) {
                // not an answer to remember
            }
        }
        return resp;
    });
}

/** A suffix for queue names: the time of a live run, the recorded one on replays. */
function suffix(t: Test): string {
    return t.env("SQS_TEST_SUFFIX", String(Date.now() % 100000000));
}

test("recorded: a queue with a dead-letter queue is created, updated, used and deleted", (t) => {
    live(t);
    const id = suffix(t);
    const dlq = t.entity(SQSQueue, {
        region: "us-east-1",
        queue_name: `monk-entities-test-dlq-${id}`,
        message_retention_period: 1209600,
        tags: { purpose: "monk-entities-test" },
    });
    dlq.create();
    dlq.waitReady(20);
    if (!t.exploring) expect(dlq.state.queue_arn).toContain(`:monk-entities-test-dlq-${id}`);

    const q = t.entity(SQSQueue, {
        region: "us-east-1",
        queue_name: `monk-entities-test-main-${id}`,
        visibility_timeout: 45,
        sqs_managed_sse_enabled: true,
        redrive_policy: { dead_letter_target_arn: dlq.state.queue_arn!, max_receive_count: 3 },
        tags: { purpose: "monk-entities-test" },
    });
    q.create();
    q.waitReady(20);
    expect(q.state.existing).toBe(false);

    q.redefine({ ...q.definition, visibility_timeout: 90, tags: { purpose: "monk-entities-test", stage: "updated" } });
    q.update();
    q.do("get-attributes");
    // Replays hold no state: a retried read can be answered for another queue.
    if (!t.exploring) {
        const attrs = printed(q.output);
        expect(attrs.VisibilityTimeout).toBe("90");
        expect(JSON.parse(attrs.RedrivePolicy).deadLetterTargetArn).toBe(dlq.state.queue_arn);
    }

    q.do("send-message", { body: "hello from monk" });
    expect(q.output.join("\n")).toContain("Message sent:");
    q.do("receive-messages", { max_messages: "10", wait_time_seconds: "5", delete: "true" });
    if (!t.exploring) expect(q.output.join("\n")).toContain("hello from monk");
    q.do("purge-messages");
    q.do("get-statistics");
    q.do("costs");
    expect(printed(q.output).costs.month.currency).toBe("USD");

    q.delete();
    dlq.delete();
});

test("recorded: a FIFO queue takes a message once and is deleted", (t) => {
    live(t);
    const id = suffix(t);
    const q = t.entity(SQSQueue, {
        region: "us-east-1",
        queue_name: `monk-entities-test-fifo-${id}`,
        fifo_queue: true,
        content_based_deduplication: true,
        tags: { purpose: "monk-entities-test" },
    });
    q.create();
    expect(q.state.queue_name).toBe(`monk-entities-test-fifo-${id}.fifo`);
    q.waitReady(20);
    q.do("send-message", { body: "job-1", group_id: "g1" });
    q.do("send-message", { body: "job-1", group_id: "g1" });
    q.do("receive-messages", { max_messages: "10", wait_time_seconds: "2" });
    if (!t.exploring) expect(q.output.join("\n")).toContain("Received 1 messages");
    q.do("get-cost-estimate");
    expect(q.output.join("\n")).toContain("Queue type: FIFO");
    q.delete();
});
