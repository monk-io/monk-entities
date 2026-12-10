import { MonkEntity, action } from "monkec/base";
import { retry, isRetryable } from "monkec/resilience";
import aws from "cloud/aws";

// Re-export action decorator to avoid duplicate 'base' variable in compiled output
export { action };

/**
 * Base definition interface for AWS Glue Schema Registry entities.
 * @interface AWSGlueSchemaRegistryDefinition
 */
export interface AWSGlueSchemaRegistryDefinition {
    /** @description AWS region for the Schema Registry, e.g. us-east-1 */
    region: string;
}

/**
 * Base state interface for AWS Glue Schema Registry entities.
 * @interface AWSGlueSchemaRegistryState
 */
export interface AWSGlueSchemaRegistryState {
    /** @description The resource existed before this entity and was adopted; it is left in place on delete */
    existing?: boolean;
}

/** The tag (or, on schema versions, metadata key) that marks what an entity made. */
export const OWNER_TAG = "monk.io/owner";

/** The AWS error type of a failed Glue call, e.g. EntityNotFoundException. */
export function glueErrorType(err: unknown): string | undefined {
    const code = (err as any)?.code;
    return typeof code === "string" ? code : undefined;
}

/** Whether err says the registry, schema, version or metadata does not exist. */
export function isNotFound(err: unknown): boolean {
    return glueErrorType(err) === "EntityNotFoundException";
}

/** Whether err says the thing being created exists already. */
export function isAlreadyExists(err: unknown): boolean {
    return glueErrorType(err) === "AlreadyExistsException";
}

/** AWS error types that say the call was refused for now, not carried out. */
const REFUSED = ["ThrottlingException", "ConcurrentModificationException"];

/**
 * Base class for AWS Glue Schema Registry entities: calls to the Glue JSON
 * API (X-Amz-Target: AWSGlue.<Action>, application/x-amz-json-1.1), signed
 * with the Monk cluster's AWS credentials.
 */
export abstract class AWSGlueSchemaRegistryEntity<
    TDefinition extends AWSGlueSchemaRegistryDefinition,
    TState extends AWSGlueSchemaRegistryState
> extends MonkEntity<TDefinition, TState> {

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
        const url = `https://glue.${region}.amazonaws.com/`;
        let resp;
        try {
            resp = aws.post(url, {
                service: "glue",
                region,
                headers: {
                    "X-Amz-Target": `AWSGlue.${action}`,
                    "Content-Type": "application/x-amz-json-1.1",
                },
                body: JSON.stringify(body ?? {}),
                timeout: 30,
            });
        } catch (e) {
            throw failure(`Glue ${action} failed: ${e instanceof Error ? e.message : String(e)}`, "transport", 0, url, "", {});
        }
        if (!resp || !resp.statusCode) {
            throw failure(`Glue ${action} failed: ${resp?.error ?? "no response"}`, "transport", 0, url, "", {});
        }
        if (resp.statusCode >= 300) {
            let type: string | undefined;
            let message = "";
            try {
                const parsed = JSON.parse(resp.body || "{}");
                type = typeof parsed.__type === "string" ? parsed.__type.split("#").pop() : undefined;
                message = parsed.Message ?? parsed.message ?? "";
            } catch (_e) {
                message = (resp.body || "").slice(0, 200);
            }
            const err = failure(`Glue ${action} failed: ${resp.statusCode}${type ? ` ${type}` : ""}${message ? `: ${message}` : ""}`, "status", resp.statusCode, url, resp.body ?? "", resp.headers ?? {});
            if (type) err.code = type;
            throw err;
        }
        if (!resp.body) return {};
        try {
            const parsed = JSON.parse(resp.body);
            if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
            return parsed;
        } catch (_e) {
            throw failure(`Glue ${action} answered with a body that is not JSON`, "malformed", resp.statusCode, url, resp.body, resp.headers ?? {});
        }
    }

    /**
     * Sends a call, retrying what is safe to send again: anything refused
     * for now and, when idempotent, calls that may have gone through.
     * Creates are not idempotent; use ensureCreated for them.
     */
    protected send(action: string, body: Record<string, unknown>, idempotent = true): any {
        return retry(() => this.call(action, body), {
            when: (e) => REFUSED.indexOf(glueErrorType(e) ?? "") >= 0 || isRetryable(e, idempotent ? "PUT" : "POST"),
            what: `Glue ${action}`,
            budgetMs: 20000,
        });
    }

    /** A Get* call's answer, or undefined if what it names does not exist. */
    protected getOrNone(action: string, body: Record<string, unknown>): any {
        try {
            return this.send(action, body);
        } catch (e) {
            if (isNotFound(e)) return undefined;
            throw e;
        }
    }

    /** The tags of the resource with arn. */
    protected tagsOf(arn: string): Record<string, string> {
        const res = this.send("GetTags", { ResourceArn: arn });
        return (res.Tags ?? {}) as Record<string, string>;
    }

    /** Brings arn's tags to want, leaving the owner tag alone. */
    protected syncTags(arn: string, want: Record<string, string>): void {
        const have = this.tagsOf(arn);
        const remove = Object.keys(have).filter((k) => k !== OWNER_TAG && !(k in want));
        const set: Record<string, string> = {};
        for (const k of Object.keys(want)) if (have[k] !== want[k]) set[k] = want[k];
        if (remove.length > 0) this.send("UntagResource", { ResourceArn: arn, TagsToRemove: remove });
        if (Object.keys(set).length > 0) this.send("TagResource", { ResourceArn: arn, TagsToAdd: set });
    }
}

/** A definition's tags as strings (YAML may give numbers or booleans). */
export function flatTags(tags: Record<string, unknown> | undefined): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(tags ?? {})) {
        if (v !== undefined && v !== null) out[k] = String(v);
    }
    return out;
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
