import { MonkEntity } from "monkec/base";
import { retry, isRetryable } from "monkec/resilience";
import aws from "cloud/aws";

export interface AWSSNSDefinition {
    /** @description AWS region for SNS operations, e.g. us-east-1 */
    region: string;
}

export interface AWSSNSState {
    /** @description Indicates if the resource pre-existed before this entity managed it; such resources are left in place on delete */
    existing: boolean;
}

/** The tag that says which Monk entity made a topic. */
export const OWNER_TAG = "monk.io/owner";

/** The AWS error code of a failed SNS call, e.g. NotFound. */
export function snsErrorCode(err: unknown): string | undefined {
    const code = (err as any)?.code;
    return typeof code === "string" ? code : undefined;
}

/** Whether err says the topic or subscription named in the call does not exist. */
export function isNotFound(err: unknown): boolean {
    const code = snsErrorCode(err);
    return code === "NotFound" || code === "ResourceNotFound" || (err as any)?.status === 404;
}

/** AWS error codes that say the call was refused for now, not carried out. */
const THROTTLED = ["Throttling", "ThrottlingException", "Throttled", "RequestLimitExceeded", "TooManyRequestsException"];

/** Replaces the five predefined XML entities and numeric character references. */
export function xmlUnescape(s: string): string {
    return s
        .replace(/&#x([0-9a-fA-F]+);/g, (_m, h) => String.fromCharCode(parseInt(h, 16)))
        .replace(/&#([0-9]+);/g, (_m, d) => String.fromCharCode(parseInt(d, 10)))
        .replace(/&quot;/g, "\"")
        .replace(/&apos;/g, "'")
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&amp;/g, "&");
}

/** The text of the first <tag> element in xml, unescaped, if any. */
export function xmlValue(xml: string, tag: string): string | undefined {
    const m = new RegExp(`<${tag}>([^<]*)</${tag}>`).exec(xml);
    return m ? xmlUnescape(m[1]) : undefined;
}

/** The contents of every <tag> element in xml. */
export function xmlBlocks(xml: string, tag: string): string[] {
    const out: string[] = [];
    const re = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, "g");
    let m: RegExpExecArray | null;
    while ((m = re.exec(xml)) !== null) out.push(m[1]);
    return out;
}

/** The <entry><key/><value/></entry> pairs of an SNS attribute map, unescaped. */
export function xmlEntries(xml: string): Record<string, string> {
    const out: Record<string, string> = {};
    for (const entry of xmlBlocks(xml, "entry")) {
        const key = xmlValue(entry, "key");
        if (key === undefined) continue;
        out[key] = xmlValue(entry, "value") ?? "";
    }
    return out;
}

/**
 * A map of strings, such as tags, as given: Monk keeps a definition's maps
 * as a tree, so a key with slashes comes back nested, and is joined up here.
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

/** Adds an attribute map as Name.entry.N.key / Name.entry.N.value params. */
export function entryParams(params: Record<string, string>, name: string, attrs: Record<string, string>): void {
    let i = 1;
    for (const [k, v] of Object.entries(attrs)) {
        params[`${name}.entry.${i}.key`] = k;
        params[`${name}.entry.${i}.value`] = v;
        i++;
    }
}

/** Adds tags as Tags.member.N.Key / Tags.member.N.Value params. */
export function tagParams(params: Record<string, string>, tags: Record<string, string>): void {
    let i = 1;
    for (const [k, v] of Object.entries(tags)) {
        params[`Tags.member.${i}.Key`] = k;
        params[`Tags.member.${i}.Value`] = v;
        i++;
    }
}

/** Whether two JSON documents are equal, ignoring layout and key order; as strings if either isn't JSON. */
export function sameJson(a: string, b: string): boolean {
    try {
        return canonical(JSON.parse(a)) === canonical(JSON.parse(b));
    } catch (_e) {
        return a === b;
    }
}

function canonical(v: any): string {
    if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
    if (v !== null && typeof v === "object") {
        return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(",")}}`;
    }
    return JSON.stringify(v);
}

/**
 * Base for SNS entities: calls to the SNS Query API (form-encoded POSTs to
 * https://sns.<region>.amazonaws.com/, answered in XML), signed with the
 * Monk cluster's AWS credentials.
 */
export abstract class AWSSNSEntity<
    TDefinition extends AWSSNSDefinition,
    TState extends AWSSNSState
> extends MonkEntity<TDefinition, TState> {

    protected get region(): string {
        return this.definition.region;
    }

    /**
     * Sends one SNS call and returns its XML. A failure is thrown as an
     * Error monkec/resilience understands, with the AWS error code as code.
     */
    protected call(action: string, params: Record<string, string> = {}): string {
        return queryCall(`https://sns.${this.region}.amazonaws.com/`, "sns", this.region, "2010-03-31", action, params);
    }

    /**
     * Sends an SNS call, retrying what is safe to send again: anything
     * refused for now and, when idempotent, calls that may have gone through.
     */
    protected send(action: string, params: Record<string, string>, idempotent: boolean): string {
        return retry(() => this.call(action, params), {
            when: (e) => THROTTLED.indexOf(snsErrorCode(e) ?? "") >= 0 || isRetryable(e, idempotent ? "PUT" : "POST"),
            what: `SNS ${action}`,
            budgetMs: 20000,
        });
    }

    /**
     * Sends an idempotent call about something just made, which SNS may
     * answer NotFound for a few seconds (a subscription right after Subscribe).
     */
    protected sendSoonAfterCreate(action: string, params: Record<string, string>): string {
        return retry(() => this.send(action, params, true), {
            when: (e) => isNotFound(e),
            what: `SNS ${action}`,
            attempts: 5,
            delayMs: 2000,
            budgetMs: 30000,
        });
    }

    /** Every item of a paginated List* call: blocks of itemTag from each page. */
    protected listAll(action: string, params: Record<string, string>, itemTag: string): string[] {
        const items: string[] = [];
        let token: string | undefined;
        for (let page = 0; page < 1000; page++) {
            const p: Record<string, string> = { ...params };
            if (token) p.NextToken = token;
            const xml = this.send(action, p, true);
            items.push(...xmlBlocks(xml, itemTag));
            token = xmlValue(xml, "NextToken");
            if (!token) break;
        }
        return items;
    }
}

/**
 * One call to an AWS Query API (SNS, CloudWatch): a form-encoded POST,
 * answered in XML. Throws errors monkec/resilience understands.
 */
export function queryCall(url: string, service: string, region: string, version: string, action: string, params: Record<string, string>): string {
    const form: Record<string, string> = { Action: action, Version: version, ...params };
    const body = Object.entries(form)
        .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
        .join("&");
    let resp: any;
    try {
        resp = aws.post(url, {
            service,
            region,
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body,
            timeout: 30,
        });
    } catch (e) {
        throw failure(`${service} ${action} failed: ${e instanceof Error ? e.message : String(e)}`, "transport", 0, url, "", undefined);
    }
    if (!resp || !resp.statusCode) {
        throw failure(`${service} ${action} failed: ${resp?.error ?? "no response"}`, "transport", 0, url, "", undefined);
    }
    const text: string = resp.body ?? "";
    if (resp.statusCode >= 300) {
        const code = xmlValue(text, "Code");
        const message = xmlValue(text, "Message");
        let msg = `${service} ${action} failed: ${resp.statusCode}`;
        if (code) msg += ` ${code}`;
        if (message) msg += `: ${message}`;
        else if (!code && text) msg += `: ${text.slice(0, 200)}`;
        throw failure(msg, "status", resp.statusCode, url, text, code, resp.headers);
    }
    // A garbled answer must not read as an empty one.
    if (text.indexOf(`<${action}Response`) < 0) {
        throw failure(`${service} ${action} answered with something that is not its response`, "malformed", resp.statusCode, url, text, undefined, resp.headers);
    }
    return text;
}

/** An Error shaped as monkec/resilience reads failed requests. */
export function failure(message: string, kind: string, status: number, url: string, body: string, code: string | undefined, headers?: Record<string, string>): Error {
    const err: any = new Error(message);
    err.kind = kind;
    err.status = status;
    err.method = "POST";
    err.url = url;
    err.body = body;
    err.headers = headers ?? {};
    if (code) err.code = code;
    return err;
}
