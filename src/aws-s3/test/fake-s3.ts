// A fake S3 bucket (site-bucket in us-east-1) for the aws-s3 package's
// tests: objects with their metadata, the bucket policy, and the bucket
// configuration calls the s3-bucket entity makes. Also a fake CloudFront
// invalidation endpoint, deduplicated by CallerReference as CloudFront does.
import { fakeApi, Request, Response } from "monk/test";

export const BUCKET = "site-bucket";
export const S3 = `https://${BUCKET}.s3.us-east-1.amazonaws.com`;
export const CF = "https://cloudfront.amazonaws.com/2020-05-31";

export interface S3Object {
    body: string;
    contentType: string;
    cacheControl?: string;
}

export interface S3State {
    exists: boolean;
    objects: Map<string, S3Object>;
    policy?: string;
    /** Bucket configuration calls by subresource: versioning, publicAccessBlock, ... */
    config: string[];
    /** Object writes in order: "PUT key", "COPY key", "DELETE key". */
    writes: string[];
    /** The bucket's tags, as PutBucketTagging set them; undefined when it has none. */
    tags?: Record<string, string>;
    /** Every call that changed the bucket itself, in order: "CreateBucket", "PutBucketPolicy", "PutBucketTagging", ... */
    changes: string[];
}

function header(req: Request, name: string): string | undefined {
    const want = name.toLowerCase();
    for (const k of Object.keys(req.headers)) if (k.toLowerCase() === want) return req.headers[k];
    return undefined;
}

function xml(status: number, body: string): Response {
    return { status, headers: { "Content-Type": "application/xml" }, body };
}

function error(status: number, code: string, message: string): Response {
    return xml(status, `<?xml version="1.0" encoding="UTF-8"?><Error><Code>${code}</Code><Message>${message}</Message><RequestId>r-1</RequestId></Error>`);
}

function esc(s: string): string {
    return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function bucketRoute(s: S3State, req: Request): Response {
    const q: Record<string, string> = { ...(req.query ?? {}) };
    const has = (k: string) => Object.keys(q).indexOf(k) >= 0;
    if (has("policy")) {
        if (!s.exists) return error(404, "NoSuchBucket", "The specified bucket does not exist");
        if (req.method === "PUT") {
            try {
                JSON.parse(req.body);
            } catch (_e) {
                return error(400, "MalformedPolicy", "Policies must be valid JSON");
            }
            s.policy = req.body;
            s.changes.push("PutBucketPolicy");
            return { status: 204, headers: {}, body: "" };
        }
        if (req.method === "GET") {
            if (s.policy === undefined) return error(404, "NoSuchBucketPolicy", "The bucket policy does not exist");
            return { status: 200, headers: { "Content-Type": "application/json" }, body: s.policy };
        }
        if (req.method === "DELETE") {
            s.policy = undefined;
            s.changes.push("DeleteBucketPolicy");
            return { status: 204, headers: {}, body: "" };
        }
    }
    if (has("tagging")) {
        if (!s.exists) return error(404, "NoSuchBucket", "The specified bucket does not exist");
        if (req.method === "GET") {
            if (s.tags === undefined) return error(404, "NoSuchTagSet", "The TagSet does not exist");
            return xml(200, `<?xml version="1.0" encoding="UTF-8"?><Tagging xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><TagSet>${Object.entries(s.tags).map(([k, v]) => `<Tag><Key>${esc(k)}</Key><Value>${esc(v)}</Value></Tag>`).join("")}</TagSet></Tagging>`);
        }
        if (req.method === "PUT") {
            const tags: Record<string, string> = {};
            const re = /<Tag>\s*<Key>([^<]*)<\/Key>\s*<Value>([^<]*)<\/Value>\s*<\/Tag>/g;
            let m: RegExpExecArray | null;
            while ((m = re.exec(req.body)) !== null) tags[m[1]] = m[2];
            s.tags = tags;
            s.config.push("tagging");
            s.changes.push("PutBucketTagging");
            return { status: 200, headers: {}, body: "" };
        }
    }
    if (has("list-type") && req.method === "GET") {
        const prefix = q.prefix ?? "";
        const keys = [...s.objects.keys()].filter((k) => k.startsWith(prefix)).sort();
        return xml(200, `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><Name>${BUCKET}</Name><Prefix>${esc(prefix)}</Prefix><KeyCount>${keys.length}</KeyCount><IsTruncated>false</IsTruncated>${keys.map((k) => `<Contents><Key>${esc(k)}</Key><Size>${s.objects.get(k)!.body.length}</Size></Contents>`).join("")}</ListBucketResult>`);
    }
    const sub = Object.keys(q)[0];
    if (sub === "versioning" && req.method === "GET") {
        if (!s.exists) return error(404, "NoSuchBucket", "The specified bucket does not exist");
        const on = s.config.lastIndexOf("versioning") >= 0;
        return xml(200, `<?xml version="1.0" encoding="UTF-8"?><VersioningConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/">${on ? "<Status>Enabled</Status>" : ""}</VersioningConfiguration>`);
    }
    if (sub && req.method === "PUT") {
        if (!s.exists) return error(404, "NoSuchBucket", "The specified bucket does not exist");
        s.config.push(sub);
        s.changes.push(`PutBucket ${sub}`);
        return { status: 200, headers: {}, body: "" };
    }
    if (req.method === "HEAD") return s.exists ? { status: 200, headers: {}, body: "" } : { status: 404, headers: {}, body: "" };
    if (req.method === "PUT") {
        s.exists = true;
        s.tags = undefined;
        s.changes.push("CreateBucket");
        return { status: 200, headers: { Location: `/${BUCKET}` }, body: "" };
    }
    if (req.method === "DELETE") {
        if (s.objects.size > 0) return error(409, "BucketNotEmpty", "The bucket you tried to delete is not empty");
        s.exists = false;
        s.tags = undefined;
        s.policy = undefined;
        s.changes.push("DeleteBucket");
        return { status: 204, headers: {}, body: "" };
    }
    return error(405, "MethodNotAllowed", req.method);
}

function objectRoute(s: S3State, req: Request): Response {
    if (!s.exists) return error(404, "NoSuchBucket", "The specified bucket does not exist");
    const key = req.path.replace(/^\//, "").split("/").map((seg) => decodeURIComponent(seg)).join("/");
    if (req.method === "PUT") {
        const source = header(req, "x-amz-copy-source");
        if (source !== undefined) {
            const from = decodeURIComponent(source).replace(/^\//, "").slice(BUCKET.length + 1);
            const obj = s.objects.get(from);
            if (!obj) return error(404, "NoSuchKey", "The specified key does not exist.");
            if (from === key && header(req, "x-amz-metadata-directive") !== "REPLACE") {
                return error(400, "InvalidRequest", "This copy request is illegal because it is trying to copy an object to itself without changing the object's metadata.");
            }
            s.objects.set(key, { body: obj.body, contentType: header(req, "Content-Type") ?? obj.contentType, cacheControl: header(req, "Cache-Control") });
            s.writes.push(`COPY ${key}`);
            return xml(200, `<?xml version="1.0" encoding="UTF-8"?><CopyObjectResult><ETag>"e"</ETag></CopyObjectResult>`);
        }
        s.objects.set(key, { body: req.body ?? "", contentType: header(req, "Content-Type") ?? "binary/octet-stream", cacheControl: header(req, "Cache-Control") });
        s.writes.push(`PUT ${key}`);
        return { status: 200, headers: { ETag: '"e"' }, body: "" };
    }
    if (req.method === "GET") {
        const obj = s.objects.get(key);
        if (!obj) return error(404, "NoSuchKey", "The specified key does not exist.");
        return { status: 200, headers: { "Content-Type": obj.contentType }, body: obj.body };
    }
    if (req.method === "DELETE") {
        s.objects.delete(key);
        s.writes.push(`DELETE ${key}`);
        return { status: 204, headers: {}, body: "" };
    }
    return error(405, "MethodNotAllowed", req.method);
}

export const s3 = fakeApi(S3, () => {
    const s: S3State = { exists: true, objects: new Map(), config: [], writes: [], changes: [] };
    const b = (req: Request) => bucketRoute(s, req);
    const o = (req: Request) => (req.path === "" || req.path === "/" ? bucketRoute(s, req) : objectRoute(s, req));
    return {
        state: s,
        routes: {
            "GET /": b, "PUT /": b, "DELETE /": b, "HEAD /": b,
            "GET /*": o, "PUT /*": o, "DELETE /*": o,
        },
    };
});

export interface CloudFrontState {
    invalidations: { distributionId: string; callerReference: string; paths: string[] }[];
}

export const cloudfront = fakeApi(CF, () => {
    const s: CloudFrontState = { invalidations: [] };
    return {
        state: s,
        routes: {
            "POST /distribution/:id/invalidation": (req) => {
                const ref = /<CallerReference>([^<]*)<\/CallerReference>/.exec(req.body)?.[1] ?? "";
                const paths: string[] = [];
                const re = /<Path>([^<]*)<\/Path>/g;
                let m: RegExpExecArray | null;
                while ((m = re.exec(req.body)) !== null) paths.push(m[1]);
                let i = s.invalidations.findIndex((x) => x.distributionId === req.params.id && x.callerReference === ref);
                if (i < 0) {
                    s.invalidations.push({ distributionId: req.params.id, callerReference: ref, paths });
                    i = s.invalidations.length - 1;
                }
                return xml(201, `<?xml version="1.0"?><Invalidation xmlns="http://cloudfront.amazonaws.com/doc/2020-05-31/"><Id>I${i + 1}</Id><Status>InProgress</Status><CreateTime>2026-12-10T10:00:00Z</CreateTime></Invalidation>`);
            },
        },
    };
});
