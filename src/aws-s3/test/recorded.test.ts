// A bucket, its policy and site deployments (inline files, and a build in a
// blob, also synced with sync-site) against the real S3, replayed from
// test/recordings/ on plain runs. s3-bucket creates the bucket and the test
// deletes it. Record it again with:
//   set -a; . <file with AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY>; set +a
//   monk entity test --record --run recorded src/aws-s3
// then, in test/recordings/, replace the account ID with 123456789012 and
// the AIDA user ID with AIDAEXAMPLEUSERID.
//
// test/faults.snap accepts three STUCKs here, all from replays holding no
// state: a lost or malformed answer to the first HEAD of the bucket, or to
// the first read of its policy, is read again, and the replay answers with a
// later recording, showing the bucket (200) or the policy this run is about
// to set, where S3 would say 404. The bucket or policy then looks like
// someone else's and is refused, as it should be. The same faults recover
// against the fake S3 in bucket.test.ts.
import { test, expect, Test } from "monk/test";
import { S3Bucket } from "../bucket.ts";
import { BucketPolicy } from "../bucket-policy.ts";
import { SiteDeployment, SiteDeploymentDefinition } from "../site-deployment.ts";
import { bytesToBase64, utf8Bytes } from "../site.ts";

const BUCKET = "monk-entities-test-s3-recorded-a9a1";
const S3 = `https://${BUCKET}.s3.us-east-1.amazonaws.com`;
// The runtime asks STS for the account before S3 requests.
const STS = "https://sts.us-east-1.amazonaws.com";
const DIST_ARN = "arn:aws:cloudfront::123456789012:distribution/E2QWRUHEXAMPLE";

function live(t: Test) {
    t.recorded(S3);
    t.recorded(STS);
    t.provider("aws", {
        Access: t.env("AWS_ACCESS_KEY_ID", "AKIAEXAMPLE", { secret: true }),
        Secret: t.env("AWS_SECRET_ACCESS_KEY", "secret", { secret: true }),
    });
}

function site(files: { path: string; content: string; content_type?: string }[]): SiteDeploymentDefinition {
    return {
        region: "us-east-1",
        bucket_name: BUCKET,
        files,
        cache_control: "public, max-age=60",
    };
}

const BLOB = "monk-entities-test-site-build";
/** A 1x1 PNG: binary, not valid UTF-8 (70 bytes, MD5 b357a19c87624c7c4d131aeeb4ae677f). */
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

/** Stores a build as the blob: text files, and binary files given as base64. */
function build(t: Test, text: Record<string, string>, binary: Record<string, string> = {}) {
    const files: Record<string, string> = {};
    for (const [path, content] of Object.entries(text)) files[path] = bytesToBase64(utf8Bytes(content));
    for (const [path, b64] of Object.entries(binary)) files[path] = b64;
    t.blob(BLOB, files, { base64: true });
}

test("recorded: a bucket gets a CloudFront read policy and a site, and is deleted", (t) => {
    live(t);
    const b = t.entity(S3Bucket, { region: "us-east-1", bucket_name: BUCKET });
    b.create();
    b.waitReady();
    expect(b.state.bucket_name).toBe(BUCKET);
    expect(b.state.existing).toBe(false);

    const p = t.entity(BucketPolicy, { region: "us-east-1", bucket_name: BUCKET, cloudfront_distribution_arn: DIST_ARN });
    p.create();
    p.waitReady();
    p.do("get-policy");
    const policy = p.output.join("\n");
    expect(policy).toContain("cloudfront.amazonaws.com");
    expect(policy).toContain("AWS:SourceArn");
    expect(policy).toContain(DIST_ARN);

    const d = t.entity(SiteDeployment, site([
        { path: "index.html", content: "<!doctype html><title>monk</title><p>v1</p>" },
        { path: "assets/app-1.js", content: "console.log('v1 – ünïcödé');" },
        { path: "favicon.png", content: "PNGDATA", content_type: "image/png" },
    ]));
    d.create();
    expect(d.state.file_count).toBe(3);
    // A replay answers a step run again after a fault with the next recorded
    // listing, so what the listings show is checked on the normal run only.
    b.do("list-objects");
    let listing = b.output.join("\n");
    if (!t.exploring) {
        expect(listing).toContain("index.html");
        expect(listing).toContain("assets/app-1.js");
        expect(listing).toContain("favicon.png");
    }
    b.do("get-object-info", { object_key: "index.html" });
    expect(b.output.join("\n")).toContain("text/html; charset=utf-8");
    // Recordings keep only some response headers (Content-Type, ETag, ...):
    // Cache-Control and Content-Length are checked on live runs.
    if (t.live) expect(b.output.join("\n")).toContain("no-cache");
    b.do("get-object-info", { object_key: "assets/app-1.js" });
    expect(b.output.join("\n")).toContain("text/javascript; charset=utf-8");
    if (t.live) expect(b.output.join("\n")).toContain("public, max-age=60");
    // Uploaded as binary, then given its type by a copy onto itself.
    b.do("get-object-info", { object_key: "favicon.png" });
    expect(b.output.join("\n")).toContain("image/png");
    if (t.live) expect(b.output.join("\n")).toContain('"content_length": "7"');

    d.redefine(site([
        { path: "index.html", content: "<!doctype html><title>monk</title><p>v2</p>" },
        { path: "assets/app-2.js", content: "console.log('v2');" },
    ]));
    d.update();
    if (!t.exploring) {
        b.do("list-objects");
        listing = b.output.join("\n");
        expect(listing).toContain("assets/app-2.js");
        expect(listing).not.toContain("assets/app-1.js");
        expect(listing).not.toContain("favicon.png");
    }

    // A build in a blob, under a prefix: text, and a binary file (a real PNG,
    // not UTF-8) that is uploaded as binary and then typed by a copy onto itself.
    build(t, { "index.html": "<!doctype html><p>blob v1</p>", "app.js": "console.log('blob v1');" }, { "logo.png": PNG });
    const db = t.entity(SiteDeployment, { region: "us-east-1", bucket_name: BUCKET, blob_name: BLOB, prefix: "blob/" });
    db.create();
    expect(db.state.file_count).toBe(3);
    b.do("get-object-info", { object_key: "blob/logo.png" });
    expect(b.output.join("\n")).toContain("image/png");
    // The ETag is the MD5 of what arrived: the PNG byte for byte.
    expect(b.output.join("\n")).toContain("b357a19c87624c7c4d131aeeb4ae677f");
    if (t.live) expect(b.output.join("\n")).toContain('"content_length": "70"');
    b.do("get-object-info", { object_key: "blob/app.js" });
    expect(b.output.join("\n")).toContain("text/javascript; charset=utf-8");

    // A new build under the same blob name.
    build(t, { "index.html": "<!doctype html><p>blob v2</p>", "app-2.js": "console.log('blob v2');" });
    db.update();
    expect(db.state.file_count).toBe(2);
    if (!t.exploring) {
        b.do("list-objects", { prefix: "blob/" });
        listing = b.output.join("\n");
        expect(listing).toContain("blob/app-2.js");
        expect(listing).not.toContain("blob/app.js");
        expect(listing).not.toContain("blob/logo.png");
    }

    // sync-site uploads the next build over it and removes what the build lacks.
    build(t, { "index.html": "<!doctype html><p>blob v3</p>", "app-3.js": "console.log('blob v3');" });
    b.do("sync-site", { blob: BLOB, prefix: "blob/", delete: "true" });
    if (!t.exploring) {
        const out = b.output.join("\n");
        expect(out).toContain("Uploaded 2 files");
        expect(out).toContain("Deleted 1 objects");
    }
    b.do("get-object-info", { object_key: "blob/app-3.js" });
    expect(b.output.join("\n")).toContain("text/javascript; charset=utf-8");
    // The deployment takes the same build, so it knows the files to delete.
    db.update();

    db.delete();
    d.delete();
    p.delete();
    b.delete();
});
