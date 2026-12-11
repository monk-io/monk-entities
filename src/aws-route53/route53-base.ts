import { MonkEntity } from "monkec/base";
import { retry, isRetryable, httpFailure } from "monkec/resilience";
import aws from "cloud/aws";
import {
    ROUTE53_API,
    ROUTE53_XMLNS,
    escapeXml,
    stripChangeIdPrefix,
    xmlBlock,
    xmlBlocks,
    xmlText,
} from "./common.ts";

export interface AWSRoute53Definition {
    /**
     * @description AWS region used to sign requests. Route 53 is a global service signed for us-east-1, so this has no effect and may be left out.
     */
    region?: string;
}

export interface AWSRoute53State {
    /** @description Indicates if the resource pre-existed before this entity managed it */
    existing?: boolean;
}

/** A Route 53 API answer. */
export interface Route53Answer {
    status: number;
    body: string;
    headers: Record<string, string>;
}

/** An Error that monkec/resilience reads as a failed request. */
export function requestFailure(
    message: string,
    kind: "status" | "transport" | "malformed",
    status: number,
    method: string,
    url: string,
    body: string,
    headers: Record<string, string>,
): any {
    const err: any = new Error(message);
    err.kind = kind;
    err.status = status;
    err.method = method;
    err.url = url;
    err.body = body;
    err.headers = headers;
    return err;
}

/**
 * The Route 53 error code of a failed request, e.g. NoSuchHostedZone. Most
 * errors carry a <Code>; InvalidChangeBatch is named by its root element.
 */
export function route53ErrorCode(err: unknown): string | undefined {
    const code = (err as any)?.code;
    if (typeof code === "string") return code;
    const f = httpFailure(err);
    return f ? errorCodeOf(f.body ?? "") : undefined;
}

function errorCodeOf(body: string): string | undefined {
    const code = xmlText(body, "Code");
    if (code) return code;
    const root = /^\s*(?:<\?xml[^>]*\?>\s*)?<([A-Za-z]+)[\s>]/.exec(body);
    return root && root[1] !== "ErrorResponse" ? root[1] : undefined;
}

/** Route 53 errors that say a request was refused for now, not carried out. */
const REFUSED = ["Throttling", "ThrottlingException", "PriorRequestNotComplete", "RequestLimitExceeded"];

/** Whether err is Route 53 refusing a request for now (rate limit, a change to the zone in progress). */
export function isRefused(err: unknown): boolean {
    return REFUSED.indexOf(route53ErrorCode(err) ?? "") >= 0;
}

/**
 * Sends one request to the Route 53 API. A failure throws an Error that
 * monkec/resilience understands, with Route 53's error code as code.
 */
export function route53Request(method: string, path: string, body?: string): Route53Answer {
    const url = `${ROUTE53_API}${path}`;
    const opts: any = { service: "route53", region: "us-east-1", headers: {}, timeout: 30 };
    if (body !== undefined) {
        opts.headers["Content-Type"] = "application/xml";
        opts.body = body;
    }
    let resp: any;
    try {
        switch (method) {
            case "GET": resp = aws.get(url, opts); break;
            case "POST": resp = aws.post(url, opts); break;
            case "PUT": resp = aws.put(url, opts); break;
            case "DELETE": resp = aws.delete(url, opts); break;
            default: throw new Error(`unsupported method ${method}`);
        }
    } catch (e) {
        throw requestFailure(`Route 53 ${method} ${path} failed: ${e instanceof Error ? e.message : String(e)}`, "transport", 0, method, url, "", {});
    }
    const headers: Record<string, string> = resp?.headers ?? {};
    if (!resp || !resp.statusCode) {
        throw requestFailure(`Route 53 ${method} ${path} failed: ${resp?.error ?? "no response"}`, "transport", 0, method, url, "", {});
    }
    const text: string = resp.body ?? "";
    if (resp.statusCode >= 300) {
        const code = errorCodeOf(text);
        const messages = xmlBlocks(text, "Message").join("; ");
        const err = requestFailure(
            `Route 53 ${method} ${path} failed: ${resp.statusCode}${code ? ` ${code}` : ""}${messages ? `: ${messages}` : ""}`,
            "status", resp.statusCode, method, url, text, headers,
        );
        if (code) err.code = code;
        throw err;
    }
    return { status: resp.statusCode, body: text, headers };
}

/**
 * Sends a request, retrying what is safe to send again: anything Route 53
 * refused for now, and, when idempotent (an UPSERT, a comment or tag
 * update, a GET or DELETE), requests that may have gone through.
 */
export function route53Send(what: string, method: string, path: string, body?: string, idempotent = false): Route53Answer {
    const as = idempotent ? "PUT" : method;
    return retry(() => {
        const answer = route53Request(method, path, body);
        // Route 53 answers each action with an <Action>Response document.
        if (!new RegExp(`<${what}Response[\\s>/]`).test(answer.body)) malformed(`not a ${what} answer`, method, path, answer);
        return answer;
    }, {
        when: (e) => isRefused(e) || isRetryable(e, as),
        what: `Route 53 ${what}`,
        budgetMs: 30000,
    });
}

/** Throws a malformed-answer failure: the answer lacked what it should hold. */
export function malformed(what: string, method: string, path: string, answer: Route53Answer): never {
    throw requestFailure(`Route 53 ${method} ${path}: ${what}`, "malformed", answer.status, method, `${ROUTE53_API}${path}`, answer.body, answer.headers);
}

/**
 * The status of a change (PENDING or INSYNC). A change Route 53 no longer
 * knows is long done: INSYNC.
 */
export function changeStatus(changeId: string): string {
    const id = stripChangeIdPrefix(changeId);
    try {
        const answer = route53Send("GetChange", "GET", `/change/${encodeURIComponent(id)}`);
        const status = xmlText(xmlBlock(answer.body, "ChangeInfo"), "Status");
        if (!status) malformed("GetChange answer has no status", "GET", `/change/${id}`, answer);
        return status;
    } catch (e) {
        if (httpFailure(e)?.status === 404) return "INSYNC";
        throw e;
    }
}

/**
 * Whether a change is INSYNC, polling it for up to waitMs: Route 53 takes
 * about a minute to put a change on all its name servers, so readiness
 * checks wait a little each rather than return at once.
 */
export function changeInSync(changeId: string, waitMs = 20000, everyMs = 5000): boolean {
    for (let waited = 0; ; waited += everyMs) {
        if (changeStatus(changeId) === "INSYNC") return true;
        if (waited + everyMs > waitMs) return false;
        sleep(everyMs);
    }
}

/** The XML of a ChangeTagsForResource request. */
export function changeTagsXml(add: Record<string, string>, remove: string[]): string {
    const parts = [`<?xml version="1.0" encoding="UTF-8"?>`, `<ChangeTagsForResourceRequest xmlns="${ROUTE53_XMLNS}">`];
    const adds = Object.entries(add);
    if (adds.length > 0) {
        parts.push("  <AddTags>");
        for (const [k, v] of adds) parts.push(`    <Tag><Key>${escapeXml(k)}</Key><Value>${escapeXml(v)}</Value></Tag>`);
        parts.push("  </AddTags>");
    }
    if (remove.length > 0) {
        parts.push("  <RemoveTagKeys>");
        for (const k of remove) parts.push(`    <Key>${escapeXml(k)}</Key>`);
        parts.push("  </RemoveTagKeys>");
    }
    parts.push("</ChangeTagsForResourceRequest>");
    return parts.join("\n");
}

/** The tags of a hosted zone or health check (resourceType "hostedzone" or "healthcheck"). */
export function listTags(resourceType: string, id: string): Record<string, string> {
    const answer = route53Send("ListTagsForResource", "GET", `/tags/${resourceType}/${encodeURIComponent(id)}`);
    const out: Record<string, string> = {};
    for (const t of xmlBlocks(answer.body, "Tag")) {
        const k = xmlText(t, "Key");
        if (k !== undefined) out[k] = xmlText(t, "Value") ?? "";
    }
    return out;
}

/**
 * Sets tags on a hosted zone or health check. With prune, tags not in want
 * are removed too (for resources the entity made).
 */
export function syncTags(resourceType: string, id: string, want: Record<string, string>, prune: boolean): void {
    const have = prune ? listTags(resourceType, id) : {};
    const add: Record<string, string> = {};
    for (const [k, v] of Object.entries(want)) if (!prune || have[k] !== v) add[k] = v;
    const remove = prune ? Object.keys(have).filter((k) => !(k in want)) : [];
    if (Object.keys(add).length === 0 && remove.length === 0) return;
    // Setting and removing tags comes out the same however often it is sent.
    route53Send("ChangeTagsForResource", "POST", `/tags/${resourceType}/${encodeURIComponent(id)}`, changeTagsXml(add, remove), true);
}

/** A price band: units in [begin, end) cost price each. */
export interface PriceTier {
    begin: number;
    end: number;
    price: number;
}

/** Tiered prices and where they came from. */
export interface PriceTiers {
    tiers: PriceTier[];
    source: string;
}

/**
 * Route 53 prices (USD; Route 53 prices are global) used when the AWS Price
 * List API cannot be read, by Price List usage type. From the AmazonRoute53
 * price list (GetProducts, read 2026-12-10) and
 * https://aws.amazon.com/route53/pricing/.
 */
export const FALLBACK_PRICES: Record<string, PriceTier[]> = {
    // Per hosted zone a month: the first 25 in an account, then the rest.
    "HostedZone": [
        { begin: 0, end: 25, price: 0.5 },
        { begin: 25, end: Infinity, price: 0.1 },
    ],
    // Per standard query: the first billion a month, then the rest.
    "DNS-Queries": [
        { begin: 0, end: 1e9, price: 0.0000004 },
        { begin: 1e9, end: Infinity, price: 0.0000002 },
    ],
    // Per health check of an AWS endpoint a month; the first 50 in an account are free.
    "Health-Check-AWS": [
        { begin: 0, end: 50, price: 0 },
        { begin: 50, end: Infinity, price: 0.5 },
    ],
    "Health-Check-Non-AWS": [{ begin: 0, end: Infinity, price: 0.75 }],
    // Per optional feature (HTTPS, string matching, fast interval, latency measurement) a month.
    "Health-Check-Option-AWS": [{ begin: 0, end: Infinity, price: 1 }],
    "Health-Check-Option-Non-AWS": [{ begin: 0, end: Infinity, price: 2 }],
};

/** The price bands in a Price List GetProducts answer. */
export function parsePriceTiers(body: string): PriceTier[] {
    const tiers: PriceTier[] = [];
    const parsed = JSON.parse(body);
    for (const item of parsed.PriceList ?? []) {
        const product = typeof item === "string" ? JSON.parse(item) : item;
        for (const term of Object.values(product?.terms?.OnDemand ?? {}) as any[]) {
            for (const dim of Object.values(term?.priceDimensions ?? {}) as any[]) {
                const price = parseFloat(dim?.pricePerUnit?.USD ?? "");
                if (isNaN(price)) continue;
                const begin = parseFloat(dim.beginRange ?? "0");
                const end = dim.endRange === "Inf" || dim.endRange === undefined ? Infinity : parseFloat(dim.endRange);
                tiers.push({ begin: isNaN(begin) ? 0 : begin, end: isNaN(end) ? Infinity : end, price });
            }
        }
    }
    tiers.sort((a, b) => a.begin - b.begin);
    return tiers;
}

/**
 * The price bands of a Route 53 usage type (e.g. HostedZone,
 * Health-Check-Non-AWS) from the AWS Price List API; FALLBACK_PRICES when
 * it cannot be read.
 */
export function priceTiers(usageType: string): PriceTiers {
    const fallback = (why: string): PriceTiers => ({
        tiers: FALLBACK_PRICES[usageType] ?? [],
        source: `built-in prices from aws.amazon.com/route53/pricing, 2026-12-10 (${why})`,
    });
    const url = "https://api.pricing.us-east-1.amazonaws.com/";
    const body = JSON.stringify({
        ServiceCode: "AmazonRoute53",
        Filters: [{ Type: "TERM_MATCH", Field: "usagetype", Value: usageType }],
        MaxResults: 10,
    });
    try {
        // GetProducts only reads, so it is safe to send again.
        const text = retry(() => {
            let response: any;
            try {
                response = aws.post(url, {
                    service: "pricing",
                    region: "us-east-1",
                    headers: { "Content-Type": "application/x-amz-json-1.1", "X-Amz-Target": "AWSPriceListService.GetProducts" },
                    body,
                    timeout: 30,
                });
            } catch (e) {
                throw requestFailure(`Price List API: ${e instanceof Error ? e.message : String(e)}`, "transport", 0, "POST", url, "", {});
            }
            if (!response || !response.statusCode) throw requestFailure(`Price List API: ${response?.error ?? "no response"}`, "transport", 0, "POST", url, "", {});
            if (response.statusCode !== 200) throw requestFailure(`Price List API answered ${response.statusCode}`, "status", response.statusCode, "POST", url, response.body ?? "", response.headers ?? {});
            return response.body || "{}";
        }, { when: (e) => isRetryable(e, "PUT"), what: "Price List API GetProducts", attempts: 3, budgetMs: 10000 });
        let tiers: PriceTier[];
        try {
            tiers = parsePriceTiers(text);
        } catch (_e) {
            return fallback("Price List API answer could not be read");
        }
        if (tiers.length === 0 || !tiers.some((t) => t.price > 0)) return fallback(`Price List API has no ${usageType} price`);
        return { tiers, source: "AWS Price List API" };
    } catch (e) {
        const f = httpFailure(e);
        return fallback(f && f.status ? `Price List API answered ${f.status}` : "Price List API could not be reached");
    }
}

/** The price of the first band with a charge: what one more unit costs once free allowances are used up. */
export function paidPrice(tiers: PriceTier[]): number {
    for (const t of tiers) if (t.price > 0) return t.price;
    return 0;
}

/** The cost of units under tiered prices. */
export function tieredCost(units: number, tiers: PriceTier[]): number {
    let cost = 0;
    for (const t of tiers) {
        if (units <= t.begin) break;
        cost += (Math.min(units, t.end) - t.begin) * t.price;
    }
    return cost;
}

/**
 * The sum of a CloudWatch metric over the last 30 whole days (UTC), or
 * undefined when CloudWatch cannot be read.
 */
export function cloudWatchSum(namespace: string, metric: string, dimensions: { Name: string; Value: string }[], region = "us-east-1"): number | undefined {
    const day = 24 * 60 * 60 * 1000;
    const end = new Date(Math.floor(Date.now() / day) * day);
    const start = new Date(end.getTime() - 30 * 24 * 60 * 60 * 1000);
    const params: string[] = [
        "Action=GetMetricStatistics",
        "Version=2010-08-01",
        `Namespace=${encodeURIComponent(namespace)}`,
        `MetricName=${encodeURIComponent(metric)}`,
        `StartTime=${encodeURIComponent(start.toISOString())}`,
        `EndTime=${encodeURIComponent(end.toISOString())}`,
        "Period=86400",
        "Statistics.member.1=Sum",
    ];
    dimensions.forEach((d, i) => {
        params.push(`Dimensions.member.${i + 1}.Name=${encodeURIComponent(d.Name)}`);
        params.push(`Dimensions.member.${i + 1}.Value=${encodeURIComponent(d.Value)}`);
    });
    // A form POST, as SQS and SNS do: the time window, which moves every
    // day, goes in the body rather than the URL.
    const url = `https://monitoring.${region}.amazonaws.com/`;
    const form = params.join("&");
    try {
        // GetMetricStatistics only reads, so it is safe to send again.
        const text = retry(() => {
            let response: any;
            try {
                response = aws.post(url, {
                    service: "monitoring",
                    region,
                    headers: { "Content-Type": "application/x-www-form-urlencoded" },
                    body: form,
                    timeout: 30,
                });
            } catch (e) {
                throw requestFailure(`CloudWatch: ${e instanceof Error ? e.message : String(e)}`, "transport", 0, "POST", url, "", {});
            }
            if (!response || !response.statusCode) throw requestFailure(`CloudWatch: ${response?.error ?? "no response"}`, "transport", 0, "POST", url, "", {});
            if (response.statusCode !== 200) throw requestFailure(`CloudWatch answered ${response.statusCode}`, "status", response.statusCode, "POST", url, response.body ?? "", response.headers ?? {});
            if (!/<GetMetricStatisticsResponse[\s>]/.test(response.body ?? "")) throw requestFailure("CloudWatch: not a GetMetricStatistics answer", "malformed", 200, "POST", url, response.body ?? "", response.headers ?? {});
            return response.body as string;
        }, { when: (e) => isRetryable(e, "GET"), what: "CloudWatch GetMetricStatistics", attempts: 3, budgetMs: 10000 });
        let sum = 0;
        for (const v of xmlBlocks(text, "Sum")) {
            const n = parseFloat(v);
            if (!isNaN(n)) sum += n;
        }
        return sum;
    } catch (_e) {
        return undefined;
    }
}

/** Base for the Route 53 entities. */
export abstract class AWSRoute53Entity<
    TDefinition extends AWSRoute53Definition,
    TState extends AWSRoute53State
> extends MonkEntity<TDefinition, TState> {
    /** The region requests are signed for: always us-east-1, Route 53 being global. */
    protected get region(): string {
        return "us-east-1";
    }
}
