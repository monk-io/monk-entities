// Tests for aws-s3/site-deployment, aws-s3/bucket-policy and the s3-bucket
// policy field, run by `monk entity test src/aws-s3`, against the fake S3
// bucket and CloudFront endpoint in fake-s3.ts; and for the tar, base64 and
// Content-Type helpers that read a site from a blob.
import { test, expect, Test } from "monk/test";
import { SiteDeployment, SiteDeploymentDefinition } from "../site-deployment.ts";
import { BucketPolicy } from "../bucket-policy.ts";
import { S3Bucket } from "../bucket.ts";
import { base64ToBytes, bytesToBase64, contentTypeFor, decodeUtf8, parseTar, utf8Bytes } from "../site.ts";
import { checksumHeader } from "../s3-objects.ts";
import { buildLifecycleConfigXml } from "../common.ts";
import { s3, cloudfront, BUCKET } from "./fake-s3.ts";

const DIST_ARN = "arn:aws:cloudfront::123456789012:distribution/E2QWRUHEXAMPLE";

function aws(t: Test) {
    t.provider("aws", { Access: "AKIAEXAMPLE", Secret: "secret" });
    // The runtime asks STS for the account, to send S3 requests only to the account's own buckets.
    t.http.handle("POST https://sts.us-east-1.amazonaws.com/", () => ({
        status: 200,
        headers: { "Content-Type": "text/xml" },
        body: "<GetCallerIdentityResponse><GetCallerIdentityResult><Account>123456789012</Account><Arn>arn:aws:iam::123456789012:user/test</Arn><UserId>AIDAEXAMPLE</UserId></GetCallerIdentityResult></GetCallerIdentityResponse>",
    }));
}

function site(files: { path: string; content: string; content_type?: string }[], extra?: Partial<SiteDeploymentDefinition>): SiteDeploymentDefinition {
    return {
        region: "us-east-1",
        bucket_name: BUCKET,
        files,
        cloudfront_distribution_id: "E2QWRUHEXAMPLE",
        cache_control: "public, max-age=31536000, immutable",
        ...(extra ?? {}),
    };
}

const V1 = [
    { path: "index.html", content: "<!doctype html><title>Shop</title><script src=\"/assets/app-1.js\"></script>" },
    { path: "assets/app-1.js", content: "console.log('v1 – ünïcödé');" },
    { path: "assets/style.css", content: "body{margin:0}" },
    { path: "favicon.png", content: "PNGDATA", content_type: "image/png" },
];

test("a site is uploaded with a Content-Type per file and the distribution invalidated", (t) => {
    aws(t);
    const bucket = t.use(s3);
    const cdn = t.use(cloudfront);
    const d = t.entity(SiteDeployment, site(V1));
    d.create();

    const index = bucket.state.objects.get("index.html")!;
    expect(index.contentType).toBe("text/html; charset=utf-8");
    expect(index.cacheControl).toBe("no-cache");
    expect(index.body).toBe(V1[0].content);
    const js = bucket.state.objects.get("assets/app-1.js")!;
    expect(js.contentType).toBe("text/javascript; charset=utf-8");
    expect(js.cacheControl).toBe("public, max-age=31536000, immutable");
    expect(js.body).toBe(V1[1].content);
    expect(bucket.state.objects.get("assets/style.css")!.contentType).toBe("text/css; charset=utf-8");
    // Binary files are sent as octet-stream, then given their type in place.
    expect(bucket.state.objects.get("favicon.png")!.contentType).toBe("image/png");
    expect(bucket.state.writes.includes("COPY favicon.png")).toBe(true);

    expect(cdn.state.invalidations.length).toBe(1);
    expect(cdn.state.invalidations[0].paths).toEqual(["/*"]);
    expect(cdn.state.invalidations[0].distributionId).toBe("E2QWRUHEXAMPLE");
    expect(d.state.file_count).toBe(4);
    expect(d.state.deployments).toBe(1);
    expect(d.state.invalidation_id).toBe("I1");
    d.waitReady();
});

test("an unchanged site is not uploaded again, a changed one replaces the old files", (t) => {
    aws(t);
    const bucket = t.use(s3);
    const cdn = t.use(cloudfront);
    const d = t.entity(SiteDeployment, site(V1));
    d.create();
    const writes = bucket.state.writes.length;

    d.update();
    expect(bucket.state.writes.length).toBe(writes);
    expect(cdn.state.invalidations.length).toBe(1);

    const v2 = [
        { path: "index.html", content: "<!doctype html><title>Shop</title><script src=\"/assets/app-2.js\"></script>" },
        { path: "assets/app-2.js", content: "console.log('v2');" },
        { path: "assets/style.css", content: "body{margin:0}" },
    ];
    d.redefine(site(v2, { invalidation_paths: ["/index.html"] }));
    d.update();
    expect(bucket.state.objects.has("assets/app-1.js")).toBe(false);
    expect(bucket.state.objects.has("favicon.png")).toBe(false);
    expect(bucket.state.objects.get("assets/app-2.js")!.body).toBe("console.log('v2');");
    expect(cdn.state.invalidations.length).toBe(2);
    expect(cdn.state.invalidations[1].paths).toEqual(["/index.html"]);
    expect(d.state.deployments).toBe(2);

    d.waitDeleted();
    expect(bucket.state.objects.size).toBe(0);
});

test("a site under a prefix keeps its files when pruning and deleting are off", (t) => {
    aws(t);
    const bucket = t.use(s3);
    t.use(cloudfront);
    bucket.state.objects.set("other/keep.txt", { body: "x", contentType: "text/plain" });
    const def = site(V1, { prefix: "app/", prune: false, delete_files_on_delete: false, cloudfront_distribution_id: undefined });
    const d = t.entity(SiteDeployment, def);
    d.create();
    expect(bucket.state.objects.has("app/index.html")).toBe(true);
    expect(bucket.state.objects.has("app/assets/app-1.js")).toBe(true);

    d.redefine({ ...def, files: [V1[0]] });
    d.update();
    expect(bucket.state.objects.has("app/assets/app-1.js")).toBe(true);
    d.waitDeleted();
    expect(bucket.state.objects.has("app/index.html")).toBe(true);
    expect(bucket.state.objects.has("other/keep.txt")).toBe(true);
}, { explore: false });

test("a deployment with nothing to upload is refused", (t) => {
    aws(t);
    t.use(s3);
    const d = t.entity(SiteDeployment, { region: "us-east-1", bucket_name: BUCKET });
    expect(() => d.create()).toThrow(/nothing to deploy/);
}, { explore: false });

test("a bucket policy lets one CloudFront distribution read the bucket", (t) => {
    aws(t);
    const bucket = t.use(s3);
    const p = t.entity(BucketPolicy, { region: "us-east-1", bucket_name: BUCKET, cloudfront_distribution_arn: DIST_ARN });
    p.create();
    const doc = JSON.parse(bucket.state.policy!);
    expect(doc.Version).toBe("2012-10-17");
    expect(doc.Statement.length).toBe(1);
    const st = doc.Statement[0];
    expect(st.Effect).toBe("Allow");
    expect(st.Principal).toEqual({ Service: "cloudfront.amazonaws.com" });
    expect(st.Action).toBe("s3:GetObject");
    expect(st.Resource).toBe(`arn:aws:s3:::${BUCKET}/*`);
    expect(st.Condition).toEqual({ StringEquals: { "AWS:SourceArn": DIST_ARN } });
    p.waitReady();

    p.waitDeleted();
    expect(bucket.state.policy).toBe(undefined);
});

test("a bucket policy adds the CloudFront statement to the given policy", (t) => {
    aws(t);
    const bucket = t.use(s3);
    const own = JSON.stringify({
        Version: "2012-10-17",
        Statement: { Sid: "DenyInsecure", Effect: "Deny", Principal: "*", Action: "s3:*", Resource: [`arn:aws:s3:::${BUCKET}`, `arn:aws:s3:::${BUCKET}/*`], Condition: { Bool: { "aws:SecureTransport": "false" } } },
    });
    const p = t.entity(BucketPolicy, { region: "us-east-1", bucket_name: BUCKET, policy: own, cloudfront_distribution_arn: DIST_ARN, cloudfront_key_pattern: "site/*" });
    p.create();
    const doc = JSON.parse(bucket.state.policy!);
    expect(doc.Statement.map((s: any) => s.Sid)).toEqual(["DenyInsecure", "AllowCloudFrontServicePrincipalReadOnly"]);
    expect(doc.Statement[1].Resource).toBe(`arn:aws:s3:::${BUCKET}/site/*`);
});

test("a bad bucket policy is refused before anything is sent", (t) => {
    aws(t);
    const bucket = t.use(s3);
    expect(() => t.entity(BucketPolicy, { region: "us-east-1", bucket_name: BUCKET, policy: "{not json" }).create()).toThrow(/not valid JSON/);
    expect(() => t.entity(BucketPolicy, { region: "us-east-1", bucket_name: BUCKET, cloudfront_distribution_arn: "E2QWRUHEXAMPLE" }).create()).toThrow(/distribution ARN/);
    expect(() => t.entity(BucketPolicy, { region: "us-east-1", bucket_name: BUCKET }).create()).toThrow(/no statements/);
    expect(bucket.state.policy).toBe(undefined);
}, { explore: false });

test("removing bucket_policy from a bucket removes the policy it set", (t) => {
    aws(t);
    const bucket = t.use(s3);
    bucket.state.exists = false;
    const policy = JSON.stringify({ Version: "2012-10-17", Statement: [{ Effect: "Allow", Principal: { Service: "cloudfront.amazonaws.com" }, Action: "s3:GetObject", Resource: `arn:aws:s3:::${BUCKET}/*`, Condition: { StringEquals: { "AWS:SourceArn": DIST_ARN } } }] });
    const b = t.entity(S3Bucket, { region: "us-east-1", bucket_name: BUCKET, bucket_policy: { policy } });
    b.create();
    expect(bucket.state.policy).toBe(policy);
    expect(b.state.bucket_policy_applied).toBe(true);

    b.redefine({ region: "us-east-1", bucket_name: BUCKET });
    b.update();
    expect(bucket.state.policy).toBe(undefined);
    expect(b.state.bucket_policy_applied).toBe(false);
}, { explore: false });

// ---- sites from blobs ----

/** A 1x1 PNG: binary, not valid UTF-8. */
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

/** Stores a build as the blob name: text files, and binary files as base64. */
function build(t: Test, name: string, text: Record<string, string>, binary: Record<string, string> = {}) {
    const files: Record<string, string> = {};
    for (const [path, content] of Object.entries(text)) files[path] = bytesToBase64(utf8Bytes(content));
    for (const [path, b64] of Object.entries(binary)) files[path] = b64;
    t.blob(name, files, { base64: true });
}

test("a site from a blob is uploaded, and a new build replaces it", (t) => {
    aws(t);
    const bucket = t.use(s3);
    const cdn = t.use(cloudfront);
    build(t, "shop-build",
        { "index.html": "<!doctype html><script src=\"/assets/app-1.js\"></script>", "assets/app-1.js": "console.log('v1 – ünïcödé');" },
        { "img/logo.png": PNG });
    const def: SiteDeploymentDefinition = {
        region: "us-east-1",
        bucket_name: BUCKET,
        blob_name: "shop-build",
        files: [{ path: "config.json", content: "{\"api\":\"https://api.example.com\"}" }],
        cloudfront_distribution_id: "E2QWRUHEXAMPLE",
    };
    const d = t.entity(SiteDeployment, def);
    d.create();
    expect(d.state.file_count).toBe(4);
    expect(d.state.blob_hash?.length).toBe(64);
    const firstHash = d.state.blob_hash;
    expect(bucket.state.objects.get("index.html")!.contentType).toBe("text/html; charset=utf-8");
    expect(bucket.state.objects.get("assets/app-1.js")!.body).toBe("console.log('v1 – ünïcödé');");
    expect(bucket.state.objects.get("config.json")!.contentType).toBe("application/json; charset=utf-8");
    const logo = bucket.state.objects.get("img/logo.png")!;
    expect(logo.contentType).toBe("image/png");
    expect(bucket.state.writes.includes("COPY img/logo.png")).toBe(true);
    expect(cdn.state.invalidations.length).toBe(1);

    // The same blob deploys nothing.
    const writes = bucket.state.writes.length;
    d.update();
    expect(bucket.state.writes.length).toBe(writes);
    expect(cdn.state.invalidations.length).toBe(1);

    // A new build under the same name: the definition is unchanged, the blob is not.
    build(t, "shop-build",
        { "index.html": "<!doctype html><script src=\"/assets/app-2.js\"></script>", "assets/app-2.js": "console.log('v2');" });
    d.update();
    expect(d.state.blob_hash === firstHash).toBe(false);
    expect(bucket.state.objects.get("index.html")!.body).toContain("app-2.js");
    expect(bucket.state.objects.get("assets/app-2.js")!.body).toBe("console.log('v2');");
    expect(bucket.state.objects.has("config.json")).toBe(true);
    if (!t.exploring) {
        expect(bucket.state.objects.has("assets/app-1.js")).toBe(false);
        expect(bucket.state.objects.has("img/logo.png")).toBe(false);
        expect(cdn.state.invalidations.length).toBe(2);
    }
    expect(d.state.file_count).toBe(3);
    expect(d.state.deployments).toBe(2);

    d.waitDeleted();
    expect(bucket.state.objects.size).toBe(0);
});

test("a deployment from a missing blob says how to store it", (t) => {
    aws(t);
    t.use(s3);
    const d = t.entity(SiteDeployment, { region: "us-east-1", bucket_name: BUCKET, blob_name: "no-such-build" });
    expect(() => d.create()).toThrow(/blob no-such-build not found.*monk blobs store <dir> --name no-such-build/);
}, { explore: false });

test("sync-site uploads a blob to the bucket, removes other objects and invalidates", (t) => {
    aws(t);
    const bucket = t.use(s3);
    const cdn = t.use(cloudfront);
    bucket.state.exists = false;
    const b = t.entity(S3Bucket, { region: "us-east-1", bucket_name: BUCKET });
    b.create();
    bucket.state.objects.set("site/old.js", { body: "old", contentType: "text/javascript" });
    bucket.state.objects.set("other/keep.txt", { body: "keep", contentType: "text/plain" });
    build(t, "shop-build", { "index.html": "<p>synced</p>", "app.js": "console.log(1)" }, { "logo.png": PNG });

    b.do("sync-site", { blob: "shop-build", prefix: "site/", delete: "true", cache_control: "public, max-age=60", distribution_id: "E2QWRUHEXAMPLE", paths: "/site/*" });
    const index = bucket.state.objects.get("site/index.html")!;
    expect(index.body).toBe("<p>synced</p>");
    expect(index.contentType).toBe("text/html; charset=utf-8");
    expect(index.cacheControl).toBe("no-cache");
    expect(bucket.state.objects.get("site/app.js")!.cacheControl).toBe("public, max-age=60");
    expect(bucket.state.objects.get("site/logo.png")!.contentType).toBe("image/png");
    expect(bucket.state.objects.has("other/keep.txt")).toBe(true);
    if (!t.exploring) {
        expect(bucket.state.objects.has("site/old.js")).toBe(false);
        expect(cdn.state.invalidations.length).toBe(1);
        expect(cdn.state.invalidations[0].paths).toEqual(["/site/*"]);
    }

    expect(() => b.do("sync-site", {})).toThrow(/blob parameter is required/);
});

// ---- reading a site from a blob's tar archive ----

function octalField(n: number, width: number): string {
    return n.toString(8).padStart(width - 1, "0") + "\0";
}

function tarHeader(name: string, size: number, typeflag: string, prefix = ""): number[] {
    const h = new Array(512).fill(0);
    const put = (s: string, at: number) => {
        const b = utf8Bytes(s);
        for (let i = 0; i < b.length; i++) h[at + i] = b[i];
    };
    put(name, 0);
    put(octalField(0o644, 8), 100);
    put(octalField(0, 8), 108);
    put(octalField(0, 8), 116);
    put(octalField(size, 12), 124);
    put(octalField(0, 12), 136);
    put("        ", 148);
    put(typeflag, 156);
    put("ustar\0", 257);
    put("00", 263);
    put(prefix, 345);
    let sum = 0;
    for (const b of h) sum += b;
    put(octalField(sum, 7) + " ", 148);
    return h;
}

function tarEntry(name: string, data: number[], typeflag = "0", prefix = ""): number[] {
    const out = tarHeader(name, data.length, typeflag, prefix).concat(data);
    while (out.length % 512 !== 0) out.push(0);
    return out;
}

test("a blob's tar archive is read into files, long names included", () => {
    const longDir = "assets/" + "d".repeat(120);
    // A PAX record is "<length> path=<path>\n", the length counting itself.
    const record = `path=${longDir}/x.js\n`;
    let len = record.length + 2;
    while (String(len).length + 1 + record.length !== len) len = String(len).length + 1 + record.length;
    const paxBytes = Array.from(utf8Bytes(`${len} ${record}`));
    const png = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff];
    const archive = new Uint8Array(
        tarEntry("assets", [], "5")
            .concat(tarEntry("index.html", Array.from(utf8Bytes("<h1>hi</h1>"))))
            .concat(tarEntry("logo.png", png, "0", "img"))
            .concat(tarEntry("PaxHeader", paxBytes, "x"))
            .concat(tarEntry("x.js", Array.from(utf8Bytes("1;"))))
            .concat(tarEntry("./robots.txt", Array.from(utf8Bytes("User-agent: *"))))
            .concat(new Array(1024).fill(0)),
    );
    const files = parseTar(base64ToBytes(bytesToBase64(archive)));
    expect(files.map((f) => f.path)).toEqual(["index.html", "img/logo.png", `${longDir}/x.js`, "robots.txt"]);
    expect(decodeUtf8(files[0].data)).toBe("<h1>hi</h1>");
    expect(Array.from(files[1].data)).toEqual(png);
    expect(decodeUtf8(files[1].data)).toBe(null);
    expect(decodeUtf8(files[2].data)).toBe("1;");
});

test("base64, UTF-8 and Content-Types round-trip as browsers expect", () => {
    for (const s of ["", "a", "ab", "abc", "abcd", "ünïcödé ✓ 😀"]) {
        const b = utf8Bytes(s);
        expect(decodeUtf8(base64ToBytes(bytesToBase64(b)))).toBe(s);
    }
    expect(bytesToBase64(utf8Bytes("hello"))).toBe("aGVsbG8=");
    expect(decodeUtf8(new Uint8Array([0xc3, 0x28]))).toBe(null);
    expect(contentTypeFor("index.html")).toBe("text/html; charset=utf-8");
    expect(contentTypeFor("assets/app.3f9a.js")).toBe("text/javascript; charset=utf-8");
    expect(contentTypeFor("app.js.map")).toBe("application/json; charset=utf-8");
    expect(contentTypeFor("site.webmanifest")).toBe("application/manifest+json; charset=utf-8");
    expect(contentTypeFor("icon.svg")).toBe("image/svg+xml; charset=utf-8");
    expect(contentTypeFor("fonts/inter.woff2")).toBe("font/woff2");
    expect(contentTypeFor("img/photo.JPG")).toBe("image/jpeg");
    expect(contentTypeFor("module.wasm")).toBe("application/wasm");
    expect(contentTypeFor("LICENSE")).toBe("application/octet-stream");
});

test("bucket configuration requests carry the checksum S3 requires, and lifecycle rules a filter", () => {
    // sha256("hello") is 2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824
    expect(checksumHeader("hello")).toEqual({ "x-amz-checksum-sha256": "LPJNul+wow4m6DsqxbninhsWHlwfp0JecwQzYpOLmCQ=" });
    const xml = buildLifecycleConfigXml([
        { id: "all", status: "Enabled", expiration: { days: 365 } },
        { id: "uploads", status: "Enabled", filter: { prefix: "uploads/" }, noncurrent_version_expiration: { noncurrent_days: 30 } },
    ]);
    expect(xml).toMatch(/<ID>all<\/ID>\s*<Status>Enabled<\/Status><Filter><\/Filter>/);
    expect(xml).toContain("<Filter><Prefix>uploads/</Prefix></Filter>");
});
