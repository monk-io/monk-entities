import { MonkEntity } from "monkec/base";
import { retry, isRetryable } from "monkec/resilience";
import aws from "cloud/aws";

/**
 * Base definition interface for AWS Neptune entities.
 * @interface AWSNeptuneDefinition
 */
export interface AWSNeptuneDefinition {
    /** @description AWS region for the Neptune resource, e.g. us-east-1 */
    region: string;
}

/**
 * Base state interface for AWS Neptune entities.
 * @interface AWSNeptuneState
 */
export interface AWSNeptuneState {
    /** @description Indicates if the resource pre-existed before this entity managed it; such resources are left in place on delete */
    existing?: boolean;
}

/** The tag that says which Monk entity made a resource. */
export const OWNER_TAG = "monk.io/owner";

// ==================== XML ====================

/** An element of an AWS XML answer: its name, child elements and text. */
export interface XmlNode {
    name: string;
    /** Child elements (XmlNode; typed loosely, as monkec can't make schemas of recursive types). */
    children: any[];
    text: string;
}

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

/**
 * Parses the XML AWS Query APIs answer with: elements and text, without
 * attributes (namespaces), comments or processing instructions.
 */
export function parseXml(xml: string): XmlNode {
    const root: XmlNode = { name: "", children: [], text: "" };
    const stack: XmlNode[] = [root];
    const re = /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<(\/?)([A-Za-z_][\w.:-]*)[^>]*?(\/?)>/g;
    let last = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(xml)) !== null) {
        const top = stack[stack.length - 1];
        if (m.index > last) top.text += xml.slice(last, m.index);
        last = re.lastIndex;
        if (m[2] === undefined) continue; // comment or <?xml ...?>
        if (m[1] === "/") {
            if (stack.length > 1) {
                const done = stack.pop()!;
                done.text = xmlUnescape(done.text.trim());
            }
            continue;
        }
        const node: XmlNode = { name: m[2], children: [], text: "" };
        top.children.push(node);
        if (m[3] !== "/") stack.push(node);
    }
    return root;
}

/** The first child element of node named name. */
export function child(node: XmlNode | undefined, name: string): XmlNode | undefined {
    return node?.children.find((c) => c.name === name);
}

/** Every child element of node named name. */
export function childrenOf(node: XmlNode | undefined, name: string): XmlNode[] {
    return node ? node.children.filter((c) => c.name === name) : [];
}

/** The text of node's first child element named name, if there is one. */
export function textOf(node: XmlNode | undefined, name: string): string | undefined {
    return child(node, name)?.text;
}

/** The first element named name anywhere under node, depth first. */
export function findNode(node: XmlNode | undefined, name: string): XmlNode | undefined {
    if (!node) return undefined;
    for (const c of node.children) {
        if (c.name === name) return c;
        const deeper = findNode(c, name);
        if (deeper) return deeper;
    }
    return undefined;
}

/** The items of the list element listName under node: <listName><item/>...</listName>. */
export function listOf(node: XmlNode | undefined, listName: string): XmlNode[] {
    return child(node, listName)?.children ?? [];
}

/** The texts of the items of the list element listName under node. */
export function textsOf(node: XmlNode | undefined, listName: string): string[] {
    return listOf(node, listName).map((c) => c.text);
}

// ==================== Query API ====================

/** The AWS error code of a failed call, e.g. DBClusterNotFoundFault. */
export function errorCode(err: unknown): string | undefined {
    const code = (err as any)?.code;
    return typeof code === "string" ? code : undefined;
}

/** Whether err says the resource named in the call does not exist. */
export function isNotFound(err: unknown): boolean {
    const code = errorCode(err) ?? "";
    return (err as any)?.status === 404 || /NotFound/.test(code);
}

/** AWS error codes that say the call was refused for now, not carried out. */
export const THROTTLED = ["Throttling", "ThrottlingException", "Throttled", "RequestLimitExceeded", "TooManyRequestsException", "RequestThrottled"];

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

/**
 * One call to an AWS Query API (RDS, EC2, CloudWatch): a form-encoded POST,
 * answered in XML. Returns the parsed answer; throws errors
 * monkec/resilience understands, with the AWS error code as code.
 */
export function queryCall(service: string, region: string, version: string, action: string, params: Record<string, string>): XmlNode {
    const url = `https://${service}.${region}.amazonaws.com/`;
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
        const err = findNode(parseXml(text), "Error");
        const code = textOf(err, "Code");
        const message = textOf(err, "Message");
        let msg = `${service} ${action} failed: ${resp.statusCode}`;
        if (code) msg += ` ${code}`;
        if (message) msg += `: ${message}`;
        else if (!code && text) msg += `: ${text.slice(0, 200)}`;
        throw failure(msg, "status", resp.statusCode, url, text, code, resp.headers);
    }
    const doc = parseXml(text);
    const answer = child(doc, `${action}Response`);
    // A garbled answer must not read as an empty one.
    if (!answer) {
        throw failure(`${service} ${action} answered with something that is not its response`, "malformed", resp.statusCode, url, text, undefined, resp.headers);
    }
    return child(answer, `${action}Result`) ?? answer;
}

/**
 * Sends a Query API call, retrying what is safe to send again: anything
 * refused for now and, when idempotent (reads, modifies, deletes), calls
 * that may have gone through. Creates are never resent.
 */
export function sendQuery(service: string, region: string, version: string, action: string, params: Record<string, string>, idempotent: boolean): XmlNode {
    return retry(() => queryCall(service, region, version, action, params), {
        when: (e) => THROTTLED.indexOf(errorCode(e) ?? "") >= 0 || isRetryable(e, idempotent ? "PUT" : "POST"),
        what: `${service} ${action}`,
        budgetMs: 30000,
    });
}

// ==================== Parameters ====================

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

/** Adds a list as name.1, name.2, ... params (name holds the member name, e.g. VpcSecurityGroupIds.VpcSecurityGroupId). */
export function listParams(params: Record<string, string>, name: string, values: readonly string[]): void {
    values.forEach((v, i) => { params[`${name}.${i + 1}`] = v; });
}

/** Adds tags as RDS's Tags.Tag.N.Key / Tags.Tag.N.Value params. */
export function tagParams(params: Record<string, string>, tags: Record<string, string>): void {
    let i = 1;
    for (const [k, v] of Object.entries(tags)) {
        params[`Tags.Tag.${i}.Key`] = k;
        params[`Tags.Tag.${i}.Value`] = v;
        i++;
    }
}

/** Sets params[key] when value is given. */
export function setParam(params: Record<string, string>, key: string, value: string | number | boolean | undefined): void {
    if (value !== undefined && value !== null && value !== "") params[key] = String(value);
}

/** Whether two lists hold the same strings, in any order. */
export function sameSet(a: readonly string[], b: readonly string[]): boolean {
    if (a.length !== b.length) return false;
    const s = [...a].sort();
    const t = [...b].sort();
    return s.every((v, i) => v === t[i]);
}

/**
 * Base class for AWS Neptune entities: calls to the RDS Query API
 * (form-encoded POSTs to https://rds.<region>.amazonaws.com/, answered in
 * XML, signed as service "rds"), which manages Neptune with Engine=neptune.
 */
export abstract class AWSNeptuneEntity<
    TDefinition extends AWSNeptuneDefinition,
    TState extends AWSNeptuneState
> extends MonkEntity<TDefinition, TState> {

    protected get region(): string {
        return this.definition.region;
    }

    /** Sends one Neptune (RDS) call and returns its result element. */
    protected send(action: string, params: Record<string, string>, idempotent: boolean): XmlNode {
        return sendQuery("rds", this.region, "2014-10-31", action, params, idempotent);
    }

    /** Every item of a paginated Describe* call: the items of listName from each page. */
    protected describeAll(action: string, params: Record<string, string>, listName: string): XmlNode[] {
        const items: XmlNode[] = [];
        let marker: string | undefined;
        for (let page = 0; page < 100; page++) {
            const p: Record<string, string> = { ...params };
            if (marker) p.Marker = marker;
            const result = this.send(action, p, true);
            items.push(...listOf(result, listName));
            marker = textOf(result, "Marker");
            if (!marker) break;
        }
        return items;
    }

    /** The tags of the resource with this ARN. */
    protected listTags(arn: string): Record<string, string> {
        const result = this.send("ListTagsForResource", { ResourceName: arn }, true);
        const tags: Record<string, string> = {};
        for (const t of listOf(result, "TagList")) {
            const k = textOf(t, "Key");
            if (k !== undefined) tags[k] = textOf(t, "Value") ?? "";
        }
        return tags;
    }

    /** The resource's owner tag, if it has one. */
    protected ownerOf(arn: string | undefined): string | undefined {
        if (!arn) return undefined;
        return this.listTags(arn)[OWNER_TAG];
    }

    /** The tags to create a resource with: the definition's and the owner tag. */
    protected createTags(tags: Record<string, any> | undefined): Record<string, string> {
        return { ...flatStrings(tags), [OWNER_TAG]: this.path };
    }

    /**
     * Brings the resource's tags to the definition's, leaving the owner tag
     * alone. On a resource that existed before, tags are only added.
     */
    protected syncTags(arn: string, tags: Record<string, any> | undefined, existing: boolean): void {
        const want = flatStrings(tags);
        const have = this.listTags(arn);
        const remove = existing ? [] : Object.keys(have).filter((k) => k !== OWNER_TAG && !(k in want));
        const set: Record<string, string> = {};
        for (const k of Object.keys(want)) if (have[k] !== want[k]) set[k] = want[k];
        if (remove.length > 0) {
            const params: Record<string, string> = { ResourceName: arn };
            listParams(params, "TagKeys.member", remove);
            this.send("RemoveTagsFromResource", params, true);
        }
        if (Object.keys(set).length > 0) {
            const params: Record<string, string> = { ResourceName: arn };
            tagParams(params, set);
            this.send("AddTagsToResource", params, true);
        }
    }
}
