// End-to-end: a bucket Monk creates, a CloudFront read policy on it, and a
// site deployed from a blob, run by Monk from e2e/site.yaml; then a new build
// is deployed by an update.
//
// The two builds are blobs the test can't store itself; store them first:
//
//   monk blobs store --name monk-entities-test-spa-v1 src/aws-s3/test/e2e/spa-v1
//   monk blobs store --name monk-entities-test-spa-v2 src/aws-s3/test/e2e/spa-v2
//   monk entity test --e2e src/aws-s3
import { e2e, expect } from "monk/e2e";
import { S3Bucket } from "../bucket.ts";
import { BucketPolicy } from "../bucket-policy.ts";
import { SiteDeployment } from "../site-deployment.ts";

e2e("a site is deployed from a blob to a bucket Monk creates, then updated", (c) => {
    const bucketName = `monk-entities-test-${c.id}`;
    // The build to deploy: the secret stands in for storing a new build
    // under the same blob name, which a test can't do.
    c.secret(`spa-build-${c.id}`, "monk-entities-test-spa-v1");
    c.load("e2e/site.yaml");
    c.run("aws-s3-e2e/stack");
    c.waitReady("aws-s3-e2e/stack", { timeout: 300 });

    const bucket = c.entity(S3Bucket, "aws-s3-e2e/bucket");
    expect(bucket.ready).toBe(true);
    expect(bucket.state.bucket_name).toBe(bucketName);
    expect(bucket.state.existing ?? false).toBe(false);

    const policy = c.entity(BucketPolicy, "aws-s3-e2e/policy");
    expect(policy.ready).toBe(true);
    expect(policy.state.bucket_name).toBe(bucketName);
    c.do("aws-s3-e2e/policy", "get-policy");

    let site = c.entity(SiteDeployment, "aws-s3-e2e/site");
    expect(site.ready).toBe(true);
    expect(site.state.bucket_name).toBe(bucketName);
    expect([...(site.state.keys ?? [])].sort()).toEqual(["assets/app-v1.js", "assets/style.css", "config.json", "index.html"]);
    expect(site.state.deployments).toBe(1);
    const firstBuild = site.state.blob_hash;
    expect(firstBuild).toBeTruthy();

    // A new build: the deployment uploads it and prunes what v1 had and v2 doesn't.
    // Set for the runnable, which takes precedence over the global value:
    // a test sets each secret once.
    c.secret(`spa-build-${c.id}`, "monk-entities-test-spa-v2", { runnable: "aws-s3-e2e/site" });
    c.update("aws-s3-e2e/stack");
    site = c.entity(SiteDeployment, "aws-s3-e2e/site");
    expect(site.ready).toBe(true);
    expect([...(site.state.keys ?? [])].sort()).toEqual(["assets/app-v2.js", "assets/style.css", "config.json", "index.html"]);
    expect(site.state.deployments).toBe(2);
    expect(site.state.blob_hash).not.toBe(firstBuild);

    // Nothing changed: an update deploys nothing. Compared with the count
    // just before, as the secret change can make Monk update the site once
    // more on its own after the update above.
    const settled = c.entity(SiteDeployment, "aws-s3-e2e/site").state;
    expect(settled.blob_hash).toBe(site.state.blob_hash);
    c.update("aws-s3-e2e/stack");
    const after = c.entity(SiteDeployment, "aws-s3-e2e/site").state;
    expect(after.deployments).toBe(settled.deployments);
    expect(after.blob_hash).toBe(site.state.blob_hash);

    c.do("aws-s3-e2e/site", "get-info");
    c.do("aws-s3-e2e/bucket", "list-objects");
});
