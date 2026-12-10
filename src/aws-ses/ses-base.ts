import { MonkEntity } from "monkec/base";
import { retry, isRetryable, httpFailure } from "monkec/resilience";
import aws from "cloud/aws";

export interface AWSSESDefinition {
    /** @description AWS region for SES operations, e.g. us-east-1 */
    region: string;
}

export interface AWSSESState {
    /** @description Indicates if the resource pre-existed before this entity managed it; such resources are left unchanged and in place on delete */
    existing: boolean;
}

/** The tag that says which Monk entity made an identity or configuration set. */
export const OWNER_TAG = "monk.io/owner";

/** An SES v2 tag, as the API sends and takes it. */
export interface SESTag {
    Key: string;
    Value: string;
}

/** The AWS error type of a failed SES call, e.g. NotFoundException. */
export function sesErrorType(err: unknown): string | undefined {
    const code = (err as any)?.code;
    return typeof code === "string" ? code : undefined;
}

/** Whether err says the identity or configuration set named in the call does not exist. */
export function isNotFound(err: unknown): boolean {
    return httpFailure(err)?.status === 404 || sesErrorType(err) === "NotFoundException";
}

/** A response header by name in any case. */
function headerValue(headers: Record<string, string> | undefined, name: string): string | undefined {
    const want = name.toLowerCase();
    for (const k of Object.keys(headers ?? {})) if (k.toLowerCase() === want) return headers![k];
    return undefined;
}

/** An Error shaped as monkec/resilience reads failed requests. */
export function failure(message: string, kind: string, status: number, method: string, url: string, body: string, headers: Record<string, string>, code?: string): Error {
    const err: any = new Error(message);
    err.kind = kind;
    err.status = status;
    err.method = method;
    err.url = url;
    err.body = body;
    err.headers = headers;
    if (code) err.code = code;
    return err;
}

/**
 * One signed request to the SES v2 API (REST, JSON) at
 * https://email.<region>.amazonaws.com. Answers with the parsed JSON body
 * ({} when empty); any status of 300 or more is thrown as an Error
 * monkec/resilience understands, with the AWS error type as code.
 */
export function sesCall(region: string, method: string, path: string, body?: unknown): any {
    const url = `https://email.${region}.amazonaws.com${path}`;
    const options: any = { service: "email", region, headers: {}, timeout: 30 };
    if (body !== undefined) {
        options.headers["Content-Type"] = "application/json";
        options.body = JSON.stringify(body);
    }
    let resp: any;
    try {
        if (method === "GET") resp = aws.get(url, options);
        else if (method === "POST") resp = aws.post(url, options);
        else if (method === "PUT") resp = aws.put(url, options);
        else if (method === "DELETE") resp = aws.delete(url, options);
        else throw new Error(`Unsupported HTTP method: ${method}`);
    } catch (e) {
        throw failure(`SES ${method} ${path} failed: ${e instanceof Error ? e.message : String(e)}`, "transport", 0, method, url, "", {});
    }
    if (!resp || !resp.statusCode) {
        throw failure(`SES ${method} ${path} failed: ${resp?.error ?? "no response"}`, "transport", 0, method, url, "", {});
    }
    const headers = resp.headers ?? {};
    const text: string = resp.body ?? "";
    if (resp.statusCode >= 300) {
        let type = headerValue(headers, "x-amzn-errortype")?.split(":")[0];
        let message = "";
        try {
            const parsed = JSON.parse(text || "{}");
            message = parsed.message ?? parsed.Message ?? "";
            type = type || (typeof parsed.__type === "string" ? parsed.__type.split("#").pop() : undefined);
        } catch (_e) {
            message = text.slice(0, 200);
        }
        throw failure(
            `SES ${method} ${path} failed: ${resp.statusCode}${type ? ` ${type}` : ""}${message ? `: ${message}` : ""}`,
            "status", resp.statusCode, method, url, text, headers, type,
        );
    }
    if (!text) return {};
    try {
        const parsed = JSON.parse(text);
        if (parsed === null || typeof parsed !== "object") throw new Error("not an object");
        return parsed;
    } catch (_e) {
        // A garbled answer must not read as an empty one.
        throw failure(`SES ${method} ${path} answered with a body that is not JSON`, "malformed", resp.statusCode, method, url, text, headers);
    }
}

/** The value of tag key in an SES tag list. */
export function tagValue(tags: SESTag[] | undefined, key: string): string | undefined {
    for (const t of tags ?? []) if (t?.Key === key) return t.Value;
    return undefined;
}

/**
 * Base for SES entities: calls to the SES v2 API, signed with the Monk
 * cluster's AWS credentials.
 */
export abstract class AWSSESEntity<
    TDefinition extends AWSSESDefinition,
    TState extends AWSSESState
> extends MonkEntity<TDefinition, TState> {

    protected get region(): string {
        return this.definition.region;
    }

    /** Every update compares with SES, so changes made outside Monk are put right. */
    protected override isIdempotentUpdateEnabled(): boolean {
        return false;
    }

    /**
     * Sends an SES call, retrying what is safe to send again: anything
     * refused for now (429, 503) and, for GET, PUT and DELETE, calls that
     * may have gone through. A POST is never sent again after that.
     */
    protected send(method: string, path: string, body?: unknown): any {
        return retry(() => sesCall(this.region, method, path, body), {
            when: (e) => isRetryable(e, method),
            what: `SES ${method} ${path}`,
            budgetMs: 30000,
        });
    }

    /** GET path, or undefined if SES says it does not exist. */
    protected find(path: string): any | undefined {
        try {
            return this.send("GET", path);
        } catch (e) {
            if (isNotFound(e)) return undefined;
            throw e;
        }
    }

    /**
     * GET path, retried as a read; something just made may answer 404 for a
     * moment, so that is retried too.
     */
    protected read(path: string): any {
        return retry(() => this.send("GET", path), {
            when: (e) => isNotFound(e) || isRetryable(e, "GET"),
            what: `SES GET ${path}`,
            attempts: 4,
            delayMs: 1000,
            budgetMs: 15000,
        });
    }

    /** The owner tag for what this entity creates; none when it has no path. */
    protected ownerTags(): SESTag[] {
        return this.path ? [{ Key: OWNER_TAG, Value: this.path }] : [];
    }

    /** Whether a resource with these tags was made by this entity. */
    protected madeByThis(tags: SESTag[] | undefined): boolean {
        return !!this.path && tagValue(tags, OWNER_TAG) === this.path;
    }
}
