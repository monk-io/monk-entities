import aws from "cloud/aws";
import { retry, isRetryable, httpFailure } from "monkec/resilience";

/** The CloudFront API, a global service signed for us-east-1. */
export const CLOUDFRONT_API = "https://cloudfront.amazonaws.com/2020-05-31";

/** XML namespace of CloudFront request bodies. */
export const CLOUDFRONT_XMLNS = "http://cloudfront.amazonaws.com/doc/2020-05-31/";

/** A CloudFront API answer. */
export interface CloudFrontAnswer {
    status: number;
    body: string;
    headers: Record<string, string>;
    /** The ETag header, without quotes; CloudFront wants it back in If-Match. */
    etag?: string;
}

/** A response header by name in any case. */
export function headerValue(headers: Record<string, string> | undefined, name: string): string | undefined {
    const want = name.toLowerCase();
    for (const k of Object.keys(headers ?? {})) {
        if (k.toLowerCase() === want) return (headers as Record<string, string>)[k];
    }
    return undefined;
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

/** The CloudFront error code of a failed request, e.g. NoSuchOriginAccessControl. */
export function cloudFrontErrorCode(err: unknown): string | undefined {
    const code = (err as any)?.code;
    if (typeof code === "string") return code;
    const f = httpFailure(err);
    return f ? xmlText(f.body ?? "", "Code") : undefined;
}

/** The text of the first <tag> element in xml, unescaped; undefined if there is none. */
export function xmlText(xml: string, tag: string): string | undefined {
    const m = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`).exec(xml);
    if (m) return unescapeXml(m[1]);
    if (new RegExp(`<${tag}(?:\\s[^>]*)?/>`).test(xml)) return "";
    return undefined;
}

/** The inner XML of every <tag> element in xml. */
export function xmlBlocks(xml: string, tag: string): string[] {
    const out: string[] = [];
    const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, "g");
    let m: RegExpExecArray | null;
    while ((m = re.exec(xml)) !== null) out.push(m[1]);
    return out;
}

export function escapeXml(unsafe: string): string {
    return String(unsafe).replace(/[<>&'"]/g, (c) => {
        switch (c) {
            case "<": return "&lt;";
            case ">": return "&gt;";
            case "&": return "&amp;";
            case "'": return "&apos;";
            default: return "&quot;";
        }
    });
}

export function unescapeXml(s: string): string {
    return s
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'")
        .replace(/&amp;/g, "&");
}

/**
 * Sends one request to the CloudFront API. A failure throws an Error that
 * monkec/resilience understands, with CloudFront's error code as code.
 */
export function cloudFrontRequest(method: string, path: string, body?: string, headers?: Record<string, string>): CloudFrontAnswer {
    const url = `${CLOUDFRONT_API}${path}`;
    const h: Record<string, string> = { ...(headers ?? {}) };
    if (body !== undefined) h["Content-Type"] = "application/xml";
    const opts: any = { service: "cloudfront", region: "us-east-1", headers: h };
    if (body !== undefined) opts.body = body;
    let resp: any;
    switch (method) {
        case "GET": resp = aws.get(url, opts); break;
        case "POST": resp = aws.post(url, opts); break;
        case "PUT": resp = aws.put(url, opts); break;
        case "DELETE": resp = aws.delete(url, opts); break;
        default: throw new Error(`unsupported method ${method}`);
    }
    const respHeaders: Record<string, string> = resp?.headers ?? {};
    if (!resp || !resp.statusCode) {
        throw requestFailure(`CloudFront ${method} ${path} failed: ${resp?.error ?? "no response"}`, "transport", 0, method, url, "", {});
    }
    if (resp.statusCode >= 300) {
        const code = xmlText(resp.body ?? "", "Code");
        const message = xmlText(resp.body ?? "", "Message");
        const err = requestFailure(
            `CloudFront ${method} ${path} failed: ${resp.statusCode}${code ? ` ${code}` : ""}${message ? `: ${message}` : ""}`,
            "status", resp.statusCode, method, url, resp.body ?? "", respHeaders,
        );
        if (code) err.code = code;
        throw err;
    }
    const etag = headerValue(respHeaders, "ETag");
    return { status: resp.statusCode, body: resp.body ?? "", headers: respHeaders, etag: etag ? etag.replace(/"/g, "") : undefined };
}

/**
 * Sends a request, retrying what is safe to send again. idempotent says a
 * POST is safe to repeat (CloudFront deduplicates it, e.g. by CallerReference).
 */
export function cloudFrontSend(what: string, method: string, path: string, body?: string, headers?: Record<string, string>, idempotent = false): CloudFrontAnswer {
    const as = idempotent ? "PUT" : method;
    return retry(() => cloudFrontRequest(method, path, body, headers), {
        when: (e) => isRetryable(e, as),
        what,
        budgetMs: 30000,
    });
}

/** Throws a malformed-answer failure: the answer lacked what it should hold. */
export function malformed(what: string, method: string, path: string, answer: CloudFrontAnswer): never {
    throw requestFailure(`CloudFront ${method} ${path}: ${what}`, "malformed", answer.status, method, `${CLOUDFRONT_API}${path}`, answer.body, answer.headers);
}

/** The XML of an invalidation batch for paths. */
export function invalidationBatchXml(paths: string[], callerReference: string): string {
    return [
        `<?xml version="1.0" encoding="UTF-8"?>`,
        `<InvalidationBatch xmlns="${CLOUDFRONT_XMLNS}">`,
        `  <Paths>`,
        `    <Quantity>${paths.length}</Quantity>`,
        `    <Items>`,
        ...paths.map((p) => `      <Path>${escapeXml(p)}</Path>`),
        `    </Items>`,
        `  </Paths>`,
        `  <CallerReference>${escapeXml(callerReference)}</CallerReference>`,
        `</InvalidationBatch>`,
    ].join("\n");
}

/**
 * Paths to invalidate as given to an action: a list, or one string of
 * comma-separated paths; ["/*"] when none are given.
 */
export function parsePaths(arg: unknown): string[] {
    let paths: string[] = [];
    let explicit = false;
    if (Array.isArray(arg)) {
        paths = arg.map((p) => String(p));
        explicit = true;
    } else if (typeof arg === "string" && arg.trim().startsWith("[")) {
        let parsed: unknown;
        try {
            parsed = JSON.parse(arg);
        } catch (_e) {
            throw new Error(`paths is not a valid JSON list: ${arg}`);
        }
        if (!Array.isArray(parsed)) throw new Error(`paths is not a valid JSON list: ${arg}`);
        paths = parsed.map((p) => String(p));
        explicit = true;
    } else if (typeof arg === "string") {
        paths = arg.split(",");
    }
    paths = paths.map((p) => p.trim()).filter((p) => p.length > 0).map((p) => (p.startsWith("/") ? p : `/${p}`));
    if (paths.length === 0 && explicit) throw new Error("At least one path is required for invalidation");
    return paths.length > 0 ? paths : ["/*"];
}
