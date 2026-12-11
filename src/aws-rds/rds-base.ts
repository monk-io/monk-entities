import { MonkEntity } from "monkec/base";
import { retry, isRetryable, OWNER_TAG } from "monkec/resilience";
import aws from "cloud/aws";

/** OWNER_TAG (monk.io/owner) says which Monk entity made an instance, subnet group or security group. */
export { OWNER_TAG };

/** Error codes that say a request was refused for now, not carried out. */
const THROTTLED = ["Throttling", "ThrottlingException", "RequestLimitExceeded", "RequestThrottled"];

/** An element of an XML answer: its name, child elements and text. */
export interface XNode {
    name: string;
    /** Child elements (XNode; typed loosely: the schema generator can't follow recursive types). */
    children: any[];
    text: string;
}

export function unescapeXml(s: string): string {
    return s
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'")
        .replace(/&#xD;/g, "\r")
        .replace(/&#xA;/g, "\n")
        .replace(/&#(\d+);/g, (_m, d) => String.fromCharCode(parseInt(d, 10)))
        .replace(/&amp;/g, "&");
}

/**
 * Parses the XML AWS Query APIs answer with: elements and text, no
 * attributes (AWS puts only xmlns on them). The result is a root with the
 * document's element as its child.
 */
export function parseXml(xml: string): XNode {
    const root: XNode = { name: "", children: [], text: "" };
    const stack: XNode[] = [root];
    const re = /<(\/?)([A-Za-z_][\w.:-]*)([^>]*?)(\/?)>|<\?[\s\S]*?\?>|<!--[\s\S]*?-->|([^<]+)/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(xml)) !== null) {
        const top = stack[stack.length - 1];
        if (m[5] !== undefined) {
            top.text += m[5];
            continue;
        }
        if (m[2] === undefined) continue; // declaration or comment
        if (m[1] === "/") {
            if (stack.length > 1 && top.name === m[2]) stack.pop();
            continue;
        }
        const node: XNode = { name: m[2], children: [], text: "" };
        top.children.push(node);
        if (m[4] !== "/") stack.push(node);
    }
    const tidy = (n: XNode) => {
        n.text = unescapeXml(n.text.trim());
        n.children.forEach(tidy);
    };
    tidy(root);
    return root;
}

/** The first child element of n named name. */
export function child(n: XNode | undefined, name: string): XNode | undefined {
    return n?.children.find((c) => c.name === name);
}

/** The child elements of n named name; all of them without a name. */
export function children(n: XNode | undefined, name?: string): XNode[] {
    if (!n) return [];
    return name === undefined ? n.children : n.children.filter((c) => c.name === name);
}

/** The element at path below n, following first children by name. */
export function at(n: XNode | undefined, ...path: string[]): XNode | undefined {
    let cur = n;
    for (const p of path) cur = child(cur, p);
    return cur;
}

/** The text of the element at path below n; undefined if there is none. */
export function text(n: XNode | undefined, ...path: string[]): string | undefined {
    return at(n, ...path)?.text;
}

/** The first element named name anywhere below n. */
export function findNode(n: XNode | undefined, name: string): XNode | undefined {
    if (!n) return undefined;
    for (const c of n.children) {
        if (c.name === name) return c;
        const deeper = findNode(c, name);
        if (deeper) return deeper;
    }
    return undefined;
}

export function num(s: string | undefined): number | undefined {
    if (s === undefined || s === "") return undefined;
    const n = Number(s);
    return isNaN(n) ? undefined : n;
}

export function bool(s: string | undefined): boolean | undefined {
    if (s === undefined || s === "") return undefined;
    return s === "true";
}

export type Params = Record<string, string | number | boolean | undefined | null>;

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

/** The AWS error code of a failed request, e.g. DBInstanceNotFound. */
export function awsErrorCode(err: unknown): string | undefined {
    const code = (err as any)?.code;
    return typeof code === "string" ? code : undefined;
}

/** Whether a request was refused because of the request rate. */
export function isThrottled(err: unknown): boolean {
    return THROTTLED.indexOf(awsErrorCode(err) ?? "") >= 0;
}

/**
 * Sends one AWS Query API call (RDS, EC2) and returns the parsed answer: its
 * <ActionResponse> element. A failure throws an Error monkec/resilience
 * understands, with the AWS error code as code.
 */
export function queryCall(url: string, service: string, region: string, version: string, action: string, params: Params): XNode {
    let body = `Action=${encodeURIComponent(action)}&Version=${version}`;
    for (const [k, v] of Object.entries(params)) {
        if (v === undefined || v === null) continue;
        body += `&${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`;
    }
    let resp: any;
    try {
        resp = aws.post(url, {
            service,
            region,
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body,
            timeout: 60,
        });
    } catch (e) {
        throw failure(`${service} ${action} failed: ${e instanceof Error ? e.message : String(e)}`, "transport", 0, url, "", {});
    }
    if (!resp || !resp.statusCode) {
        throw failure(`${service} ${action} failed: ${resp?.error ?? "no response"}`, "transport", 0, url, "", {});
    }
    const raw: string = resp.body ?? "";
    const doc = parseXml(raw);
    if (resp.statusCode >= 300) {
        const err = findNode(doc, "Error");
        const code = text(err, "Code");
        const message = text(err, "Message");
        const e = failure(`${service} ${action} failed: ${resp.statusCode}${code ? ` ${code}` : ""}${message ? `: ${message}` : ""}`, "status", resp.statusCode, url, raw, resp.headers ?? {});
        if (code) e.code = code;
        throw e;
    }
    // A garbled answer must not read as an empty one.
    const answer = child(doc, `${action}Response`);
    if (!answer) {
        throw failure(`${service} ${action} answered with something that is not its response`, "malformed", resp.statusCode, url, raw, resp.headers ?? {});
    }
    return answer;
}

/**
 * Sends a Query API call, again when that is safe: always when it was
 * refused for now, and when idempotent also when it may have gone through.
 * Creates are not idempotent: they are never sent twice.
 */
export function queryRetried(url: string, service: string, region: string, version: string, action: string, params: Params, idempotent: boolean): XNode {
    return retry(() => queryCall(url, service, region, version, action, params), {
        when: (e) => isThrottled(e) || isRetryable(e, idempotent ? "PUT" : "POST"),
        what: `${service} ${action}`,
        budgetMs: 60000,
    });
}

/** An RDS API call in region; returns its <ActionResult>. */
export function rdsCall(region: string, action: string, params: Params, idempotent: boolean): XNode {
    const resp = queryRetried(`https://rds.${region}.amazonaws.com/`, "rds", region, "2014-10-31", action, params, idempotent);
    return child(resp, `${action}Result`) ?? { name: `${action}Result`, children: [], text: "" };
}

/** An EC2 API call in region; returns its <ActionResponse>. */
export function ec2Call(region: string, action: string, params: Params, idempotent: boolean): XNode {
    return queryRetried(`https://ec2.${region}.amazonaws.com/`, "ec2", region, "2016-11-15", action, params, idempotent);
}

/** Request params for an RDS list: Name.member.N. */
export function listParams(name: string, items: string[]): Params {
    const p: Params = {};
    items.forEach((x, i) => { p[`${name}.member.${i + 1}`] = x; });
    return p;
}

/** Request params for RDS tags: Tags.member.N.Key / .Value. */
export function tagParams(tags: Record<string, string>): Params {
    const p: Params = {};
    let i = 1;
    for (const [k, v] of Object.entries(tags)) {
        p[`Tags.member.${i}.Key`] = k;
        p[`Tags.member.${i}.Value`] = v;
        i++;
    }
    return p;
}

/** Tags from an RDS <TagList>. */
export function rdsTags(list: XNode | undefined): Record<string, string> {
    const tags: Record<string, string> = {};
    for (const t of children(list, "Tag")) {
        const k = text(t, "Key");
        if (k !== undefined) tags[k] = text(t, "Value") ?? "";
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

/** The message of an error, for output. */
export function errorText(e: unknown): string {
    return e instanceof Error ? e.message : String(e);
}

export interface RDSRegionalDefinition {
    /** @description AWS region, e.g. us-east-1 */
    region: string;
}

export interface RDSRegionalState {
    /** @description Someone else made the resource and the definition adopts it (adopt: true): Monk never changes or deletes it */
    existing?: boolean;
}

/**
 * Base for the package's entities: RDS and EC2 calls in the definition's
 * region, signed with the Monk cluster's AWS credentials.
 */
export abstract class AWSRDSRegionalEntity<D extends RDSRegionalDefinition, S extends RDSRegionalState> extends MonkEntity<D, S> {
    protected region!: string;

    protected override before(): void {
        this.region = this.definition.region;
    }

    /** An RDS call; idempotent ones are retried when they may have failed midway. */
    protected rds(action: string, params: Params, idempotent: boolean): XNode {
        return rdsCall(this.region, action, params, idempotent);
    }

    /** Tags of an RDS resource by ARN. */
    protected rdsTagsOf(arn: string): Record<string, string> {
        return rdsTags(child(this.rds("ListTagsForResource", { ResourceName: arn }, true), "TagList"));
    }

    /**
     * Brings an RDS resource's tags to want, leaving the owner tag alone.
     * have are its tags now.
     */
    protected syncRdsTags(arn: string, have: Record<string, string>, want: Record<string, string>): void {
        const remove = Object.keys(have).filter((k) => k !== OWNER_TAG && !(k in want));
        const set: Record<string, string> = {};
        for (const k of Object.keys(want)) if (have[k] !== want[k]) set[k] = want[k];
        if (remove.length > 0) this.rds("RemoveTagsFromResource", { ResourceName: arn, ...listParams("TagKeys", remove) }, true);
        if (Object.keys(set).length > 0) this.rds("AddTagsToResource", { ResourceName: arn, ...tagParams(set) }, true);
    }
}
