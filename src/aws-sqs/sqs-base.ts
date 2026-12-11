import { MonkEntity } from "monkec/base";
import { retry, isRetryable } from "monkec/resilience";
import aws from "cloud/aws";

/**
 * Where an SQS resource lives.
 * @interface AWSSQSDefinition
 */
export interface AWSSQSDefinition {
    /** @description AWS region for the queue, e.g. us-east-1 */
    region: string;
}

/**
 * State every SQS entity keeps.
 * @interface AWSSQSState
 */
export interface AWSSQSState {
    /** @description Someone else made the queue and the definition adopts it: Monk never changes or deletes it */
    existing?: boolean;
    /** @description Queue name */
    queue_name?: string;
    /** @description Queue URL */
    queue_url?: string;
    /** @description Queue ARN */
    queue_arn?: string;
}

/** The AWS error type of a failed request, e.g. QueueDoesNotExist. */
export function awsErrorType(err: unknown): string | undefined {
    const code = (err as any)?.code;
    return typeof code === "string" ? code : undefined;
}

/** Whether err says the queue does not exist (or was deleted). */
export function isQueueMissing(err: unknown): boolean {
    const t = awsErrorType(err);
    return t === "QueueDoesNotExist" || t === "AWS.SimpleQueueService.NonExistentQueue";
}

/** AWS error types that say the request was refused for now, not carried out. */
const THROTTLED = ["RequestThrottled", "ThrottlingException", "OverLimit", "KmsThrottled"];

/**
 * Base for SQS entities: calls to the SQS JSON API (X-Amz-Target:
 * AmazonSQS.<Action>, application/x-amz-json-1.0), signed with the Monk
 * cluster's AWS credentials. Every call goes to the regional endpoint; the
 * queue is named by QueueUrl in the body.
 */
export abstract class AWSSQSEntity<TDefinition extends AWSSQSDefinition, TState extends AWSSQSState> extends MonkEntity<TDefinition, TState> {
    protected get region(): string {
        return this.definition.region;
    }

    /**
     * Sends one call and returns its JSON. A failure is thrown as an Error
     * monkec/resilience understands, with the AWS error type as code.
     */
    protected call(action: string, body: Record<string, unknown>): any {
        const region = this.region;
        if (!region) throw new Error("region is required");
        const url = `https://sqs.${region}.amazonaws.com/`;
        let resp;
        try {
            resp = aws.post(url, {
                service: "sqs",
                region,
                headers: {
                    "X-Amz-Target": `AmazonSQS.${action}`,
                    "Content-Type": "application/x-amz-json-1.0",
                },
                body: JSON.stringify(body ?? {}),
            });
        } catch (e) {
            throw failure(`SQS ${action} failed: ${e instanceof Error ? e.message : String(e)}`, "transport", 0, url, "", {});
        }
        if (!resp || !resp.statusCode) {
            throw failure(`SQS ${action} failed: ${resp?.error ?? "no response"}`, "transport", 0, url, "", {});
        }
        if (resp.statusCode >= 300) {
            let type: string | undefined;
            let message = "";
            try {
                const parsed = JSON.parse(resp.body || "{}");
                type = typeof parsed.__type === "string" ? parsed.__type.split("#").pop() : undefined;
                message = parsed.message ?? parsed.Message ?? "";
            } catch (_e) {
                message = (resp.body || "").slice(0, 200);
            }
            const err = failure(`SQS ${action} failed: ${resp.statusCode}${type ? ` ${type}` : ""}${message ? `: ${message}` : ""}`, "status", resp.statusCode, url, resp.body ?? "", resp.headers ?? {});
            if (type) err.code = type;
            throw err;
        }
        if (!resp.body) return {};
        try {
            const parsed = JSON.parse(resp.body);
            if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
            return parsed;
        } catch (_e) {
            throw failure(`SQS ${action} answered with a body that is not JSON`, "malformed", resp.statusCode, url, resp.body, resp.headers ?? {});
        }
    }

    /**
     * Sends a call, retrying what is safe to send again: anything refused
     * for now and, when idempotent, calls that may have gone through.
     */
    protected send(action: string, body: Record<string, unknown>, idempotent: boolean): any {
        return retry(() => this.call(action, body), {
            when: (e) => THROTTLED.indexOf(awsErrorType(e) ?? "") >= 0 || isRetryable(e, idempotent ? "PUT" : "POST"),
            what: `SQS ${action}`,
            budgetMs: 20000,
        });
    }

    /** The URL of the queue named name, or undefined if there is none. */
    protected findQueueUrl(name: string): string | undefined {
        try {
            const res = this.send("GetQueueUrl", { QueueName: name }, true);
            return typeof res.QueueUrl === "string" ? res.QueueUrl : undefined;
        } catch (e) {
            if (isQueueMissing(e)) return undefined;
            throw e;
        }
    }

    /** The queue's attributes (all of them unless names are given). */
    protected queueAttributes(queueUrl: string, names: string[] = ["All"]): Record<string, string> {
        const res = this.send("GetQueueAttributes", { QueueUrl: queueUrl, AttributeNames: names }, true);
        return (res.Attributes ?? {}) as Record<string, string>;
    }

    /** The queue's tags. */
    protected queueTags(queueUrl: string): Record<string, string> {
        const res = this.send("ListQueueTags", { QueueUrl: queueUrl }, true);
        return (res.Tags ?? {}) as Record<string, string>;
    }
}

function failure(message: string, kind: string, status: number, url: string, body: string, headers: Record<string, string>): any {
    const err: any = new Error(message);
    err.kind = kind;
    err.status = status;
    err.method = "POST";
    err.url = url;
    err.body = body;
    err.headers = headers;
    return err;
}
