// End-to-end: a single page app served by CloudFront from a private S3
// bucket, run by Monk from e2e/spa.yaml in one stack with aws-s3 entities;
// then a new build is deployed by an update and served.
//
// The stack uses aws-s3, which this package doesn't import, so it has to be
// loaded first; running both packages does that. The two builds are blobs
// the test can't store itself; store them first:
//
//   monk blobs store --name monk-entities-test-spa-v1 src/aws-s3/test/e2e/spa-v1
//   monk blobs store --name monk-entities-test-spa-v2 src/aws-s3/test/e2e/spa-v2
//   monk entity test --e2e src/aws-s3 src/aws-cloudfront
//
// A distribution takes minutes to deploy, and as long to disable and delete.
import { e2e, expect } from "monk/e2e";
import { CloudFrontDistribution } from "../distribution.ts";
import { OriginAccessControl } from "../origin-access-control.ts";
import { SiteDeployment } from "../../aws-s3/site-deployment.ts";

e2e("a private bucket serves a single page app through CloudFront, and a new build is served after an update", (c) => {
    // The build to deploy: the secret stands in for storing a new build
    // under the same blob name, which a test can't do.
    c.secret(`spa-build-${c.id}`, "monk-entities-test-spa-v1");
    c.load("e2e/spa.yaml");
    c.run("aws-cloudfront-e2e/stack", { wait: false });
    c.waitReady("aws-cloudfront-e2e/stack", { timeout: 2400, interval: 15 });

    const oac = c.entity(OriginAccessControl, "aws-cloudfront-e2e/oac");
    expect(oac.ready).toBe(true);
    expect(oac.state.name).toBe(`monk-entities-test-${c.id}`);

    const cdn = c.entity(CloudFrontDistribution, "aws-cloudfront-e2e/cdn");
    expect(cdn.ready).toBe(true);
    expect(cdn.state.distribution_status).toBe("Deployed");
    expect(cdn.state.domain_name).toMatch(/^[a-z0-9]+\.cloudfront\.net$/);
    expect(cdn.state.distribution_arn).toMatch(new RegExp(`^arn:aws:cloudfront::\\d{12}:distribution/${cdn.state.distribution_id}$`));

    const site = c.entity(SiteDeployment, "aws-cloudfront-e2e/site");
    expect(site.state.invalidation_id).toBeTruthy();
    const firstInvalidation = site.state.invalidation_id;

    // Served through CloudFront on / and on a client route; config.json too;
    // the bucket itself refuses.
    c.waitLogs("aws-cloudfront-e2e/probe", /spa root=spa-build-v1 route=200:spa-build-v1 config=200 direct=403/, { timeout: 900, interval: 15 });

    // A new build: deployed, the distribution invalidated, and served.
    c.secret(`spa-build-${c.id}`, "monk-entities-test-spa-v2", { runnable: "aws-cloudfront-e2e/site" });
    c.update("aws-cloudfront-e2e/stack");
    expect(c.entity(SiteDeployment, "aws-cloudfront-e2e/site").state.invalidation_id).not.toBe(firstInvalidation);
    c.waitLogs("aws-cloudfront-e2e/probe", /spa root=spa-build-v2 route=200:spa-build-v2 config=200 direct=403/, { timeout: 900, interval: 15 });

    c.do("aws-cloudfront-e2e/cdn", "get-distribution-info");
    c.do("aws-cloudfront-e2e/cdn", "list-invalidations");
    c.do("aws-cloudfront-e2e/oac", "get-info");
});
