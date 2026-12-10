/**
 * Common helpers for the AWS SQS entities.
 */

export interface QueueAttributes {
    DelaySeconds?: number;
    MaximumMessageSize?: number;
    MessageRetentionPeriod?: number;
    Policy?: string;
    ReceiveMessageWaitTimeSeconds?: number;
    VisibilityTimeout?: number;
    FifoQueue?: boolean;
    ContentBasedDeduplication?: boolean;
    KmsMasterKeyId?: string;
    KmsDataKeyReusePeriodSeconds?: number;
    RedrivePolicy?: {
        deadLetterTargetArn: string;
        maxReceiveCount: number;
    };
    RedriveAllowPolicy?: {
        redrivePermission: string;
        sourceQueueArns?: string[];
    };
    SqsManagedSseEnabled?: boolean;
}

export interface SQSMessage {
    MessageId: string;
    ReceiptHandle: string;
    MD5OfBody?: string;
    Body: string;
    Attributes?: Record<string, string>;
    MessageAttributes?: Record<string, unknown>;
}

/**
 * Whether name is a valid queue name: 1-80 characters of letters, digits,
 * hyphens and underscores, with a .fifo suffix for FIFO queues (the suffix
 * counts towards the 80).
 */
export function validateQueueName(name: string): boolean {
    if (!name || name.length > 80) return false;
    return /^[a-zA-Z0-9_-]+(\.fifo)?$/.test(name);
}

/** Whether a queue name is a FIFO queue's. */
export function isFifoQueue(queueName: string): boolean {
    return queueName.endsWith(".fifo");
}

/** The queue name in a queue URL. */
export function extractQueueNameFromUrl(queueUrl: string): string {
    const parts = queueUrl.split("/");
    return parts[parts.length - 1];
}

/** The partition of an AWS region: aws, aws-cn or aws-us-gov. */
export function partitionOf(region: string): string {
    if (region.startsWith("cn-")) return "aws-cn";
    if (region.startsWith("us-gov-")) return "aws-us-gov";
    return "aws";
}

/**
 * The queue ARN for a queue URL (https://sqs.<region>.amazonaws.com/<account>/<name>),
 * or undefined if the URL is not one.
 */
export function queueArnFromUrl(queueUrl: string, region: string): string | undefined {
    const m = /^https?:\/\/[^/]+\/(\d{12})\/([^/?#]+)$/.exec(queueUrl);
    if (!m) return undefined;
    return `arn:${partitionOf(region)}:sqs:${region}:${m[1]}:${m[2]}`;
}

/** Converts typed queue attributes to the strings the SQS API takes. */
export function convertAttributesToApiFormat(attributes: QueueAttributes): Record<string, string> {
    const api: Record<string, string> = {};
    for (const [name, value] of Object.entries(attributes)) {
        if (value === undefined || value === null) continue;
        if (name === "RedrivePolicy" || name === "RedriveAllowPolicy") {
            const v: Record<string, unknown> = {};
            for (const [k, x] of Object.entries(value as Record<string, unknown>)) if (x !== undefined) v[k] = x;
            api[name] = JSON.stringify(v);
        } else {
            api[name] = String(value);
        }
    }
    return api;
}

/**
 * Whether a desired attribute value matches what AWS reports. JSON
 * attributes are compared by content, as AWS may reformat them.
 */
export function sameAttribute(name: string, want: string, have: string | undefined): boolean {
    if (have === undefined) return false;
    if (want === have) return true;
    if (name === "RedrivePolicy" || name === "RedriveAllowPolicy" || name === "Policy") {
        try {
            return canonical(JSON.parse(want)) === canonical(JSON.parse(have));
        } catch (_e) {
            return false;
        }
    }
    return false;
}

/** JSON with object keys sorted and numeric strings as numbers, for comparing. */
function canonical(v: unknown): string {
    if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
    if (v !== null && typeof v === "object") {
        const o = v as Record<string, unknown>;
        return `{${Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`).join(",")}}`;
    }
    if (typeof v === "string" && /^-?\d+(\.\d+)?$/.test(v)) return v;
    return JSON.stringify(v);
}

/**
 * A map of tags as given: Monk keeps a definition's maps as a tree, so a
 * key with slashes comes back nested, and is joined up here.
 */
export function flatStrings(m: Record<string, any> | undefined, prefix = ""): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(m ?? {})) {
        const key = prefix ? `${prefix}/${k}` : k;
        if (v !== null && typeof v === "object" && !Array.isArray(v)) Object.assign(out, flatStrings(v, key));
        else if (v !== undefined && v !== null) out[key] = String(v);
    }
    return out;
}

/** A message deduplication ID for a FIFO send (at most 128 characters). */
export function generateMessageDeduplicationId(): string {
    const random = Math.floor(Math.random() * 0x100000000).toString(16).padStart(8, "0");
    return `monk-${Date.now()}-${random}`;
}

/** Defaults set on every queue, as before (AWS's own defaults for these). */
export const DEFAULT_STANDARD_QUEUE_ATTRIBUTES: QueueAttributes = {
    DelaySeconds: 0,
    MaximumMessageSize: 262144, // 256 KiB
    MessageRetentionPeriod: 345600, // 4 days
    ReceiveMessageWaitTimeSeconds: 0,
    VisibilityTimeout: 30,
};

export const DEFAULT_FIFO_QUEUE_ATTRIBUTES: QueueAttributes = {
    ...DEFAULT_STANDARD_QUEUE_ATTRIBUTES,
    FifoQueue: true,
    ContentBasedDeduplication: false,
};

// ==================== Pricing ====================

/** One band of a tiered price: requests from begin to end cost price each. */
export interface PriceTier {
    begin: number;
    end: number;
    price: number;
}

/** The Price List queueType of each kind of queue. */
export const QUEUE_TYPE_STANDARD = "Standard";
export const QUEUE_TYPE_FIFO = "FIFO (first-in, first-out)";

/**
 * SQS request prices (USD per request, us-east-1) used when the AWS Price
 * List API cannot be read. From GetProducts for AWSQueueService, regionCode
 * us-east-1, read 2026-12-10: $0.40/$0.30/$0.24 per million standard
 * requests and $0.50/$0.40/$0.35 per million FIFO requests, in bands of
 * 100 billion requests a month.
 */
export const FALLBACK_PRICES: Record<string, PriceTier[]> = {
    [QUEUE_TYPE_STANDARD]: [
        { begin: 0, end: 100e9, price: 0.0000004 },
        { begin: 100e9, end: 200e9, price: 0.0000003 },
        { begin: 200e9, end: Infinity, price: 0.00000024 },
    ],
    [QUEUE_TYPE_FIFO]: [
        { begin: 0, end: 100e9, price: 0.0000005 },
        { begin: 100e9, end: 200e9, price: 0.0000004 },
        { begin: 200e9, end: Infinity, price: 0.00000035 },
    ],
};

/** The cost of units under tiered prices. */
export function tieredCost(units: number, tiers: PriceTier[]): number {
    let cost = 0;
    for (const t of tiers) {
        if (units <= t.begin) break;
        cost += (Math.min(units, t.end) - t.begin) * t.price;
    }
    return cost;
}

/** The OnDemand price bands of a Price List API GetProducts answer. */
export function parsePriceTiers(body: string): PriceTier[] {
    const data = JSON.parse(body);
    const tiers: PriceTier[] = [];
    for (const item of data.PriceList ?? []) {
        const product = typeof item === "string" ? JSON.parse(item) : item;
        const terms = product?.terms?.OnDemand ?? {};
        for (const term of Object.values(terms) as { priceDimensions?: Record<string, any> }[]) {
            for (const dim of Object.values(term.priceDimensions ?? {})) {
                const price = parseFloat(dim.pricePerUnit?.USD ?? "");
                const begin = parseFloat(dim.beginRange ?? "0");
                const end = dim.endRange === "Inf" || dim.endRange === undefined ? Infinity : parseFloat(dim.endRange);
                if (isNaN(price) || isNaN(begin) || isNaN(end)) continue;
                tiers.push({ begin, end, price });
            }
        }
    }
    tiers.sort((a, b) => a.begin - b.begin);
    return tiers;
}
