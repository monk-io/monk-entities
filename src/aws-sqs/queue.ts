import { AWSSQSEntity, AWSSQSDefinition, AWSSQSState, awsErrorType, isQueueMissing } from "./sqs-base.ts";
import { action, Args } from "monkec/base";
import { ensureOwned, leaveAdopted, retry, isRetryable, OWNER_TAG } from "monkec/resilience";
import cli from "cli";
import aws from "cloud/aws";
import {
    QueueAttributes,
    SQSMessage,
    PriceTier,
    validateQueueName,
    isFifoQueue,
    queueArnFromUrl,
    convertAttributesToApiFormat,
    sameAttribute,
    flatStrings,
    generateMessageDeduplicationId,
    tieredCost,
    parsePriceTiers,
    FALLBACK_PRICES,
    QUEUE_TYPE_STANDARD,
    QUEUE_TYPE_FIFO,
    DEFAULT_STANDARD_QUEUE_ATTRIBUTES,
    DEFAULT_FIFO_QUEUE_ATTRIBUTES,
} from "./common.ts";

/** Attributes SetQueueAttributes refuses: they are fixed when the queue is made. */
const IMMUTABLE_ATTRIBUTES = ["FifoQueue"];

/**
 * Definition interface for AWS SQS Queue entity.
 * Configures queue properties including message retention, visibility timeout, and encryption.
 * @interface SQSQueueDefinition
 */
export interface SQSQueueDefinition extends AWSSQSDefinition {
    /** @description Queue name; a FIFO queue's ends with .fifo (added if fifo_queue is set and it is missing) */
    queue_name: string;
    /** @description Default delay (seconds) for messages
     *  @default 0
     */
    delay_seconds?: number;
    /** @description Maximum message size in bytes (1024 to 1048576)
     *  @default 262144
     */
    maximum_message_size?: number;
    /** @description How long to retain messages (seconds)
     *  @default 345600
     */
    message_retention_period?: number;
    /** @description Long polling wait time (seconds)
     *  @default 0
     */
    receive_message_wait_time_seconds?: number;
    /** @description Visibility timeout (seconds)
     *  @default 30
     */
    visibility_timeout?: number;
    /** @description Whether this is a FIFO queue (also implied by a queue_name ending in .fifo); fixed once the queue exists
     *  @default false
     */
    fifo_queue?: boolean;
    /** @description Enable content-based deduplication (FIFO only)
     *  @default false
     */
    content_based_deduplication?: boolean;
    /** @description KMS key ID/ARN for server-side encryption */
    kms_master_key_id?: string;
    /** @description KMS data key reuse period (seconds) */
    kms_data_key_reuse_period_seconds?: number;
    /** @description Dead-letter queue settings */
    redrive_policy?: {
        /** @description Target DLQ ARN */
        dead_letter_target_arn: string;
        /** @description Max receives before moving to DLQ */
        max_receive_count: number;
    };
    /** @description Redrive allow policy configuration */
    redrive_allow_policy?: {
        /** @description Redrive permission mode */
        redrive_permission: 'allowAll' | 'denyAll' | 'byQueue';
        /** @description Allowed source queue ARNs */
        source_queue_arns?: string[];
    };
    /** @description Enable SQS-managed server-side encryption */
    sqs_managed_sse_enabled?: boolean;
    /** @description JSON policy document string */
    policy?: string;
    /** @description Resource tags for the queue */
    tags?: Record<string, string>;
    /** @description Use a queue of this name that someone else made, as it is: Monk never changes or deletes it. Without it, such a queue is refused */
    adopt?: boolean;
}

/**
 * State interface for AWS SQS Queue entity.
 * @interface SQSQueueState
 */
export interface SQSQueueState extends AWSSQSState {
}

/**
 * @description AWS SQS Queue entity.
 * Creates and manages Amazon SQS queues for reliable message-based communication.
 * Supports both standard queues (high throughput) and FIFO queues (ordered, exactly-once delivery).
 * A queue of that name that someone else made is refused, unless the
 * definition sets `adopt: true`: then it is used as it is, its attributes and
 * tags are never changed, and it is not deleted with the entity.
 *
 * ## Secrets
 * - Reads: none (authenticated via AWS provider)
 * - Writes: none
 *
 * ## State Fields for Composition
 * - `state.queue_url` - Queue URL for sending/receiving messages
 * - `state.queue_arn` - Queue ARN for IAM policies, redrive policies and cross-service integration
 * - `state.queue_name` - Queue name
 *
 * ## Composing with Other Entities
 * Works with:
 * - `aws-sqs/sqs-queue` - another queue as a dead-letter queue (`redrive_policy.dead_letter_target_arn`)
 * - `aws-lambda/function` - Trigger Lambda functions from queue messages
 * - `aws-sns/subscription` - Subscribe queue to SNS topic for fanout patterns
 * - `aws-iam/iam-policy` - Grant queue access to other services
 */
export class SQSQueue extends AWSSQSEntity<SQSQueueDefinition, SQSQueueState> {
    static readonly readiness = { period: 5, initialDelay: 1, attempts: 24 };

    protected getQueueName(): string {
        const baseName = this.definition.queue_name;
        // A FIFO queue's name must end with .fifo.
        if (this.definition.fifo_queue && !isFifoQueue(baseName)) {
            return `${baseName}.fifo`;
        }
        return baseName;
    }

    /** Whether the queue is FIFO: asked for, or named so. */
    private isFifo(): boolean {
        return this.definition.fifo_queue === true || isFifoQueue(this.definition.queue_name);
    }

    private buildQueueAttributes(): Record<string, string> {
        const def = this.definition;
        const fifo = this.isFifo();
        const attributes: QueueAttributes = fifo ? { ...DEFAULT_FIFO_QUEUE_ATTRIBUTES } : { ...DEFAULT_STANDARD_QUEUE_ATTRIBUTES };
        if (def.delay_seconds !== undefined) attributes.DelaySeconds = def.delay_seconds;
        if (def.maximum_message_size !== undefined) attributes.MaximumMessageSize = def.maximum_message_size;
        if (def.message_retention_period !== undefined) attributes.MessageRetentionPeriod = def.message_retention_period;
        if (def.receive_message_wait_time_seconds !== undefined) attributes.ReceiveMessageWaitTimeSeconds = def.receive_message_wait_time_seconds;
        if (def.visibility_timeout !== undefined) attributes.VisibilityTimeout = def.visibility_timeout;
        // ContentBasedDeduplication is FIFO-only: AWS refuses it on standard queues.
        if (fifo && def.content_based_deduplication !== undefined) attributes.ContentBasedDeduplication = def.content_based_deduplication;
        if (def.kms_master_key_id !== undefined) attributes.KmsMasterKeyId = def.kms_master_key_id;
        if (def.kms_data_key_reuse_period_seconds !== undefined) attributes.KmsDataKeyReusePeriodSeconds = def.kms_data_key_reuse_period_seconds;
        if (def.redrive_policy !== undefined) {
            attributes.RedrivePolicy = {
                deadLetterTargetArn: def.redrive_policy.dead_letter_target_arn,
                maxReceiveCount: Number(def.redrive_policy.max_receive_count),
            };
        }
        if (def.redrive_allow_policy !== undefined) {
            const arns = def.redrive_allow_policy.source_queue_arns;
            attributes.RedriveAllowPolicy = {
                redrivePermission: def.redrive_allow_policy.redrive_permission,
                sourceQueueArns: arns && arns.length > 0 ? [...arns] : undefined,
            };
        }
        if (def.sqs_managed_sse_enabled !== undefined) attributes.SqsManagedSseEnabled = def.sqs_managed_sse_enabled;
        if (def.policy !== undefined) attributes.Policy = def.policy;
        return convertAttributesToApiFormat(attributes);
    }

    override create(): void {
        const name = this.getQueueName();
        if (!validateQueueName(name)) {
            throw new Error(`Invalid queue name: ${name} (1-80 letters, digits, hyphens or underscores; FIFO queues end with .fifo)`);
        }
        const attributes = this.buildQueueAttributes();
        const { resource: url, existing, created } = ensureOwned<string>({
            find: () => this.findQueueUrl(name),
            // A create that may have gone through is looked for, not sent again.
            create: () => {
                const res = this.send("CreateQueue", {
                    QueueName: name,
                    Attributes: attributes,
                    tags: { ...flatStrings(this.definition.tags), [OWNER_TAG]: this.path },
                }, false);
                if (typeof res.QueueUrl !== "string") throw new Error(`SQS CreateQueue for ${name} returned no QueueUrl`);
                return res.QueueUrl;
            },
            ownerOf: (found) => this.queueTags(found)[OWNER_TAG],
            owner: this.path,
            adopt: this.definition.adopt,
            ownedBefore: !!this.state.queue_url && !this.state.existing,
            what: `queue ${name}`,
        });
        this.state.existing = existing;
        this.state.queue_name = name;
        this.state.queue_url = url;
        this.state.queue_arn = queueArnFromUrl(url, this.region);
        if (created) {
            cli.output(`created queue ${name}`);
        } else if (!existing) {
            // This entity's own queue, from an earlier step that failed afterwards.
            this.applyAttributes(url);
            this.syncTags(url);
        }
    }

    override start(): void {
        // A queue has nothing to start.
    }

    override stop(): void {
        // A queue has nothing to stop; it remains until deleted.
    }

    override update(): void {
        if (leaveAdopted(this.state.existing, `queue ${this.state.queue_name ?? this.getQueueName()}`, "update")) return;
        if (!this.state.queue_url) {
            this.create();
            return;
        }
        const name = this.getQueueName();
        if (this.state.queue_name && this.state.queue_name !== name) {
            throw new Error(`queue_name cannot change (${this.state.queue_name} -> ${name}); SQS queues cannot be renamed, delete this entity and create a new one`);
        }
        try {
            this.applyAttributes(this.state.queue_url);
            this.syncTags(this.state.queue_url);
        } catch (e) {
            if (!isQueueMissing(e)) throw e;
            cli.output(`queue ${name} is gone; creating it again`);
            this.state.queue_url = undefined;
            this.state.queue_arn = undefined;
            this.create();
        }
    }

    override delete(): void {
        if (!this.state.queue_url) {
            cli.output("queue was never created; nothing to delete");
            return;
        }
        if (leaveAdopted(this.state.existing, `queue ${this.state.queue_name}`, "delete")) return;
        try {
            this.send("DeleteQueue", { QueueUrl: this.state.queue_url }, true);
            cli.output(`deleted queue ${this.state.queue_name}`);
        } catch (e) {
            if (!isQueueMissing(e)) throw e;
            cli.output(`queue ${this.state.queue_name} is gone already`);
        }
        this.state.queue_url = undefined;
        this.state.queue_arn = undefined;
    }

    override checkReadiness(): boolean {
        if (!this.state.queue_url) return false;
        try {
            const attributes = this.queueAttributes(this.state.queue_url, ["QueueArn"]);
            if (!attributes.QueueArn) return false;
            this.state.queue_arn = attributes.QueueArn;
            return true;
        } catch (e) {
            // Right after CreateQueue a queue can take a moment to be seen.
            if (isQueueMissing(e)) return false;
            throw e;
        }
    }

    checkLiveness(): boolean {
        return this.checkReadiness();
    }

    /** Sets the attributes the definition asks for that differ from the queue's. */
    private applyAttributes(url: string): void {
        const want = this.buildQueueAttributes();
        const have = this.queueAttributes(url);
        if ((have.FifoQueue === "true") !== this.isFifo()) {
            throw new Error(`queue ${this.getQueueName()} is ${have.FifoQueue === "true" ? "" : "not "}a FIFO queue, and that cannot be changed`);
        }
        const changes: Record<string, string> = {};
        for (const [name, value] of Object.entries(want)) {
            if (IMMUTABLE_ATTRIBUTES.indexOf(name) >= 0) continue;
            if (!sameAttribute(name, value, have[name])) changes[name] = value;
        }
        if (Object.keys(changes).length === 0) return;
        this.send("SetQueueAttributes", { QueueUrl: url, Attributes: changes }, true);
        cli.output(`updated ${Object.keys(changes).join(", ")} of queue ${this.getQueueName()}`);
    }

    /** Brings the queue's tags to the definition's, leaving the owner tag alone. */
    private syncTags(url: string): void {
        const want = flatStrings(this.definition.tags);
        const have = this.queueTags(url);
        const remove = Object.keys(have).filter((k) => k !== OWNER_TAG && !(k in want));
        const set: Record<string, string> = {};
        for (const k of Object.keys(want)) if (have[k] !== want[k]) set[k] = want[k];
        if (remove.length > 0) this.send("UntagQueue", { QueueUrl: url, TagKeys: remove }, true);
        if (Object.keys(set).length > 0) this.send("TagQueue", { QueueUrl: url, Tags: set }, true);
    }

    private requireQueue(): string {
        if (!this.state.queue_url) throw new Error("Queue not created yet");
        return this.state.queue_url;
    }

    /**
     * Sends a message. Args: body (or message); for FIFO queues group_id
     * (default "default") and deduplication_id (generated unless the queue
     * uses content-based deduplication); delay_seconds (standard queues).
     */
    @action("send-message")
    sendMessageAction(args?: Args): void {
        const url = this.requireQueue();
        const body = args?.body ?? args?.message;
        if (!body) throw new Error("Message body is required (body=...)");
        const req: Record<string, unknown> = { QueueUrl: url, MessageBody: String(body) };
        const fifo = this.isFifo();
        if (fifo) {
            req.MessageGroupId = args?.group_id ?? args?.message_group_id ?? "default";
            const dedup = args?.deduplication_id ?? args?.message_deduplication_id;
            if (dedup) req.MessageDeduplicationId = dedup;
            else if (!this.definition.content_based_deduplication) req.MessageDeduplicationId = generateMessageDeduplicationId();
        } else if (args?.delay_seconds !== undefined) {
            req.DelaySeconds = intArg(args.delay_seconds, "delay_seconds");
        }
        // A FIFO send carries a deduplication ID (or content-based deduplication),
        // so SQS takes it once however often it is sent; a standard send would
        // be delivered twice.
        const res = this.send("SendMessage", req, fifo);
        cli.output(`Message sent: ${res.MessageId}${res.SequenceNumber ? ` (sequence ${res.SequenceNumber})` : ""}`);
    }

    /**
     * Receives up to max_messages (1-10, default 1) messages, waiting up to
     * wait_time_seconds (0-20) for them; delete=true deletes what it received.
     */
    @action("receive-messages")
    receiveMessagesAction(args?: Args): void {
        const url = this.requireQueue();
        const max = clamp(intArg(args?.max_messages ?? args?.maxMessages ?? "1", "max_messages"), 1, 10);
        const wait = clamp(intArg(args?.wait_time_seconds ?? args?.waitTimeSeconds ?? "0", "wait_time_seconds"), 0, 20);
        const req: Record<string, unknown> = {
            QueueUrl: url,
            MaxNumberOfMessages: max,
            WaitTimeSeconds: wait,
            MessageSystemAttributeNames: ["All"],
            MessageAttributeNames: ["All"],
        };
        if (args?.visibility_timeout !== undefined) req.VisibilityTimeout = intArg(args.visibility_timeout, "visibility_timeout");
        // Receiving changes what the queue hands out next, so a receive that may
        // have gone through is not sent again.
        const res = this.send("ReceiveMessage", req, false);
        const messages: SQSMessage[] = (res.Messages ?? []).map((m: any) => ({
            MessageId: m.MessageId ?? "",
            ReceiptHandle: m.ReceiptHandle ?? "",
            MD5OfBody: m.MD5OfBody,
            Body: m.Body ?? "",
            Attributes: m.Attributes ?? {},
            MessageAttributes: m.MessageAttributes ?? {},
        }));
        cli.output(`Received ${messages.length} messages`);
        cli.output(JSON.stringify(messages, null, 2));
        if (args?.delete === "true" || (args?.delete as unknown) === true) {
            for (const m of messages) {
                try {
                    this.send("DeleteMessage", { QueueUrl: url, ReceiptHandle: m.ReceiptHandle }, true);
                } catch (e) {
                    if (awsErrorType(e) !== "ReceiptHandleIsInvalid") throw e;
                }
            }
            cli.output(`Deleted ${messages.length} messages`);
        }
    }

    /** Deletes every message in the queue (PurgeQueue; takes up to 60 seconds). */
    @action("purge-messages")
    purgeQueue(_args?: Args): void {
        const url = this.requireQueue();
        try {
            this.send("PurgeQueue", { QueueUrl: url }, true);
            cli.output(`Purging queue ${this.state.queue_name}; it takes up to 60 seconds`);
        } catch (e) {
            if (awsErrorType(e) !== "PurgeQueueInProgress") throw e;
            cli.output(`Queue ${this.state.queue_name} is being purged already (one purge per 60 seconds)`);
        }
    }

    @action("get-statistics")
    getQueueStatistics(_args?: Args): void {
        const url = this.requireQueue();
        const a = this.queueAttributes(url, [
            "ApproximateNumberOfMessages",
            "ApproximateNumberOfMessagesNotVisible",
            "ApproximateNumberOfMessagesDelayed",
            "CreatedTimestamp",
            "LastModifiedTimestamp",
            "QueueArn",
        ]);
        const statistics = {
            approximateNumberOfMessages: parseInt(a.ApproximateNumberOfMessages || "0", 10),
            approximateNumberOfMessagesNotVisible: parseInt(a.ApproximateNumberOfMessagesNotVisible || "0", 10),
            approximateNumberOfMessagesDelayed: parseInt(a.ApproximateNumberOfMessagesDelayed || "0", 10),
            createdTimestamp: parseInt(a.CreatedTimestamp || "0", 10),
            lastModifiedTimestamp: parseInt(a.LastModifiedTimestamp || "0", 10),
            queueArn: a.QueueArn ?? this.state.queue_arn,
        };
        cli.output(JSON.stringify(statistics, null, 2));
    }

    @action("get-attributes")
    getAttributes(_args?: Args): void {
        const url = this.requireQueue();
        cli.output(JSON.stringify(this.queueAttributes(url), null, 2));
    }

    // ==================== COST ESTIMATION ====================

    /**
     * Requests the queue was billed for in the last 30 days, from CloudWatch:
     * messages sent, received and deleted, and empty receives. Undefined if
     * CloudWatch cannot be read.
     */
    private monthlyRequests(): { sent: number; received: number; deleted: number; empty: number } | string {
        const name = this.state.queue_name;
        if (!name) return "queue not created";
        const region = this.region;
        const now = Date.now();
        const end = new Date(now - (now % 3600000)).toISOString();
        const start = new Date(Date.parse(end) - 30 * 86400000).toISOString();
        const metric = (metricName: string): number => {
            const query = [
                "Action=GetMetricStatistics",
                "Version=2010-08-01",
                "Namespace=AWS%2FSQS",
                `MetricName=${encodeURIComponent(metricName)}`,
                `StartTime=${encodeURIComponent(start)}`,
                `EndTime=${encodeURIComponent(end)}`,
                "Period=2592000",
                "Statistics.member.1=Sum",
                "Dimensions.member.1.Name=QueueName",
                `Dimensions.member.1.Value=${encodeURIComponent(name)}`,
            ];
            // A form POST, as SNS does: the time window goes in the body, not the URL.
            const url = `https://monitoring.${region}.amazonaws.com/`;
            const form = query.join("&");
            const body = retry(() => {
                const resp = aws.post(url, {
                    service: "monitoring",
                    region,
                    headers: { "Content-Type": "application/x-www-form-urlencoded" },
                    body: form,
                });
                if (!resp || !resp.statusCode) throw cwFailure(`CloudWatch ${metricName}: ${resp?.error ?? "no response"}`, "transport", 0, url);
                if (resp.statusCode !== 200) throw cwFailure(`CloudWatch ${metricName}: ${resp.statusCode}`, "status", resp.statusCode, url);
                if ((resp.body ?? "").indexOf("GetMetricStatisticsResponse") < 0) throw cwFailure(`CloudWatch ${metricName}: unexpected answer`, "malformed", 200, url);
                return resp.body;
            }, { when: (e) => isRetryable(e, "GET"), what: `CloudWatch ${metricName}`, budgetMs: 10000 });
            let sum = 0;
            const re = /<Sum>([^<]+)<\/Sum>/g;
            let m: RegExpExecArray | null;
            while ((m = re.exec(body)) !== null) sum += parseFloat(m[1]) || 0;
            return sum;
        };
        try {
            return {
                sent: metric("NumberOfMessagesSent"),
                received: metric("NumberOfMessagesReceived"),
                deleted: metric("NumberOfMessagesDeleted"),
                empty: metric("NumberOfEmptyReceives"),
            };
        } catch (e) {
            return e instanceof Error ? e.message : String(e);
        }
    }

    /**
     * The request price bands for this queue's type in its region, from the
     * AWS Price List API; FALLBACK_PRICES (us-east-1) when it cannot be read.
     */
    private priceTiers(): { tiers: PriceTier[]; source: string } {
        const queueType = this.isFifo() ? QUEUE_TYPE_FIFO : QUEUE_TYPE_STANDARD;
        const fallback = (why: string) => ({
            tiers: FALLBACK_PRICES[queueType],
            source: `built-in us-east-1 prices from the AWS Price List, 2026-12-10 (${why})`,
        });
        try {
            const resp = aws.post("https://api.pricing.us-east-1.amazonaws.com/", {
                service: "pricing",
                region: "us-east-1",
                headers: {
                    "Content-Type": "application/x-amz-json-1.1",
                    "X-Amz-Target": "AWSPriceListService.GetProducts",
                },
                body: JSON.stringify({
                    ServiceCode: "AWSQueueService",
                    Filters: [
                        { Type: "TERM_MATCH", Field: "regionCode", Value: this.region },
                        { Type: "TERM_MATCH", Field: "queueType", Value: queueType },
                        { Type: "TERM_MATCH", Field: "group", Value: "SQS-APIRequest-Tier1" },
                    ],
                    MaxResults: 10,
                }),
            });
            if (!resp || resp.statusCode !== 200) return fallback(`Price List API answered ${resp?.statusCode || resp?.error || "nothing"}`);
            const tiers = parsePriceTiers(resp.body || "{}");
            if (tiers.length === 0 || !tiers.some((t) => t.price > 0)) return fallback(`Price List API has no ${queueType} request price for ${this.region}`);
            return { tiers, source: "AWS Price List API" };
        } catch (_e) {
            return fallback("Price List API answer could not be read");
        }
    }

    /** The queue's estimated monthly cost and what it is made of. */
    private estimate() {
        const prices = this.priceTiers();
        const got = this.monthlyRequests();
        const usage = typeof got === "string" ? undefined : got;
        const requests = usage ? usage.sent + usage.received + usage.deleted + usage.empty : 0;
        return { prices, usage, why: typeof got === "string" ? got : "", requests, monthly: tieredCost(requests, prices.tiers) };
    }

    /**
     * Get detailed cost estimate for the SQS queue
     */
    @action("get-cost-estimate")
    getCostEstimate(_args?: Args): void {
        this.requireQueue();
        const fifo = this.isFifo();
        const e = this.estimate();
        const first = e.prices.tiers[0]?.price ?? 0;
        cli.output(`Cost estimate for SQS queue ${this.state.queue_name}`);
        if (this.state.existing) cli.output(`The queue was adopted (adopt: true): it is someone else's, and its cost is not counted as this entity's`);
        cli.output(`Queue type: ${fifo ? "FIFO" : "Standard"}`);
        cli.output(`Region: ${this.region}`);
        cli.output(`Prices: ${e.prices.source}`);
        cli.output(`  ${fifo ? "FIFO" : "Standard"} requests: $${(first * 1e6).toFixed(2)} per million`);
        if (e.usage) {
            cli.output(`Usage in the last 30 days (CloudWatch):`);
            cli.output(`  Messages sent: ${e.usage.sent}`);
            cli.output(`  Messages received: ${e.usage.received}`);
            cli.output(`  Messages deleted: ${e.usage.deleted}`);
            cli.output(`  Empty receives: ${e.usage.empty}`);
            cli.output(`  Requests: ${e.requests}`);
        } else {
            cli.output(`Usage: CloudWatch metrics unavailable (${e.why}); usage costs not included`);
        }
        cli.output(`ESTIMATED MONTHLY COST: $${e.monthly.toFixed(2)}`);
        cli.output(`Notes:`);
        cli.output(`  - SQS is billed per request; a queue has no fixed monthly cost`);
        cli.output(`  - Each 64 KiB chunk of a payload is billed as one request; batched calls count once per call, so this is an approximation`);
        cli.output(`  - The free tier (1 million requests a month per account) is not deducted`);
        cli.output(`  - KMS requests for queues encrypted with a customer key, and data transfer, are not included`);
    }

    /**
     * Returns cost information in standardized format for Monk's billing system.
     */
    @action("costs")
    costs(_args?: Args): void {
        // An adopted queue is someone else's, and billed to them.
        if (!this.state.queue_url || this.state.existing) {
            cli.output(JSON.stringify({ type: "aws-sqs-queue", costs: { month: { amount: "0", currency: "USD" } } }));
            return;
        }
        try {
            const e = this.estimate();
            cli.output(JSON.stringify({ type: "aws-sqs-queue", costs: { month: { amount: e.monthly.toFixed(2), currency: "USD" } } }));
        } catch (err) {
            cli.output(JSON.stringify({ type: "aws-sqs-queue", costs: { month: { amount: "0", currency: "USD", error: (err as Error).message } } }));
        }
    }
}

/** An integer action argument. */
function intArg(v: unknown, name: string): number {
    const n = typeof v === "number" ? v : parseInt(String(v), 10);
    if (isNaN(n)) throw new Error(`${name} must be a number, not ${v}`);
    return n;
}

function clamp(n: number, lo: number, hi: number): number {
    return Math.min(Math.max(n, lo), hi);
}

function cwFailure(message: string, kind: string, status: number, url: string): Error {
    const err = new Error(message) as Error & Record<string, unknown>;
    err.kind = kind;
    err.status = status;
    err.method = "GET";
    err.url = url;
    err.body = "";
    err.headers = {};
    return err;
}
