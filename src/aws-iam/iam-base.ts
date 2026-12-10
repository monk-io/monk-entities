import { MonkEntity } from "monkec/base";
import { retry, isRetryable } from "monkec/resilience";
import aws from "cloud/aws";

/** The IAM API: one global endpoint, signed for us-east-1. */
export const IAM_API = "https://iam.amazonaws.com/";
/** STS, for the account ID policy ARNs are built with. */
export const STS_API = "https://sts.amazonaws.com/";

/** The tag that says which Monk entity made a role, policy or user. */
export const OWNER_TAG = "monk.io/owner";

export interface AWSIAMDefinition {
    /**
     * @description AWS region; IAM is global, so this only matters to actions that print it
     */
    region?: string;
}

export interface AWSIAMState {
    /** @description The resource existed before this entity and was not made by it; it is left alone */
    existing?: boolean;
}

/** The IAM error code of a failed request, e.g. NoSuchEntity. */
export function iamErrorCode(err: unknown): string | undefined {
    const code = (err as any)?.code;
    return typeof code === "string" ? code : undefined;
}

/** Whether a request failed because what it names does not exist (yet). */
export function isNoSuchEntity(err: unknown): boolean {
    return iamErrorCode(err) === "NoSuchEntity" || (err as any)?.status === 404;
}

/** IAM error codes that say a request was refused for now, not carried out. */
const THROTTLED = ["Throttling", "ThrottlingException", "RequestLimitExceeded"];

/** The text of the first <tag> element in xml, unescaped; undefined if there is none. */
export function xmlText(xml: string, tag: string): string | undefined {
    const m = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`).exec(xml);
    if (m) return unescapeXml(m[1]).trim();
    if (new RegExp(`<${tag}(?:\\s[^>]*)?/>`).test(xml)) return "";
    return undefined;
}

/** The inner XML of each <member> of the first <list> element in xml. */
export function xmlMembers(xml: string, list: string): string[] {
    const m = new RegExp(`<${list}>([\\s\\S]*?)</${list}>`).exec(xml);
    if (!m) return [];
    const out: string[] = [];
    const re = /<member>([\s\S]*?)<\/member>/g;
    let it: RegExpExecArray | null;
    while ((it = re.exec(m[1])) !== null) out.push(it[1]);
    return out;
}

export function unescapeXml(s: string): string {
    return s
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'")
        .replace(/&#xD;/g, "\r")
        .replace(/&#xA;/g, "\n")
        .replace(/&amp;/g, "&");
}

/** A policy document as IAM returns it: URL-encoded JSON. */
export function decodeDocument(encoded: string | undefined): string {
    if (!encoded) return "";
    try {
        return decodeURIComponent(encoded);
    } catch (_e) {
        return encoded;
    }
}

/** Tags from a ListXxxTags or GetXxx answer. */
export function xmlTags(xml: string): Record<string, string> {
    const tags: Record<string, string> = {};
    for (const m of xmlMembers(xml, "Tags")) {
        const k = xmlText(m, "Key");
        if (k !== undefined) tags[k] = xmlText(m, "Value") ?? "";
    }
    return tags;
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

/** Condition values as given: keys with slashes (aws:RequestTag/team) joined up again. */
function flatCondition(m: Record<string, any>, prefix = ""): Record<string, any> {
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(m ?? {})) {
        const key = prefix ? `${prefix}/${k}` : k;
        if (v !== null && typeof v === "object" && !Array.isArray(v)) Object.assign(out, flatCondition(v, key));
        else out[key] = v;
    }
    return out;
}

/**
 * The JSON of a policy document given as a string or as YAML. Monk splits
 * map keys with slashes into nested maps; in a policy that can only happen
 * to condition keys, which are joined up again.
 */
export function policyJson(doc: unknown): string {
    if (doc === undefined || doc === null || doc === "") throw new Error("policy document is required");
    if (typeof doc === "string") return doc;
    const copy = JSON.parse(JSON.stringify(doc));
    const statements = Array.isArray(copy.Statement) ? copy.Statement : (copy.Statement ? [copy.Statement] : []);
    for (const s of statements) {
        if (s && typeof s.Condition === "object" && s.Condition !== null) {
            for (const op of Object.keys(s.Condition)) {
                const c = s.Condition[op];
                if (c && typeof c === "object" && !Array.isArray(c)) s.Condition[op] = flatCondition(c);
            }
        }
    }
    return JSON.stringify(copy);
}

/** JSON with object keys sorted, for telling whether two documents say the same. */
export function canonicalJson(text: string): string {
    let v: unknown;
    try {
        v = JSON.parse(text);
    } catch (_e) {
        return text;
    }
    const sort = (x: any): any => {
        if (Array.isArray(x)) return x.map(sort);
        if (x && typeof x === "object") {
            const out: any = {};
            for (const k of Object.keys(x).sort()) out[k] = sort(x[k]);
            return out;
        }
        return x;
    };
    return JSON.stringify(sort(v));
}

/** Request params for tags: Tags.member.N.Key / .Value. */
export function tagParams(tags: Record<string, string>): Record<string, string> {
    const p: Record<string, string> = {};
    let i = 1;
    for (const [k, v] of Object.entries(tags)) {
        p[`Tags.member.${i}.Key`] = k;
        p[`Tags.member.${i}.Value`] = v;
        i++;
    }
    return p;
}

/** Request params for a list: Name.member.N. */
export function listParams(name: string, items: string[]): Record<string, string> {
    const p: Record<string, string> = {};
    items.forEach((x, i) => { p[`${name}.member.${i + 1}`] = x; });
    return p;
}

/**
 * A name made fit for IAM: letters, digits and +=,.@_- only. Other
 * characters are dropped.
 */
export function formatIAMResourceName(name: string): string {
    return name.replace(/[^a-zA-Z0-9+=,.@_-]/g, "");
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

/**
 * Sends one Query API call and returns the XML answer. A failure throws an
 * Error that monkec/resilience understands, with the AWS error code as code.
 */
export function queryCall(url: string, service: string, version: string, action: string, params: Record<string, string | number | boolean | undefined>): string {
    let body = `Action=${encodeURIComponent(action)}&Version=${version}`;
    for (const [k, v] of Object.entries(params)) {
        if (v === undefined || v === null) continue;
        body += `&${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`;
    }
    let resp: any;
    try {
        resp = aws.post(url, {
            service,
            region: "us-east-1",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body,
            timeout: 30,
        });
    } catch (e) {
        throw failure(`${service} ${action} failed: ${e instanceof Error ? e.message : String(e)}`, "transport", 0, url, "", {});
    }
    if (!resp || !resp.statusCode) {
        throw failure(`${service} ${action} failed: ${resp?.error ?? "no response"}`, "transport", 0, url, "", {});
    }
    const text: string = resp.body ?? "";
    if (resp.statusCode >= 300) {
        const code = xmlText(text, "Code");
        const message = xmlText(text, "Message");
        const err = failure(`${service} ${action} failed: ${resp.statusCode}${code ? ` ${code}` : ""}${message ? `: ${message}` : ""}`, "status", resp.statusCode, url, text, resp.headers ?? {});
        if (code) err.code = code;
        throw err;
    }
    // A garbled answer must not read as an empty one.
    if (text.indexOf(`<${action}Response`) < 0) {
        throw failure(`${service} ${action} answered with something that is not its response`, "malformed", resp.statusCode, url, text, resp.headers ?? {});
    }
    return text;
}

/**
 * Base for IAM entities: calls to the IAM Query API, signed with the Monk
 * cluster's AWS credentials.
 */
export abstract class AWSIAMEntity<D extends AWSIAMDefinition, S extends AWSIAMState> extends MonkEntity<D, S> {
    /** One IAM call, not retried. */
    protected iamCall(action: string, params: Record<string, string | number | boolean | undefined> = {}): string {
        return queryCall(IAM_API, "iam", "2010-05-08", action, params);
    }

    /**
     * An IAM call, retried when that is safe: always when refused for now,
     * and, when idempotent, also when it may have gone through. Creates are
     * never idempotent.
     */
    protected iam(action: string, params: Record<string, string | number | boolean | undefined>, idempotent: boolean): string {
        return retry(() => this.iamCall(action, params), {
            when: (e) => THROTTLED.indexOf(iamErrorCode(e) ?? "") >= 0 || isRetryable(e, idempotent ? "PUT" : "POST"),
            what: `IAM ${action}`,
            budgetMs: 30000,
        });
    }

    /** An IAM read: undefined when what it names doesn't exist. */
    protected iamGet(action: string, params: Record<string, string>): string | undefined {
        try {
            return this.iam(action, params, true);
        } catch (e) {
            if (isNoSuchEntity(e)) return undefined;
            throw e;
        }
    }

    /** Every member of list across the pages of a List call. */
    protected iamList(action: string, params: Record<string, string>, list: string): string[] {
        const out: string[] = [];
        let marker: string | undefined;
        for (let page = 0; page < 100; page++) {
            const xml = this.iam(action, { ...params, Marker: marker }, true);
            out.push(...xmlMembers(xml, list));
            if (xmlText(xml, "IsTruncated") !== "true") break;
            marker = xmlText(xml, "Marker");
            if (!marker) break;
        }
        return out;
    }

    /**
     * Runs fn, trying again for a while when IAM says what it names does not
     * exist: something made moments ago (a policy, a role) may not be
     * visible everywhere yet.
     */
    protected whenVisible<T>(what: string, fn: () => T): T {
        return retry(fn, {
            when: (e) => isNoSuchEntity(e),
            what,
            attempts: 5,
            delayMs: 2000,
            budgetMs: 30000,
        });
    }

    /** The account the cluster's credentials belong to. */
    protected accountId(): string {
        const xml = retry(() => queryCall(STS_API, "sts", "2011-06-15", "GetCallerIdentity", {}), {
            when: (e) => THROTTLED.indexOf(iamErrorCode(e) ?? "") >= 0 || isRetryable(e, "GET"),
            what: "STS GetCallerIdentity",
            budgetMs: 30000,
        });
        const account = xmlText(xml, "Account");
        if (!account) throw failure("STS GetCallerIdentity answered without an account", "malformed", 200, STS_API, xml, {});
        return account;
    }

    /**
     * Brings a resource's tags to want, leaving the owner tag alone.
     * kind is Role, Policy or User; idParam and id name the resource.
     */
    protected syncTags(kind: string, idParam: string, id: string, want: Record<string, string>): void {
        const have = xmlTags(this.iam(`List${kind}Tags`, { [idParam]: id }, true));
        const remove = Object.keys(have).filter((k) => k !== OWNER_TAG && !(k in want));
        const set: Record<string, string> = {};
        for (const k of Object.keys(want)) if (have[k] !== want[k]) set[k] = want[k];
        if (remove.length > 0) this.iam(`Untag${kind}`, { [idParam]: id, ...listParams("TagKeys", remove) }, true);
        if (Object.keys(set).length > 0) this.iam(`Tag${kind}`, { [idParam]: id, ...tagParams(set) }, true);
    }

    /** The owner tag of a resource, if it has one. */
    protected ownerOf(kind: string, idParam: string, id: string): string | undefined {
        const xml = this.iamGet(`List${kind}Tags`, { [idParam]: id });
        return xml === undefined ? undefined : xmlTags(xml)[OWNER_TAG];
    }
}
