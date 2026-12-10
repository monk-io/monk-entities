import { MonkEntity } from "monkec/base";
import { retry, isRetryable } from "monkec/resilience";
import aws from "cloud/aws";

/**
 * Where an ACM resource lives.
 * @interface ACMDefinition
 */
export interface ACMDefinition {
    /**
     * @description AWS region (us-east-1 when left out, the region CloudFront takes certificates from)
     */
    region?: string;
}

/** The AWS error type of a failed request, e.g. ResourceNotFoundException. */
export function awsErrorType(err: unknown): string | undefined {
    const code = (err as any)?.code;
    return typeof code === "string" ? code : undefined;
}

/** AWS error types that say the request was refused for now, not carried out. */
const THROTTLED = ["ThrottlingException", "TooManyRequestsException", "Throttling", "PriorRequestNotComplete"];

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

/** The text of the first <tag>...</tag> in xml. */
export function xmlValue(xml: string, tag: string): string | undefined {
    const m = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(xml);
    return m ? m[1] : undefined;
}

function xmlEscape(s: string): string {
    return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** A DNS record, as ACM asks for it and as it is put in Route 53. */
export interface DnsRecord {
    /** @description Record name, e.g. _abc.example.com. */
    name: string;
    /** @description Record type (CNAME) */
    record_type: string;
    /** @description Record value, e.g. _def.acm-validations.aws. */
    value: string;
}

/**
 * Base for ACM entities: calls to the ACM JSON API
 * (X-Amz-Target: CertificateManager.<Action>) and to Route 53, signed with
 * the Monk cluster's AWS credentials.
 */
export abstract class ACMEntity<D extends ACMDefinition, S extends object> extends MonkEntity<D, S> {
    protected get region(): string {
        return this.definition.region || "us-east-1";
    }

    /**
     * Sends one ACM call and returns its JSON. A failure is thrown as an
     * Error monkec/resilience understands, with the AWS error type as code.
     */
    protected call(action: string, body: unknown): any {
        const url = `https://acm.${this.region}.amazonaws.com/`;
        let resp;
        try {
            resp = aws.post(url, {
                service: "acm",
                region: this.region,
                headers: {
                    "X-Amz-Target": `CertificateManager.${action}`,
                    "Content-Type": "application/x-amz-json-1.1",
                },
                body: JSON.stringify(body ?? {}),
                timeout: 30,
            });
        } catch (e) {
            throw failure(`ACM ${action} failed: ${e instanceof Error ? e.message : String(e)}`, "transport", 0, url, "", {});
        }
        if (!resp || !resp.statusCode) {
            throw failure(`ACM ${action} failed: ${resp?.error ?? "no response"}`, "transport", 0, url, "", {});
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
            const err = failure(`ACM ${action} failed: ${resp.statusCode}${type ? ` ${type}` : ""}${message ? `: ${message}` : ""}`, "status", resp.statusCode, url, resp.body ?? "", resp.headers ?? {});
            if (type) err.code = type;
            throw err;
        }
        if (!resp.body) return {};
        try {
            return JSON.parse(resp.body);
        } catch (_e) {
            throw failure(`ACM ${action} answered with a body that is not JSON`, "malformed", resp.statusCode, url, resp.body, resp.headers ?? {});
        }
    }

    /**
     * Sends an ACM call, retrying what is safe to send again: anything
     * refused for now, and, when idempotent, calls that may have gone through.
     */
    protected send(action: string, body: unknown, idempotent: boolean): any {
        return retry(() => this.call(action, body), {
            when: (e) => THROTTLED.indexOf(awsErrorType(e) ?? "") >= 0 || isRetryable(e, idempotent ? "PUT" : "POST"),
            what: `ACM ${action}`,
            budgetMs: 20000,
        });
    }

    /**
     * Applies one change (UPSERT or DELETE) to records in a Route 53 hosted
     * zone. Both are safe to send again, so they are retried.
     */
    protected changeRecords(zoneId: string, change: "UPSERT" | "DELETE", records: DnsRecord[], ttl: number): void {
        if (records.length === 0) return;
        const zone = zoneId.replace(/^\/?hostedzone\//, "");
        const url = `https://route53.amazonaws.com/2013-04-01/hostedzone/${encodeURIComponent(zone)}/rrset/`;
        const changes = records.map((r) =>
            `<Change><Action>${change}</Action><ResourceRecordSet><Name>${xmlEscape(r.name)}</Name><Type>${xmlEscape(r.record_type)}</Type>` +
            `<TTL>${ttl}</TTL><ResourceRecords><ResourceRecord><Value>${xmlEscape(r.value)}</Value></ResourceRecord></ResourceRecords></ResourceRecordSet></Change>`
        ).join("");
        const body = `<?xml version="1.0" encoding="UTF-8"?>\n<ChangeResourceRecordSetsRequest xmlns="https://route53.amazonaws.com/doc/2013-04-01/">` +
            `<ChangeBatch><Comment>ACM DNS validation, managed by Monk</Comment><Changes>${changes}</Changes></ChangeBatch></ChangeResourceRecordSetsRequest>`;
        retry(() => {
            let resp;
            try {
                resp = aws.post(url, { service: "route53", region: "us-east-1", headers: { "Content-Type": "application/xml" }, body, timeout: 30 });
            } catch (e) {
                throw failure(`Route 53 ${change} failed: ${e instanceof Error ? e.message : String(e)}`, "transport", 0, url, "", {});
            }
            if (!resp || !resp.statusCode) throw failure(`Route 53 ${change} failed: ${resp?.error ?? "no response"}`, "transport", 0, url, "", {});
            if (resp.statusCode >= 300) {
                const code = xmlValue(resp.body ?? "", "Code");
                const message = xmlValue(resp.body ?? "", "Message") ?? (resp.body ?? "").slice(0, 200);
                const err = failure(`Route 53 ${change} in zone ${zone} failed: ${resp.statusCode}${code ? ` ${code}` : ""}: ${message}`, "status", resp.statusCode, url, resp.body ?? "", resp.headers ?? {});
                if (code) err.code = code;
                throw err;
            }
        }, {
            when: (e) => THROTTLED.indexOf(awsErrorType(e) ?? "") >= 0 || isRetryable(e, "PUT"),
            what: `Route 53 ${change}`,
            budgetMs: 20000,
        });
    }
}
