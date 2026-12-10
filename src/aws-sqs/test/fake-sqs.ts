// A fake SQS JSON API (X-Amz-Target: AmazonSQS.<Action>) for the aws-sqs
// package's tests. Every call is a POST to / in us-east-1. CreateQueue with
// the name and attributes of a queue that exists returns that queue, and
// with other attributes fails with QueueNameExists, as SQS does.
import { fakeApi, json, Request, Response } from "monk/test";

export const SQS = "https://sqs.us-east-1.amazonaws.com";
const ACCOUNT = "123456789012";

export interface FakeMessage {
    MessageId: string;
    Body: string;
    GroupId?: string;
    DedupId?: string;
    /** Receipt handle while in flight. */
    receipt?: string;
}

export interface FakeQueue {
    name: string;
    url: string;
    attributes: Record<string, string>;
    tags: Record<string, string>;
    messages: FakeMessage[];
    dedup: Set<string>;
    /** A purge ran (SQS allows one per 60 seconds). */
    purged?: boolean;
}

export interface SqsState {
    queues: Map<string, FakeQueue>; // by name
    next: number;
    /** The calls that changed something, in order: "CreateQueue jobs", ... */
    changes: string[];
}

const DEFAULTS: Record<string, string> = {
    DelaySeconds: "0",
    MaximumMessageSize: "1048576",
    MessageRetentionPeriod: "345600",
    ReceiveMessageWaitTimeSeconds: "0",
    VisibilityTimeout: "30",
    SqsManagedSseEnabled: "true",
};

function error(type: string, message: string, status = 400): Response {
    return json(status, { __type: `com.amazonaws.sqs#${type}`, message });
}

function header(req: Request, name: string): string {
    for (const k of Object.keys(req.headers ?? {})) if (k.toLowerCase() === name) return req.headers[k];
    return "";
}

function byUrl(s: SqsState, url: string): FakeQueue | undefined {
    for (const q of s.queues.values()) if (q.url === url) return q;
    return undefined;
}

function sameAttributes(q: FakeQueue, attrs: Record<string, string>): boolean {
    for (const [k, v] of Object.entries(attrs)) if ((q.attributes[k] ?? DEFAULTS[k]) !== v) return false;
    return true;
}

function call(s: SqsState, req: Request): Response {
    if (header(req, "content-type") !== "application/x-amz-json-1.0") return error("InvalidParameterValue", "expected application/x-amz-json-1.0");
    const action = header(req, "x-amz-target").replace(/^AmazonSQS\./, "");
    const b = req.json();
    const q = b.QueueUrl ? byUrl(s, b.QueueUrl) : undefined;
    const missing = () => error("QueueDoesNotExist", "The specified queue does not exist.");
    switch (action) {
        case "CreateQueue": {
            const name: string = b.QueueName;
            const attrs: Record<string, string> = b.Attributes ?? {};
            const old = s.queues.get(name);
            if (old) {
                if (!sameAttributes(old, attrs)) return error("QueueNameExists", "A queue already exists with the same name and a different value for attribute(s)");
                return json(200, { QueueUrl: old.url });
            }
            const fifo = name.endsWith(".fifo");
            if (fifo !== (attrs.FifoQueue === "true")) return error("InvalidParameterValue", "The name of a FIFO queue can only include alphanumeric characters, hyphens, or underscores, must end with .fifo suffix");
            if (!fifo && attrs.ContentBasedDeduplication !== undefined) return error("InvalidAttributeName", "Unknown Attribute ContentBasedDeduplication.");
            const nq: FakeQueue = {
                name,
                url: `${SQS}/${ACCOUNT}/${name}`,
                attributes: { ...DEFAULTS, ...attrs, QueueArn: `arn:aws:sqs:us-east-1:${ACCOUNT}:${name}`, CreatedTimestamp: "1700000000" },
                tags: { ...(b.tags ?? {}) },
                messages: [],
                dedup: new Set(),
            };
            s.queues.set(name, nq);
            s.changes.push(`CreateQueue ${name}`);
            return json(200, { QueueUrl: nq.url });
        }
        case "GetQueueUrl": {
            const found = s.queues.get(b.QueueName);
            if (!found) return missing();
            return json(200, { QueueUrl: found.url });
        }
        case "GetQueueAttributes": {
            if (!q) return missing();
            const names: string[] = b.AttributeNames ?? [];
            const all = {
                ...q.attributes,
                ApproximateNumberOfMessages: String(q.messages.filter((m) => !m.receipt).length),
                ApproximateNumberOfMessagesNotVisible: String(q.messages.filter((m) => m.receipt).length),
                ApproximateNumberOfMessagesDelayed: "0",
            };
            const out: Record<string, string> = {};
            for (const [k, v] of Object.entries(all)) if (names.indexOf("All") >= 0 || names.indexOf(k) >= 0) out[k] = v;
            return json(200, { Attributes: out });
        }
        case "SetQueueAttributes": {
            if (!q) return missing();
            for (const k of Object.keys(b.Attributes ?? {})) {
                if (k === "FifoQueue" || k === "QueueArn") return error("InvalidAttributeName", `Unknown Attribute ${k}.`);
            }
            Object.assign(q.attributes, b.Attributes);
            s.changes.push(`SetQueueAttributes ${q.name} ${Object.keys(b.Attributes ?? {}).sort().join(",")}`);
            return json(200, {});
        }
        case "ListQueueTags":
            if (!q) return missing();
            return json(200, Object.keys(q.tags).length ? { Tags: q.tags } : {});
        case "TagQueue":
            if (!q) return missing();
            Object.assign(q.tags, b.Tags ?? {});
            s.changes.push(`TagQueue ${q.name} ${Object.keys(b.Tags ?? {}).sort().join(",")}`);
            return json(200, {});
        case "UntagQueue":
            if (!q) return missing();
            for (const k of b.TagKeys ?? []) delete q.tags[k];
            s.changes.push(`UntagQueue ${q.name} ${(b.TagKeys ?? []).join(",")}`);
            return json(200, {});
        case "DeleteQueue":
            if (!q) return missing();
            s.queues.delete(q.name);
            s.changes.push(`DeleteQueue ${q.name}`);
            return json(200, {});
        case "SendMessage": {
            if (!q) return missing();
            const fifo = q.attributes.FifoQueue === "true";
            if (fifo && !b.MessageGroupId) return error("MissingParameter", "The request must contain the parameter MessageGroupId.");
            let dedup: string | undefined = b.MessageDeduplicationId;
            if (fifo && !dedup) {
                if (q.attributes.ContentBasedDeduplication !== "true") return error("InvalidParameterValue", "The queue should either have ContentBasedDeduplication enabled or MessageDeduplicationId provided explicitly");
                dedup = `content:${b.MessageBody}`;
            }
            const id = `msg-${++s.next}`;
            if (fifo && dedup && q.dedup.has(dedup)) return json(200, { MessageId: id, SequenceNumber: String(s.next) });
            if (dedup) q.dedup.add(dedup);
            q.messages.push({ MessageId: id, Body: b.MessageBody, GroupId: b.MessageGroupId, DedupId: dedup });
            s.changes.push(`SendMessage ${q.name}`);
            return json(200, fifo ? { MessageId: id, MD5OfMessageBody: "x", SequenceNumber: String(s.next) } : { MessageId: id, MD5OfMessageBody: "x" });
        }
        case "ReceiveMessage": {
            if (!q) return missing();
            const max = b.MaxNumberOfMessages ?? 1;
            const out = [];
            for (const m of q.messages) {
                if (out.length >= max) break;
                if (m.receipt) continue;
                m.receipt = `rh-${++s.next}`;
                out.push({ MessageId: m.MessageId, ReceiptHandle: m.receipt, MD5OfBody: "x", Body: m.Body, Attributes: { SentTimestamp: "1700000000000" } });
            }
            if (out.length) s.changes.push(`ReceiveMessage ${q.name} ${out.length}`);
            return json(200, out.length ? { Messages: out } : {});
        }
        case "DeleteMessage": {
            if (!q) return missing();
            const i = q.messages.findIndex((m) => m.receipt === b.ReceiptHandle);
            if (i >= 0) {
                q.messages.splice(i, 1);
                s.changes.push(`DeleteMessage ${q.name}`);
            }
            return json(200, {});
        }
        case "PurgeQueue":
            if (!q) return missing();
            if (q.purged) return error("PurgeQueueInProgress", "Only one PurgeQueue operation on the queue is allowed every 60 seconds.", 403);
            q.messages = [];
            q.purged = true;
            s.changes.push(`PurgeQueue ${q.name}`);
            return json(200, {});
        default:
            return error("UnsupportedOperation", `unknown operation ${action}`);
    }
}

export const sqs = fakeApi<SqsState>(SQS, () => {
    const st: SqsState = { queues: new Map(), next: 0, changes: [] };
    return { state: st, routes: { "POST /": (req) => call(st, req) } };
});

/** A queue made outside Monk, without an owner tag. */
export function preexisting(s: SqsState, name: string, attributes: Record<string, string> = {}): FakeQueue {
    const q: FakeQueue = {
        name,
        url: `${SQS}/${ACCOUNT}/${name}`,
        attributes: { ...DEFAULTS, ...attributes, QueueArn: `arn:aws:sqs:us-east-1:${ACCOUNT}:${name}` },
        tags: { team: "someone-else" },
        messages: [],
        dedup: new Set(),
    };
    s.queues.set(name, q);
    return q;
}
