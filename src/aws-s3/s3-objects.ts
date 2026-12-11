import aws from "cloud/aws";
import crypto from "crypto";
import { retry, isRetryable, httpFailure } from "monkec/resilience";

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
 * The x-amz-checksum-sha256 header of a text body: S3 refuses some requests
 * without a checksum (lifecycle, CORS, tagging, DeleteObjects).
 */
export function checksumHeader(body: string): Record<string, string> {
    return { "x-amz-checksum-sha256": hexToBase64(crypto.sha256(body)) };
}

const BASE64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/**
 * Bytes given in hex, in base64. Not btoa of a binary string: Goja's btoa
 * encodes the string's UTF-8, so bytes from 0x80 come out as two.
 */
export function hexToBase64(hex: string): string {
    const bytes: number[] = [];
    for (let i = 0; i + 1 < hex.length; i += 2) bytes.push(parseInt(hex.slice(i, i + 2), 16));
    let out = "";
    for (let i = 0; i < bytes.length; i += 3) {
        const n = (bytes[i] << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0);
        out += BASE64[(n >> 18) & 63] + BASE64[(n >> 12) & 63];
        out += i + 1 < bytes.length ? BASE64[(n >> 6) & 63] : "=";
        out += i + 2 < bytes.length ? BASE64[n & 63] : "=";
    }
    return out;
}

/** The S3 error code of a failed request, e.g. NoSuchBucketPolicy. */
export function s3ErrorCode(err: unknown): string | undefined {
    const code = (err as any)?.code;
    if (typeof code === "string") return code;
    const f = httpFailure(err);
    const m = f ? /<Code>([^<]*)<\/Code>/.exec(f.body ?? "") : null;
    return m ? m[1] : undefined;
}

/** An object key as a URL path: each segment percent-encoded, slashes kept. */
export function encodeKey(key: string): string {
    return key.split("/").map((seg) => encodeURIComponent(seg)).join("/");
}

/**
 * Requests to one bucket, signed with the Monk cluster's AWS credentials.
 * Failures throw Errors that monkec/resilience understands; requests that
 * are safe to repeat are retried.
 */
export class BucketClient {
    constructor(readonly region: string, readonly bucket: string) {}

    url(path: string): string {
        return `https://${this.bucket}.s3.${this.region}.amazonaws.com${path}`;
    }

    /** Sends one request; an answer of 300 or more throws. */
    request(method: string, path: string, headers: Record<string, string> = {}, body?: string): { status: number; body: string; headers: Record<string, string> } {
        const url = this.url(path);
        const opts: any = { method, service: "s3", region: this.region, headers };
        if (body !== undefined) opts.body = body;
        let resp: any;
        switch (method) {
            case "GET": resp = aws.get(url, opts); break;
            case "PUT": resp = aws.put(url, opts); break;
            case "POST": resp = aws.post(url, opts); break;
            case "DELETE": resp = aws.delete(url, opts); break;
            default: resp = aws.do(url, opts); break;
        }
        const respHeaders: Record<string, string> = resp?.headers ?? {};
        if (!resp || !resp.statusCode) {
            throw requestFailure(`S3 ${method} ${this.bucket}${path} failed: ${resp?.error ?? "no response"}`, "transport", 0, method, url, "", {});
        }
        const text: string = resp.body ?? "";
        if (resp.statusCode >= 300) {
            const code = /<Code>([^<]*)<\/Code>/.exec(text)?.[1];
            const message = /<Message>([^<]*)<\/Message>/.exec(text)?.[1];
            const err = requestFailure(
                `S3 ${method} ${this.bucket}${path} failed: ${resp.statusCode}${code ? ` ${code}` : ""}${message ? `: ${message}` : ""}`,
                "status", resp.statusCode, method, url, text, respHeaders,
            );
            if (code) err.code = code;
            throw err;
        }
        return { status: resp.statusCode, body: text, headers: respHeaders };
    }

    /** Sends a request that is safe to repeat (GET, PUT, DELETE), retrying failures that allow it. */
    send(what: string, method: string, path: string, headers: Record<string, string> = {}, body?: string): { status: number; body: string; headers: Record<string, string> } {
        return retry(() => this.request(method, path, headers, body), {
            when: (e) => isRetryable(e, method),
            what,
            budgetMs: 30000,
        });
    }

    /** Uploads an object. body is text, or base64 when contentType is application/octet-stream. */
    putObject(key: string, body: string, headers: Record<string, string>): void {
        this.send(`uploading ${key}`, "PUT", `/${encodeKey(key)}`, headers, body);
    }

    /**
     * Rewrites an object's metadata in place (a copy onto itself), e.g. to
     * give an object uploaded as binary its real Content-Type.
     */
    setObjectMetadata(key: string, headers: Record<string, string>): void {
        const path = `/${encodeKey(key)}`;
        const all = {
            ...headers,
            "x-amz-copy-source": `/${this.bucket}/${encodeKey(key)}`,
            "x-amz-metadata-directive": "REPLACE",
        };
        retry(() => {
            const answer = this.request("PUT", path, all, "");
            // A copy can fail after S3 has answered 200: the error is then in the body.
            if (/<Error>/.test(answer.body)) {
                const code = /<Code>([^<]*)<\/Code>/.exec(answer.body)?.[1] ?? "InternalError";
                const err = requestFailure(`S3 copy of ${key} failed: ${code}`, "status", 500, "PUT", this.url(path), answer.body, answer.headers);
                err.code = code;
                throw err;
            }
            return answer;
        }, { when: (e) => isRetryable(e, "PUT"), what: `setting the metadata of ${key}`, budgetMs: 30000 });
    }

    /** An object's metadata headers (HeadObject); null when there is no such object. */
    headObject(key: string): Record<string, string> | null {
        try {
            return this.send(`reading ${key}`, "HEAD", `/${encodeKey(key)}`).headers;
        } catch (err) {
            if (httpFailure(err)?.status === 404) return null;
            throw err;
        }
    }

    /** Deletes an object; one that is gone counts as deleted. */
    deleteObject(key: string): void {
        try {
            this.send(`deleting ${key}`, "DELETE", `/${encodeKey(key)}`);
        } catch (err) {
            if (httpFailure(err)?.status !== 404) throw err;
        }
    }

    /** Sets the bucket policy (PutBucketPolicy). */
    putPolicy(policy: string): void {
        this.send(`setting the policy of bucket ${this.bucket}`, "PUT", "/?policy", { "Content-Type": "application/json" }, policy);
    }

    /** The bucket policy, or null when the bucket has none. */
    getPolicy(): string | null {
        // self, not this, in the arrow function: on the Goja in Monk 4.0.3, a
        // method with an arrow function that uses this hands its catch this
        // instead of the error, so the 404 for "no policy" got lost.
        const self = this;
        try {
            return retry(() => {
                const answer = self.request("GET", "/?policy");
                try {
                    JSON.parse(answer.body);
                } catch (_e) {
                    throw requestFailure(`S3 GET policy of ${self.bucket}: the answer is not JSON`, "malformed", answer.status, "GET", self.url("/?policy"), answer.body, answer.headers);
                }
                return answer.body;
            }, { when: (e) => isRetryable(e, "GET"), what: `reading the policy of bucket ${this.bucket}`, budgetMs: 30000 });
        } catch (err) {
            if (s3ErrorCode(err) === "NoSuchBucketPolicy") return null;
            throw err;
        }
    }

    /** Removes the bucket policy (DeleteBucketPolicy); false when there was none, or no bucket. */
    deletePolicy(): boolean {
        try {
            this.send(`deleting the policy of bucket ${this.bucket}`, "DELETE", "/?policy");
            return true;
        } catch (err) {
            const code = s3ErrorCode(err);
            if (httpFailure(err)?.status === 404 || code === "NoSuchBucketPolicy" || code === "NoSuchBucket") return false;
            throw err;
        }
    }

    /** Keys of the objects under prefix. */
    listKeys(prefix: string): string[] {
        const keys: string[] = [];
        let token = "";
        for (let page = 0; page < 1000; page++) {
            const path = `/?list-type=2&max-keys=1000${prefix ? `&prefix=${encodeURIComponent(prefix)}` : ""}${token ? `&continuation-token=${encodeURIComponent(token)}` : ""}`;
            const answer = this.send(`listing objects in ${this.bucket}`, "GET", path);
            if (!/<ListBucketResult[\s>]/.test(answer.body)) {
                throw requestFailure(`S3 list of ${this.bucket}: the answer is not a ListBucketResult`, "malformed", answer.status, "GET", this.url(path), answer.body, answer.headers);
            }
            const re = /<Contents>[\s\S]*?<Key>([^<]*)<\/Key>[\s\S]*?<\/Contents>/g;
            let m: RegExpExecArray | null;
            while ((m = re.exec(answer.body)) !== null) keys.push(unescapeXml(m[1]));
            if (!/<IsTruncated>true<\/IsTruncated>/.test(answer.body)) break;
            token = /<NextContinuationToken>([^<]*)<\/NextContinuationToken>/.exec(answer.body)?.[1] ?? "";
            if (!token) break;
            token = unescapeXml(token);
        }
        return keys;
    }
}

export function unescapeXml(s: string): string {
    return s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");
}
