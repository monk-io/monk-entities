import { MonkEntity } from "monkec/base";
import { retry, isRetryable, httpFailure, OWNER_TAG } from "monkec-ts/resilience";
import aws from "cloud/aws";
import cli from "cli";

/**
 * Where an EKS resource lives.
 * @interface EKSDefinition
 */
export interface EKSDefinition {
    /**
     * @description AWS region, e.g. us-east-1
     */
    region: string;
}

/**
 * The AWS error type of a failed EKS request, e.g. ResourceNotFoundException;
 * undefined for anything else.
 */
export function awsErrorType(err: unknown): string | undefined {
    const code = (err as any)?.code;
    return typeof code === "string" ? code : undefined;
}

/** Whether err says the thing asked for does not exist. */
export function isNotFound(err: unknown): boolean {
    return httpFailure(err)?.status === 404 || awsErrorType(err) === "ResourceNotFoundException";
}

/** OWNER_TAG (monk.io/owner) says which Monk entity made a resource. */
export { OWNER_TAG };

/**
 * A token that makes AWS carry out a create once however often it is sent.
 * EKS takes 33 to 126 characters.
 */
export function requestToken(): string {
    let random = "";
    while (random.length < 32) random += Math.floor(Math.random() * 0x100000000).toString(16).padStart(8, "0");
    return `monk-${Date.now().toString(36)}-${random.slice(0, 32)}`;
}

/** o without its undefined fields, for request bodies. */
export function defined<T extends object>(o: T): T {
    const out: any = {};
    for (const [k, v] of Object.entries(o)) if (v !== undefined) out[k] = v;
    return out;
}

/**
 * A map of strings, such as tags or labels, as given: Monk keeps a
 * definition's maps as a tree, so a key with slashes
 * (kubernetes.io/cluster/shop) comes back nested, and is joined up here.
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

/** Whether two lists hold the same strings, in any order. */
export function sameSet(a: string[] | undefined, b: string[] | undefined): boolean {
    const x = [...(a ?? [])].sort();
    const y = [...(b ?? [])].sort();
    return x.length === y.length && x.every((v, i) => v === y[i]);
}

/** Hours in a month, as AWS bills them. */
export const HOURS_PER_MONTH = 730;

/** An on-demand price from the AWS Price List: the product's attributes, and USD per unit. */
export interface ListedPrice {
    attributes: Record<string, string>;
    usd: number;
    unit: string;
}

const PRICING = "https://api.pricing.us-east-1.amazonaws.com/";

/**
 * The on-demand prices the AWS Price List API has for the products of
 * serviceCode whose attributes match filters. Throws when the API can not
 * be read; callers fall back to prices of their own.
 */
export function listPrices(serviceCode: string, filters: Record<string, string>): ListedPrice[] {
    const body = JSON.stringify({
        ServiceCode: serviceCode,
        Filters: Object.keys(filters).map((f) => ({ Type: "TERM_MATCH", Field: f, Value: filters[f] })),
        FormatVersion: "aws_v1",
        MaxResults: 100,
    });
    const text = retry(() => {
        let resp;
        try {
            resp = aws.post(PRICING, {
                service: "pricing",
                region: "us-east-1",
                headers: { "Content-Type": "application/x-amz-json-1.1", "X-Amz-Target": "AWSPriceListService.GetProducts" },
                body,
            });
        } catch (e) {
            throw failure(`Price List API failed: ${e instanceof Error ? e.message : String(e)}`, "transport", 0, "POST", PRICING, "", {});
        }
        if (!resp || !resp.statusCode) throw failure(`Price List API failed: ${resp?.error ?? "no response"}`, "transport", 0, "POST", PRICING, "", {});
        if (resp.statusCode !== 200) throw failure(`Price List API answered ${resp.statusCode}`, "status", resp.statusCode, "POST", PRICING, resp.body ?? "", resp.headers ?? {});
        return resp.body ?? "";
    }, { when: (e) => isRetryable(e, "GET"), what: `reading ${serviceCode} prices`, budgetMs: 10000 });
    let list: unknown;
    try {
        list = JSON.parse(text).PriceList;
    } catch (_e) {
        throw new Error("the Price List API answered with a body that is not JSON");
    }
    const out: ListedPrice[] = [];
    for (const item of Array.isArray(list) ? list : []) {
        let p: any;
        try {
            p = typeof item === "string" ? JSON.parse(item) : item;
        } catch (_e) {
            continue;
        }
        const attributes = p?.product?.attributes ?? {};
        for (const term of Object.values(p?.terms?.OnDemand ?? {}) as any[]) {
            for (const dim of Object.values(term?.priceDimensions ?? {}) as any[]) {
                const usd = parseFloat(dim?.pricePerUnit?.USD);
                if (!isNaN(usd)) out.push({ attributes, usd, unit: String(dim?.unit ?? "") });
            }
        }
    }
    return out;
}

/** A price for a cost estimate, and where it came from. */
export interface Rate {
    usd: number;
    source: string;
}

/**
 * The first price the Price List API has for filters and pick, or
 * fallback, saying why, when it has none or can not be read.
 */
export function priceOr(serviceCode: string, filters: Record<string, string>, pick: (p: ListedPrice) => boolean, fallback: number | undefined, what: string): Rate {
    let why: string;
    try {
        const found = listPrices(serviceCode, filters).filter((p) => p.usd > 0 && pick(p));
        if (found.length > 0) return { usd: found[0].usd, source: "AWS Price List API" };
        why = `the Price List API has no ${what}`;
    } catch (e) {
        why = e instanceof Error ? e.message : String(e);
    }
    if (fallback === undefined) throw new Error(`no price for ${what}: ${why}`);
    return { usd: fallback, source: `built-in us-east-1 price of 2026-12-10 (${why})` };
}

/**
 * Base for EKS entities: requests to the EKS API, signed with the Monk
 * cluster's AWS credentials.
 */
export abstract class EKSEntity<D extends EKSDefinition, S extends object> extends MonkEntity<D, S> {
    /**
     * Sends one request to the EKS API and returns its JSON. A failure is
     * thrown as an Error that monkec/resilience understands, with the AWS
     * error type as code.
     */
    protected request(method: string, path: string, body?: unknown): any {
        const region = this.definition.region;
        if (!region) throw new Error("region is required");
        const url = `https://eks.${region}.amazonaws.com${path}`;
        const opts: any = { service: "eks", region, headers: { "Content-Type": "application/json" } };
        if (body !== undefined) opts.body = JSON.stringify(body);
        let resp;
        try {
            if (method === "GET") resp = aws.get(url, opts);
            else if (method === "DELETE") resp = aws.delete(url, opts);
            else if (method === "POST") resp = aws.post(url, opts);
            else throw new Error(`EKS requests are GET, POST or DELETE, not ${method}`);
        } catch (e) {
            throw failure(`EKS ${method} ${path} failed: ${e instanceof Error ? e.message : String(e)}`, "transport", 0, method, url, "", {});
        }
        if (!resp || !resp.statusCode) throw failure(`EKS ${method} ${path} failed: ${resp?.error ?? "no response"}`, "transport", 0, method, url, "", {});
        if (resp.statusCode >= 300) {
            const headers = resp.headers ?? {};
            let message = "";
            let type = headerValue(headers, "x-amzn-errortype")?.split(":")[0];
            try {
                const parsed = JSON.parse(resp.body || "{}");
                message = parsed.message ?? parsed.Message ?? "";
                type = type || parsed.__type;
            } catch (_e) {
                message = (resp.body || "").slice(0, 200);
            }
            // EKS answers these two with these statuses only, so they are
            // known without the header too.
            if (!type && resp.statusCode === 404) type = "ResourceNotFoundException";
            if (!type && resp.statusCode === 409) type = "ResourceInUseException";
            const err = failure(`EKS ${method} ${path} failed: ${resp.statusCode}${type ? ` ${type}` : ""}${message ? `: ${message}` : ""}`, "status", resp.statusCode, method, url, resp.body ?? "", headers);
            if (type) err.code = type;
            throw err;
        }
        if (!resp.body) return {};
        let parsed: any;
        try {
            parsed = JSON.parse(resp.body);
        } catch (_e) {
            parsed = undefined;
        }
        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
            throw failure(`EKS ${method} ${path} answered with a body that is not a JSON object`, "malformed", resp.statusCode, method, url, resp.body, resp.headers ?? {});
        }
        return parsed;
    }

    /**
     * Sends a request, retrying what is safe to retry. A create that sends
     * a clientRequestToken is safe to send again, so idempotent says so.
     */
    protected send(what: string, method: string, path: string, body?: unknown, idempotent = false): any {
        const as = idempotent ? "PUT" : method;
        return retry(() => this.request(method, path, body), { when: (e) => isRetryable(e, as), what, budgetMs: 20000 });
    }

    /** GETs path; null when it is not found. */
    protected find(what: string, path: string): any | null {
        try {
            return this.send(what, "GET", path);
        } catch (err) {
            if (isNotFound(err)) return null;
            throw err;
        }
    }

    /**
     * Starts deleting a resource whose status says DELETING once it is
     * under way; deleting it again then counts as done. False when it was
     * already gone.
     */
    protected startDelete(what: string, path: string, status: () => string | undefined): boolean {
        try {
            return this.remove(what, path);
        } catch (err) {
            if (awsErrorType(err) === "ResourceInUseException" && status() === "DELETING") return true;
            throw err;
        }
    }

    /** DELETEs path; false when it was already gone. */
    protected remove(what: string, path: string): boolean {
        try {
            this.send(what, "DELETE", path);
            return true;
        } catch (err) {
            if (isNotFound(err)) {
                cli.output(`${what}: already gone`);
                return false;
            }
            throw err;
        }
    }
}

function failure(message: string, kind: string, status: number, method: string, url: string, body: string, headers: Record<string, string>): any {
    const err: any = new Error(message);
    err.kind = kind;
    err.status = status;
    err.method = method;
    err.url = url;
    err.body = body;
    err.headers = headers;
    return err;
}

function headerValue(headers: Record<string, string>, name: string): string | undefined {
    for (const k of Object.keys(headers)) if (k.toLowerCase() === name) return headers[k];
    return undefined;
}
