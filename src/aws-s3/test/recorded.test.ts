// A bucket, its policy and a site deployment against the real S3, replayed
// from test/recordings/ on plain runs. Record it again with:
//   set -a; . <file with AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY>; set +a
//   monk entity test --record --run recorded src/aws-s3
// then replace the account ID in test/recordings/ with 123456789012.
//
// Make the bucket first (aws s3api create-bucket --bucket
// monk-entities-test-s3-recorded-a9a1 --region us-east-1): the Monk runtime
// sends every S3 request with x-amz-expected-bucket-owner, and S3 answers a
// CreateBucket that carries it with NoSuchBucket, so s3-bucket adopts the
// bucket here instead of creating it. The test deletes it.
import { test, expect, Test } from "monk/test";
import { S3Bucket } from "../bucket.ts";
import { BucketPolicy } from "../bucket-policy.ts";
import { SiteDeployment, SiteDeploymentDefinition } from "../site-deployment.ts";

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

test("recorded: a bucket gets a CloudFront read policy and a site, and is deleted", (t) => {
    live(t);
    const b = t.entity(S3Bucket, { region: "us-east-1", bucket_name: BUCKET });
    b.create();
    b.waitReady();
    expect(b.state.bucket_name).toBe(BUCKET);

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

    d.delete();
    p.delete();
    b.delete();
});
