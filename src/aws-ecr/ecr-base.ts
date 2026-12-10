import { MonkEntity } from "monkec/base";
import { retry, isRetryable } from "monkec/resilience";
import aws from "cloud/aws";

/**
 * Where an ECR resource lives.
 * @interface ECRDefinition
 */
export interface ECRDefinition {
    /**
     * @description AWS region, e.g. us-east-1
     */
    region: string;
}

/** The AWS error type of a failed request, e.g. RepositoryNotFoundException. */
export function awsErrorType(err: unknown): string | undefined {
    const code = (err as any)?.code;
    return typeof code === "string" ? code : undefined;
}

/** AWS error types that say the request was refused for now, not carried out. */
const THROTTLED = ["ThrottlingException", "TooManyRequestsException", "Throttling", "RequestLimitExceeded"];

/** Converts a map of tags to AWS's [{Key, Value}] list. */
export function tagList(tags: Record<string, string> | undefined): { Key: string; Value: string }[] {
    return Object.entries(tags ?? {}).map(([Key, Value]) => ({ Key, Value: String(Value) }));
}

/** Converts AWS's [{Key, Value}] list to a map. */
export function tagMap(list: { Key: string; Value: string }[] | undefined): Record<string, string> {
    const out: Record<string, string> = {};
    for (const t of list ?? []) out[t.Key] = t.Value;
    return out;
}

/**
 * A map of strings as given: Monk keeps a definition's maps as a tree, so a
 * key with slashes (monk.io/owner, aws:SourceArn/...) comes back nested, and
 * is joined up here.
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

/** An Error monkec/resilience understands (see httpFailure). */
export function failure(message: string, kind: string, status: number, url: string, body: string, headers: Record<string, string>): any {
    const err: any = new Error(message);
    err.kind = kind;
    err.status = status;
    err.method = "POST";
    err.url = url;
    err.body = body;
    err.headers = headers;
    return err;
}

/**
 * Base for ECR entities: calls to the ECR JSON API
 * (X-Amz-Target: AmazonEC2ContainerRegistry_V20150921.<Action>), signed
 * with the Monk cluster's AWS credentials.
 */
export abstract class ECREntity<D extends ECRDefinition, S extends object> extends MonkEntity<D, S> {
    /**
     * Sends one call and returns its JSON. A failure is thrown as an Error
     * monkec/resilience understands, with the AWS error type as code.
     */
    protected call(action: string, body: unknown): any {
        const region = this.definition.region;
        if (!region) throw new Error("region is required");
        const url = `https://api.ecr.${region}.amazonaws.com/`;
        let resp;
        try {
            resp = aws.post(url, {
                service: "api.ecr",
                region,
                headers: {
                    "X-Amz-Target": `AmazonEC2ContainerRegistry_V20150921.${action}`,
                    "Content-Type": "application/x-amz-json-1.1",
                },
                body: JSON.stringify(body ?? {}),
                timeout: 30,
            });
        } catch (e) {
            throw failure(`ECR ${action} failed: ${e instanceof Error ? e.message : String(e)}`, "transport", 0, url, "", {});
        }
        if (!resp || !resp.statusCode) {
            throw failure(`ECR ${action} failed: ${resp?.error ?? "no response"}`, "transport", 0, url, "", {});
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
            const err = failure(`ECR ${action} failed: ${resp.statusCode}${type ? ` ${type}` : ""}${message ? `: ${message}` : ""}`, "status", resp.statusCode, url, resp.body ?? "", resp.headers ?? {});
            if (type) err.code = type;
            throw err;
        }
        if (!resp.body) return {};
        try {
            return JSON.parse(resp.body);
        } catch (_e) {
            throw failure(`ECR ${action} answered with a body that is not JSON`, "malformed", resp.statusCode, url, resp.body, resp.headers ?? {});
        }
    }

    /**
     * Sends a call, retrying what is safe to send again: anything refused
     * for now, and, when idempotent, calls that may have gone through.
     */
    protected send(action: string, body: unknown, idempotent: boolean): any {
        return retry(() => this.call(action, body), {
            when: (e) => THROTTLED.indexOf(awsErrorType(e) ?? "") >= 0 || isRetryable(e, idempotent ? "PUT" : "POST"),
            what: `ECR ${action}`,
            budgetMs: 20000,
        });
    }
}
