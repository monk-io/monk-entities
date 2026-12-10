import aws from "cloud/aws";
import blobs from "blobs";
import cli from "cli";
import { retry, isRetryable } from "monkec/resilience";
import { BucketClient, requestFailure } from "./s3-objects.ts";

/** A file of a static site, as bytes. */
export interface SiteFile {
    /** Path relative to the site root, with / separators and no leading slash. */
    path: string;
    data: Uint8Array;
    /** Content-Type to upload with, overriding the one guessed from the extension. */
    content_type?: string;
}

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/** Bytes of base64 text (whitespace is ignored). */
export function base64ToBytes(text: string): Uint8Array {
    const lookup: number[] = [];
    for (let i = 0; i < B64.length; i++) lookup[B64.charCodeAt(i)] = i;
    lookup["-".charCodeAt(0)] = 62;
    lookup["_".charCodeAt(0)] = 63;
    const clean = text.replace(/[^A-Za-z0-9+/\-_]/g, "");
    const out = new Uint8Array(Math.floor((clean.length * 3) / 4));
    let n = 0;
    let buf = 0;
    let bits = 0;
    for (let i = 0; i < clean.length; i++) {
        buf = (buf << 6) | lookup[clean.charCodeAt(i)];
        bits += 6;
        if (bits >= 8) {
            bits -= 8;
            out[n++] = (buf >> bits) & 0xff;
        }
    }
    return n === out.length ? out : out.subarray(0, n);
}

/** Base64 text of bytes. */
export function bytesToBase64(data: Uint8Array): string {
    const parts: string[] = [];
    let chunk: string[] = [];
    let i = 0;
    for (; i + 2 < data.length; i += 3) {
        const v = (data[i] << 16) | (data[i + 1] << 8) | data[i + 2];
        chunk.push(B64[(v >> 18) & 63] + B64[(v >> 12) & 63] + B64[(v >> 6) & 63] + B64[v & 63]);
        if (chunk.length >= 4096) {
            parts.push(chunk.join(""));
            chunk = [];
        }
    }
    const rest = data.length - i;
    if (rest === 1) {
        const v = data[i] << 16;
        chunk.push(B64[(v >> 18) & 63] + B64[(v >> 12) & 63] + "==");
    } else if (rest === 2) {
        const v = (data[i] << 16) | (data[i + 1] << 8);
        chunk.push(B64[(v >> 18) & 63] + B64[(v >> 12) & 63] + B64[(v >> 6) & 63] + "=");
    }
    parts.push(chunk.join(""));
    return parts.join("");
}

/** UTF-8 bytes of a string. */
export function utf8Bytes(text: string): Uint8Array {
    const out: number[] = [];
    for (let i = 0; i < text.length; i++) {
        let c = text.charCodeAt(i);
        if (c >= 0xd800 && c <= 0xdbff && i + 1 < text.length) {
            const d = text.charCodeAt(i + 1);
            if (d >= 0xdc00 && d <= 0xdfff) {
                c = 0x10000 + ((c - 0xd800) << 10) + (d - 0xdc00);
                i++;
            }
        }
        if (c < 0x80) out.push(c);
        else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 63));
        else if (c < 0x10000) out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
        else out.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 63), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
    }
    return new Uint8Array(out);
}

/** The text of UTF-8 bytes; null when they are not valid UTF-8 or hold a NUL. */
export function decodeUtf8(data: Uint8Array): string | null {
    const parts: string[] = [];
    let units: number[] = [];
    let i = 0;
    while (i < data.length) {
        const b = data[i];
        let cp: number;
        let need: number;
        if (b === 0) return null;
        if (b < 0x80) { cp = b; need = 0; }
        else if (b >= 0xc2 && b <= 0xdf) { cp = b & 0x1f; need = 1; }
        else if (b >= 0xe0 && b <= 0xef) { cp = b & 0x0f; need = 2; }
        else if (b >= 0xf0 && b <= 0xf4) { cp = b & 0x07; need = 3; }
        else return null;
        for (let k = 1; k <= need; k++) {
            const c = data[i + k];
            if (c === undefined || (c & 0xc0) !== 0x80) return null;
            cp = (cp << 6) | (c & 0x3f);
        }
        if ((need === 2 && (cp < 0x800 || (cp >= 0xd800 && cp <= 0xdfff))) || (need === 3 && (cp < 0x10000 || cp > 0x10ffff))) return null;
        i += need + 1;
        if (cp >= 0x10000) {
            cp -= 0x10000;
            units.push(0xd800 + (cp >> 10), 0xdc00 + (cp & 0x3ff));
        } else {
            units.push(cp);
        }
        if (units.length >= 8192) {
            parts.push(String.fromCharCode.apply(null, units));
            units = [];
        }
    }
    parts.push(String.fromCharCode.apply(null, units));
    return parts.join("");
}

function cString(data: Uint8Array, start: number, length: number): string {
    let end = start;
    while (end < start + length && data[end] !== 0) end++;
    return decodeUtf8(data.subarray(start, end)) ?? "";
}

function octal(data: Uint8Array, start: number, length: number): number {
    if (data[start] & 0x80) {
        // GNU base-256 for large sizes
        let v = 0;
        for (let i = start + 1; i < start + length; i++) v = v * 256 + data[i];
        return v;
    }
    const s = cString(data, start, length).trim();
    return s ? parseInt(s, 8) : 0;
}

/** A path as a key: / separators, without ./ or leading slashes. */
export function normalizePath(path: string): string {
    let p = path.replace(/\\/g, "/");
    while (p.startsWith("./")) p = p.slice(2);
    p = p.replace(/^\/+/, "");
    return p;
}

/** The regular files of a tar archive (ustar, PAX and GNU long names). */
export function parseTar(data: Uint8Array): SiteFile[] {
    const files: SiteFile[] = [];
    let offset = 0;
    let longName: string | undefined;
    let paxPath: string | undefined;
    while (offset + 512 <= data.length) {
        let empty = true;
        for (let i = offset; i < offset + 512; i++) {
            if (data[i] !== 0) { empty = false; break; }
        }
        if (empty) break;
        const name = cString(data, offset, 100);
        const size = octal(data, offset + 124, 12);
        const typeflag = String.fromCharCode(data[offset + 156] || 48);
        const magic = cString(data, offset + 257, 6);
        const prefix = magic.startsWith("ustar") ? cString(data, offset + 345, 155) : "";
        const bodyStart = offset + 512;
        const body = data.subarray(bodyStart, bodyStart + size);
        offset = bodyStart + Math.ceil(size / 512) * 512;
        if (typeflag === "L") {
            longName = cString(body, 0, body.length);
            continue;
        }
        if (typeflag === "x") {
            const records = decodeUtf8(body) ?? "";
            const m = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(records);
            if (m) paxPath = m[1];
            continue;
        }
        if (typeflag === "g") continue;
        const full = paxPath ?? longName ?? (prefix ? `${prefix}/${name}` : name);
        paxPath = undefined;
        longName = undefined;
        if (typeflag !== "0" && typeflag !== "7") continue;
        const path = normalizePath(full);
        if (!path || path.endsWith("/")) continue;
        files.push({ path, data: body });
    }
    return files;
}

const CONTENT_TYPES: Record<string, string> = {
    html: "text/html",
    htm: "text/html",
    css: "text/css",
    js: "text/javascript",
    mjs: "text/javascript",
    cjs: "text/javascript",
    json: "application/json",
    map: "application/json",
    webmanifest: "application/manifest+json",
    txt: "text/plain",
    md: "text/markdown",
    csv: "text/csv",
    xml: "application/xml",
    rss: "application/rss+xml",
    atom: "application/atom+xml",
    yaml: "application/yaml",
    yml: "application/yaml",
    svg: "image/svg+xml",
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    gif: "image/gif",
    webp: "image/webp",
    avif: "image/avif",
    ico: "image/x-icon",
    bmp: "image/bmp",
    woff: "font/woff",
    woff2: "font/woff2",
    ttf: "font/ttf",
    otf: "font/otf",
    eot: "application/vnd.ms-fontobject",
    wasm: "application/wasm",
    pdf: "application/pdf",
    zip: "application/zip",
    gz: "application/gzip",
    mp4: "video/mp4",
    webm: "video/webm",
    mp3: "audio/mpeg",
    wav: "audio/wav",
    ogg: "audio/ogg",
};

/** Types whose files are text, uploaded with a UTF-8 charset. */
function isTextType(contentType: string): boolean {
    const t = contentType.split(";")[0].trim().toLowerCase();
    return t.startsWith("text/") || t.endsWith("+json") || t.endsWith("+xml") ||
        t === "application/json" || t === "application/xml" || t === "application/yaml" || t === "application/javascript";
}

/** The Content-Type of a file by its extension; application/octet-stream when unknown. */
export function contentTypeFor(path: string): string {
    const base = path.split("/").pop() ?? "";
    const dot = base.lastIndexOf(".");
    const ext = dot >= 0 ? base.slice(dot + 1).toLowerCase() : "";
    const t = CONTENT_TYPES[ext] ?? "application/octet-stream";
    return isTextType(t) ? `${t}; charset=utf-8` : t;
}

/** The files of a blob made by `monk blobs store <dir>`, and the blob's hash. */
export function readBlobFiles(name: string): { hash: string; files: SiteFile[] } {
    const hint = `store the built site with: monk blobs store <dir> --name ${name}`;
    let meta: { hash: string } | null = null;
    try {
        meta = blobs.get(name);
    } catch (err) {
        // The runtime throws for a blob that doesn't exist.
        throw new Error(`blob ${name} not found (${(err as Error)?.message ?? err}); ${hint}`);
    }
    if (!meta) throw new Error(`blob ${name} not found; ${hint}`);
    // blobs.tar is in the runtime (goja and Paserati), but missing from older monkec typings.
    const tar: string = (blobs as any).tar(name);
    if (!tar) throw new Error(`blob ${name} is empty`);
    return { hash: meta.hash, files: parseTar(base64ToBytes(tar)) };
}

/** How files are uploaded. */
export interface UploadOptions {
    /** Key prefix in the bucket, e.g. "site/"; empty for the bucket root. */
    prefix: string;
    /** Cache-Control for HTML files; empty for none. */
    html_cache_control?: string;
    /** Cache-Control for other files; empty for none. */
    cache_control?: string;
}

/** The key of a site file under prefix. */
export function keyFor(prefix: string, path: string): string {
    const p = normalizePath(prefix);
    return p ? `${p.replace(/\/+$/, "")}/${path}` : path;
}

/**
 * Uploads files to the bucket, each with the Content-Type of its extension.
 * Text is sent as is; other files are sent as binary and then given their
 * Content-Type with a copy onto themselves, as the runtime only sends
 * binary bodies with a binary Content-Type.
 */
export function uploadFiles(bucket: BucketClient, files: SiteFile[], opts: UploadOptions): { keys: string[]; bytes: number } {
    const keys: string[] = [];
    let bytes = 0;
    for (const f of files) {
        const key = keyFor(opts.prefix, f.path);
        const contentType = f.content_type || contentTypeFor(f.path);
        const html = /^text\/html/i.test(contentType);
        const cacheControl = html ? opts.html_cache_control : opts.cache_control;
        const meta: Record<string, string> = { "Content-Type": contentType };
        if (cacheControl) meta["Cache-Control"] = cacheControl;
        const text = isTextType(contentType) ? decodeUtf8(f.data) : null;
        if (text !== null) {
            bucket.putObject(key, text, meta);
        } else {
            const binary: Record<string, string> = { ...meta, "Content-Type": "application/octet-stream" };
            bucket.putObject(key, bytesToBase64(f.data), binary);
            if (!/^application\/octet-stream/i.test(contentType)) bucket.setObjectMetadata(key, meta);
        }
        keys.push(key);
        bytes += f.data.length;
    }
    return { keys, bytes };
}

/** Deletes the keys of old that are not in keep; returns how many it deleted. */
export function deleteStale(bucket: BucketClient, old: string[], keep: string[]): number {
    const wanted: Record<string, boolean> = {};
    for (const k of keep) wanted[k] = true;
    let deleted = 0;
    for (const k of old) {
        if (wanted[k]) continue;
        bucket.deleteObject(k);
        deleted++;
    }
    return deleted;
}

/**
 * Invalidates paths on a CloudFront distribution and returns the
 * invalidation's ID. CloudFront answers a repeated CallerReference with the
 * invalidation it already made, so the request is safe to send again.
 */
export function invalidateDistribution(distributionId: string, paths: string[], callerReference: string): string {
    const path = `/distribution/${encodeURIComponent(distributionId)}/invalidation`;
    const url = `https://cloudfront.amazonaws.com/2020-05-31${path}`;
    const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    const body = [
        `<?xml version="1.0" encoding="UTF-8"?>`,
        `<InvalidationBatch xmlns="http://cloudfront.amazonaws.com/doc/2020-05-31/">`,
        `<Paths><Quantity>${paths.length}</Quantity><Items>${paths.map((p) => `<Path>${esc(p)}</Path>`).join("")}</Items></Paths>`,
        `<CallerReference>${esc(callerReference)}</CallerReference>`,
        `</InvalidationBatch>`,
    ].join("\n");
    const answer = retry(() => {
        const resp = aws.post(url, { service: "cloudfront", region: "us-east-1", headers: { "Content-Type": "application/xml" }, body });
        if (!resp || !resp.statusCode) throw requestFailure(`CloudFront invalidation failed: ${resp?.error ?? "no response"}`, "transport", 0, "POST", url, "", {});
        if (resp.statusCode >= 300) {
            const code = /<Code>([^<]*)<\/Code>/.exec(resp.body ?? "")?.[1];
            const message = /<Message>([^<]*)<\/Message>/.exec(resp.body ?? "")?.[1];
            const err = requestFailure(`CloudFront invalidation on ${distributionId} failed: ${resp.statusCode}${code ? ` ${code}` : ""}${message ? `: ${message}` : ""}`, "status", resp.statusCode, "POST", url, resp.body ?? "", resp.headers ?? {});
            if (code) err.code = code;
            throw err;
        }
        const id = /<Invalidation[^>]*>[\s\S]*?<Id>([^<]*)<\/Id>/.exec(resp.body ?? "")?.[1];
        if (!id) throw requestFailure(`CloudFront invalidation on ${distributionId}: no Id in the answer`, "malformed", resp.statusCode, "POST", url, resp.body ?? "", resp.headers ?? {});
        return id;
    }, { when: (e) => isRetryable(e, "PUT"), what: `invalidating ${paths.join(", ")} on ${distributionId}`, budgetMs: 30000 });
    cli.output(`Invalidation ${answer} started on distribution ${distributionId} for ${paths.join(", ")}`);
    return answer;
}

/** A bucket policy statement that lets one CloudFront distribution read objects (OAC). */
export function cloudFrontReadStatement(bucket: string, distributionArn: string, keyPattern = "*"): any {
    return {
        Sid: "AllowCloudFrontServicePrincipalReadOnly",
        Effect: "Allow",
        Principal: { Service: "cloudfront.amazonaws.com" },
        Action: "s3:GetObject",
        Resource: `arn:aws:s3:::${bucket}/${keyPattern}`,
        Condition: { StringEquals: { "AWS:SourceArn": distributionArn } },
    };
}
