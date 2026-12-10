// Tests for the aws-sqs cost actions (get-cost-estimate, costs), against the
// fake SQS API, a fake AWS Price List API and a fake CloudWatch.
import { test, expect, json, Test } from "monk/test";
import { SQSQueue, SQSQueueDefinition } from "../queue.ts";
import { sqs } from "./fake-sqs.ts";
import { pricing, cloudwatch, PRICING } from "./fake-aws-extras.ts";

const QUEUE: SQSQueueDefinition = { region: "us-east-1", queue_name: "orders" };

function aws(t: Test) {
    t.provider("aws", { Access: "AKIAEXAMPLE", Secret: "secret" });
}

/** The amount the costs action reported. */
function monthly(output: string[]): { amount: string; currency: string; error?: string } {
    const line = output.find((l) => l.trim().startsWith("{"));
    if (!line) throw new Error(`costs printed no JSON: ${output.join("\n")}`);
    return JSON.parse(line).costs.month;
}

/** 6 million requests in the last 30 days. */
const USAGE = { NumberOfMessagesSent: 2000000, NumberOfMessagesReceived: 1500000, NumberOfMessagesDeleted: 1500000, NumberOfEmptyReceives: 1000000 };

test("a queue not created costs nothing", (t) => {
    aws(t);
    t.use(sqs);
    const q = t.entity(SQSQueue, QUEUE);
    q.do("costs");
    expect(monthly(q.output)).toEqual({ amount: "0", currency: "USD" });
    expect(() => q.do("get-cost-estimate")).toThrow(/not created/);
});

test("a standard queue is billed per request from CloudWatch usage", (t) => {
    aws(t);
    t.use(sqs);
    const prices = t.use(pricing);
    const cw = t.use(cloudwatch);
    Object.assign(cw.state.sums, USAGE);
    const q = t.entity(SQSQueue, QUEUE);
    q.create();
    q.do("costs");
    // 6,000,000 requests at $0.40 per million
    expect(monthly(q.output)).toEqual({ amount: "2.40", currency: "USD" });
    if (!t.exploring) {
        expect(prices.state.requests[0]).toEqual({ regionCode: "us-east-1", queueType: "Standard", group: "SQS-APIRequest-Tier1" });
        expect(cw.state.queues.every((n) => n === "orders")).toBe(true);
    }

    q.do("get-cost-estimate");
    const text = q.output.join("\n");
    expect(text).toContain("Queue type: Standard");
    expect(text).toContain("$0.40 per million");
    expect(text).toContain("Requests: 6000000");
    expect(text).toContain("ESTIMATED MONTHLY COST: $2.40");
});

test("a FIFO queue is billed at the FIFO price", (t) => {
    aws(t);
    t.use(sqs);
    t.use(pricing);
    Object.assign(t.use(cloudwatch).state.sums, USAGE);
    const q = t.entity(SQSQueue, { region: "us-east-1", queue_name: "jobs.fifo" });
    q.create();
    q.do("costs");
    expect(monthly(q.output).amount).toBe("3.00");
    q.do("get-cost-estimate");
    expect(q.output.join("\n")).toContain("$0.50 per million");
});

test("built-in prices are used when the Price List API cannot be read", (t) => {
    aws(t);
    t.use(sqs);
    t.http.handle(`POST ${PRICING}/`, () => json(400, { __type: "AccessDeniedException", message: "no" }));
    Object.assign(t.use(cloudwatch).state.sums, USAGE);
    const q = t.entity(SQSQueue, QUEUE);
    q.create();
    q.do("get-cost-estimate");
    const text = q.output.join("\n");
    expect(text).toContain("built-in us-east-1 prices");
    expect(text).toContain("ESTIMATED MONTHLY COST: $2.40");
}, { explore: false });

test("without CloudWatch metrics the usage cost is left out", (t) => {
    aws(t);
    t.use(sqs);
    t.use(pricing);
    t.use(cloudwatch);
    const q = t.entity(SQSQueue, QUEUE);
    q.create();
    q.do("costs");
    expect(monthly(q.output).amount).toBe("0.00");
});
