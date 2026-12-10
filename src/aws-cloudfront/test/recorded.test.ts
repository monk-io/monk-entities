// An origin access control and a distribution serving a private S3 bucket
// through it, against the real CloudFront API, replayed from
// test/recordings/ on plain runs. Record it again (it takes about 10 minutes:
// a distribution deploys, and is disabled before it is deleted) with:
//   set -a; . <file with AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY>; set +a
//   monk entity test --record --run recorded src/aws-cloudfront
// then replace the account ID in test/recordings/ with 123456789012.
//
// The origin bucket need not exist for CloudFront; to see the site served,
// make monk-entities-test-cf-origin-a9a1 with an index.html and a policy that
// lets cloudfront.amazonaws.com read it, and fetch the distribution's domain
// while the test waits for it to deploy.
//
// Not covered: aliases with an ACM certificate (needs a certificate for a
// domain the account controls).
import { test, expect, Test } from "monk/test";
import { OriginAccessControl } from "../origin-access-control.ts";
import { CloudFrontDistribution, CloudFrontDistributionDefinition } from "../distribution.ts";

const API = "https://cloudfront.amazonaws.com/2020-05-31";
const ORIGIN = "monk-entities-test-cf-origin-a9a1.s3.us-east-1.amazonaws.com";

function live(t: Test) {
    t.recorded(API);
    t.provider("aws", {
        Access: t.env("AWS_ACCESS_KEY_ID", "AKIAEXAMPLE", { secret: true }),
        Secret: t.env("AWS_SECRET_ACCESS_KEY", "secret", { secret: true }),
    });
}

function spa(oacId: string, ttl: number): CloudFrontDistributionDefinition {
    return {
        region: "us-east-1",
        comment: "monk-entities-test recorded SPA",
        default_root_object: "index.html",
        origins: [{ id: "site", domain_name: ORIGIN, origin_access_control_id: oacId }],
        default_cache_behavior: {
            target_origin_id: "site",
            viewer_protocol_policy: "redirect-to-https",
            allowed_methods: ["GET", "HEAD"],
            cached_methods: ["GET", "HEAD"],
            compress: true,
            min_ttl: 0,
            default_ttl: ttl,
            max_ttl: 86400,
        },
        custom_error_responses: [
            { error_code: 403, response_page_path: "/index.html", response_code: 200, error_caching_min_ttl: 0 },
            { error_code: 404, response_page_path: "/index.html", response_code: 200, error_caching_min_ttl: 0 },
        ],
        price_class: "PriceClass_100",
        is_ipv6_enabled: true,
        http_version: "http2",
    };
}

test("recorded: a distribution serves a private bucket through an origin access control", (t) => {
    live(t);
    const o = t.entity(OriginAccessControl, { name: "monk-entities-test-cf-recorded-oac", comment: "monk-entities recorded test" });
    o.create();
    o.waitReady();
    expect(o.state.existing).toBe(false);
    const oacId = o.state.id as string;
    expect(oacId).toBeTruthy();

    o.redefine({ name: "monk-entities-test-cf-recorded-oac", comment: "monk-entities recorded test, updated" });
    o.update();
    o.do("get-info");
    expect(o.output.join("\n")).toContain("updated");
    expect(o.output.join("\n")).toContain('"signing_behavior": "always"');

    const d = t.entity(CloudFrontDistribution, spa(oacId, 3600));
    d.create();
    expect(d.state.distribution_id).toBeTruthy();
    d.do("wait-deployed");
    d.waitReady();
    expect(d.state.distribution_status).toBe("Deployed");
    expect(d.state.domain_name).toContain(".cloudfront.net");

    d.do("get-distribution-config");

    d.redefine(spa(oacId, 600));
    d.update();
    d.do("wait-deployed");
    d.waitReady();

    d.do("invalidate", { paths: "/index.html,/assets/*" });
    expect(d.output.join("\n")).toContain("Invalidation created");

    // The OAC can't go while the distribution uses it. (Not when exploring:
    // a replayed retry would get the later, successful DELETE.)
    if (!t.exploring) {
        expect(() => o.delete()).toThrow(/still used by a distribution/);
    }

    d.waitDeleted(5);
    o.waitDeleted(5);
});
