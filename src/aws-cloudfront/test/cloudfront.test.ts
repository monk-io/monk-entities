// Tests for the aws-cloudfront entities, run by `monk entity test
// src/aws-cloudfront`, against the fake CloudFront API in fake-cloudfront.ts.
import { test, expect, Test } from "monk/test";
import { adoptionContract } from "../../monkec/test/adoption.ts";
import { OriginAccessControl } from "../origin-access-control.ts";
import { CloudFrontDistribution, CloudFrontDistributionDefinition } from "../distribution.ts";
import { cloudfront, CF, tag, tags } from "./fake-cloudfront.ts";

const CERT = "arn:aws:acm:us-east-1:123456789012:certificate/0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b";

function aws(t: Test) {
    t.provider("aws", { Access: "AKIAEXAMPLE", Secret: "secret" });
}

/** A distribution for a private bucket behind an OAC, on a custom domain. */
function spa(oacId: string): CloudFrontDistributionDefinition {
    return {
        region: "us-east-1",
        comment: "shop SPA",
        default_root_object: "index.html",
        origins: [{
            id: "site",
            domain_name: "shop-site.s3.us-east-1.amazonaws.com",
            origin_access_control_id: oacId,
        }],
        default_cache_behavior: {
            target_origin_id: "site",
            viewer_protocol_policy: "redirect-to-https",
            allowed_methods: ["GET", "HEAD"],
            cached_methods: ["GET", "HEAD"],
            compress: true,
            min_ttl: 0,
            default_ttl: 3600,
            max_ttl: 86400,
        },
        custom_error_responses: [
            { error_code: 403, response_page_path: "/index.html", response_code: 200, error_caching_min_ttl: 0 },
            { error_code: 404, response_page_path: "/index.html", response_code: 200, error_caching_min_ttl: 0 },
        ],
        aliases: ["shop.example.com", "www.shop.example.com"],
        acm_certificate_arn: CERT,
        price_class: "PriceClass_100",
        is_ipv6_enabled: true,
        http_version: "http2",
    };
}

test("an origin access control is created, updated and deleted", (t) => {
    aws(t);
    const api = t.use(cloudfront);
    const o = t.entity(OriginAccessControl, { name: "shop-site", comment: "shop SPA bucket" });
    o.create();
    expect(o.state.existing).toBe(false);
    const id = o.state.id as string;
    const live = api.state.oacs.get(id)!;
    expect(live.name).toBe("shop-site");
    expect(live.description).toBe("shop SPA bucket");
    expect(live.originType).toBe("s3");
    expect(live.signingBehavior).toBe("always");
    expect(live.signingProtocol).toBe("sigv4");
    o.waitReady();

    o.redefine({ name: "shop-site", comment: "shop SPA bucket", signing_behavior: "no-override" });
    o.update();
    expect(api.state.oacs.get(id)!.signingBehavior).toBe("no-override");
    expect(o.state.id).toBe(id);

    o.waitDeleted();
    expect(api.state.oacs.size).toBe(0);
});

test("an origin access control whose name is taken is refused, and with adopt: true used and left in place", (t) => {
    aws(t);
    const api = t.use(cloudfront);
    const first = t.entity(OriginAccessControl, { name: "shared" });
    first.create();
    const refused = t.entity(OriginAccessControl, { name: "shared", signing_behavior: "never" });
    expect(() => refused.create()).toThrow(/origin access control shared exists already.*adopt: true/);
    const second = t.entity(OriginAccessControl, { name: "shared", signing_behavior: "never", adopt: true });
    second.create();
    expect(second.state.id).toBe(first.state.id);
    expect(second.state.existing).toBe(true);
    second.update();
    expect(api.state.oacs.get(first.state.id as string)!.signingBehavior).toBe("always");
    second.waitDeleted();
    expect(api.state.oacs.size).toBe(1);
}, { explore: false });

test("a create whose response was lost makes one origin access control", (t) => {
    aws(t);
    const api = t.use(cloudfront);
    api.fault("POST /origin-access-control", "lost", { times: 1 });
    const o = t.entity(OriginAccessControl, { name: "shop-site" });
    o.create();
    expect(api.state.oacs.size).toBe(1);
    expect(o.state.existing).toBe(false);
}, { explore: false });

test("a distribution serves a private bucket through an OAC on a custom domain", (t) => {
    aws(t);
    const api = t.use(cloudfront);
    const o = t.entity(OriginAccessControl, { name: "shop-site" });
    o.create();
    const oacId = o.state.id as string;

    const d = t.entity(CloudFrontDistribution, spa(oacId));
    d.create();
    const id = d.state.distribution_id as string;
    expect(id).toBeTruthy();
    const sent = api.state.distributions.get(id)!.xml;

    const origin = tag(sent, "Origin")!;
    expect(tag(origin, "OriginAccessControlId")).toBe(oacId);
    expect(tag(tag(origin, "S3OriginConfig")!, "OriginAccessIdentity")).toBe("");
    expect(tags(tag(sent, "Aliases")!, "CNAME")).toEqual(["shop.example.com", "www.shop.example.com"]);
    expect(tag(tag(sent, "Aliases")!, "Quantity")).toBe("2");
    const cert = tag(sent, "ViewerCertificate")!;
    expect(tag(cert, "CloudFrontDefaultCertificate")).toBe("false");
    expect(tag(cert, "ACMCertificateArn")).toBe(CERT);
    expect(tag(cert, "SSLSupportMethod")).toBe("sni-only");
    expect(tag(cert, "MinimumProtocolVersion")).toBe("TLSv1.2_2021");
    const errors = tags(tag(sent, "CustomErrorResponses")!, "CustomErrorResponse");
    expect(errors.length).toBe(2);
    expect(tag(errors[0], "ResponsePagePath")).toBe("/index.html");
    expect(tag(errors[1], "ResponseCode")).toBe("200");
    expect(tags(tag(sent, "AllowedMethods")!, "Method")).toEqual(["GET", "HEAD", "GET", "HEAD"]);

    d.waitReady();
    expect(d.state.distribution_status).toBe("Deployed");
    expect(d.state.domain_name).toBe(`${id.toLowerCase()}.cloudfront.net`);
    expect(d.state.distribution_arn).toBe(`arn:aws:cloudfront::123456789012:distribution/${id}`);

    // While the distribution uses the OAC, the OAC can't go.
    expect(() => o.delete()).toThrow(/still used by a distribution/);

    d.waitDeleted();
    expect(api.state.distributions.size).toBe(0);
    o.waitDeleted();
    expect(api.state.oacs.size).toBe(0);
});

test("an update keeps the caller reference and applies a new certificate setting", (t) => {
    aws(t);
    const api = t.use(cloudfront);
    const o = t.entity(OriginAccessControl, { name: "shop-site" });
    o.create();
    const d = t.entity(CloudFrontDistribution, spa(o.state.id as string));
    d.create();
    d.waitReady();
    const id = d.state.distribution_id as string;
    const ref = api.state.distributions.get(id)!.callerReference;

    d.redefine({ ...spa(o.state.id as string), minimum_protocol_version: "TLSv1.2_2019" });
    d.update();
    const live = api.state.distributions.get(id)!;
    expect(live.callerReference).toBe(ref);
    expect(tag(tag(live.xml, "ViewerCertificate")!, "MinimumProtocolVersion")).toBe("TLSv1.2_2019");
    d.waitReady();
});

test("a distribution without a default root object, HTTP version or error pages can be updated", (t) => {
    // CloudFront refuses an update that leaves out DefaultRootObject,
    // HttpVersion, IsIPV6Enabled, or an error response's page and code
    // (found on a real run).
    aws(t);
    const api = t.use(cloudfront);
    const o = t.entity(OriginAccessControl, { name: "shop-site" });
    o.create();
    const bare = {
        ...spa(o.state.id as string),
        default_root_object: undefined,
        http_version: undefined,
        is_ipv6_enabled: undefined,
        custom_error_responses: [{ error_code: 404, error_caching_min_ttl: 300 }],
    };
    const d = t.entity(CloudFrontDistribution, bare);
    d.create();
    d.waitReady();
    d.redefine({ ...bare, comment: "shop SPA, renamed" });
    d.update();
    const live = api.state.distributions.get(d.state.distribution_id as string)!;
    expect(tag(live.xml, "Comment")).toBe("shop SPA, renamed");
    expect(tag(live.xml, "DefaultRootObject")).toBe("");
});

test("a legacy origin access identity is still sent as before", (t) => {
    aws(t);
    const api = t.use(cloudfront);
    const d = t.entity(CloudFrontDistribution, {
        region: "us-east-1",
        origins: [{
            id: "legacy",
            domain_name: "old-site.s3.amazonaws.com",
            s3_origin_config: { origin_access_identity: "origin-access-identity/cloudfront/E1OAI" },
        }],
        default_cache_behavior: { target_origin_id: "legacy", viewer_protocol_policy: "allow-all" },
    });
    d.create();
    const sent = api.state.distributions.get(d.state.distribution_id as string)!.xml;
    expect(tag(sent, "OriginAccessIdentity")).toBe("origin-access-identity/cloudfront/E1OAI");
    expect(tag(sent, "OriginAccessControlId")).toBe("");
    expect(tag(tag(sent, "ViewerCertificate")!, "CloudFrontDefaultCertificate")).toBe("true");
    expect(tag(tag(sent, "Aliases")!, "Quantity")).toBe("0");
});

test("a bad certificate or alias setup is refused before anything is made", (t) => {
    aws(t);
    const api = t.use(cloudfront);
    const wrongRegion = t.entity(CloudFrontDistribution, { ...spa("EOAC1"), acm_certificate_arn: "arn:aws:acm:eu-west-1:123456789012:certificate/abc-123" });
    expect(() => wrongRegion.create()).toThrow(/us-east-1/);

    const noCert = t.entity(CloudFrontDistribution, { ...spa("EOAC1"), acm_certificate_arn: undefined });
    expect(() => noCert.create()).toThrow(/aliases need a certificate/);

    const both = spa("EOAC1");
    both.origins![0].s3_origin_config = { origin_access_identity: "origin-access-identity/cloudfront/E1OAI" };
    const mixed = t.entity(CloudFrontDistribution, both);
    expect(() => mixed.create()).toThrow(/either origin_access_control_id or s3_origin_config.origin_access_identity/);

    // CloudFront answers 400 for a response code without a page (found on a real run).
    const codeOnly = t.entity(CloudFrontDistribution, { ...spa("EOAC1"), custom_error_responses: [{ error_code: 404, response_code: 404, error_caching_min_ttl: 300 }] });
    expect(() => codeOnly.create()).toThrow(/response_page_path and response_code together/);
    expect(api.state.distributions.size).toBe(0);
}, { explore: false });

test("invalidate clears the given paths, or everything by default", (t) => {
    aws(t);
    const api = t.use(cloudfront);
    const o = t.entity(OriginAccessControl, { name: "shop-site" });
    o.create();
    const d = t.entity(CloudFrontDistribution, spa(o.state.id as string));
    d.create();
    const id = d.state.distribution_id as string;

    d.do("invalidate");
    let all = [...api.state.invalidations.values()];
    expect(all.length).toBe(1);
    expect(all[0].paths).toEqual(["/*"]);

    d.do("invalidate", { paths: "/index.html, assets/app.js", caller_reference: "deploy-42" });
    all = [...api.state.invalidations.values()];
    expect(all.length).toBe(2);
    expect(all[1].paths).toEqual(["/index.html", "/assets/app.js"]);
    expect(all[1].distributionId).toBe(id);

    d.do("create-invalidation", { paths: '["/api/*", "/img/*"]' });
    expect([...api.state.invalidations.values()][2].paths).toEqual(["/api/*", "/img/*"]);
    expect(() => d.do("invalidate", { paths: "[]" })).toThrow(/At least one path/);
    if (!t.exploring) {
        expect(t.http.requests().filter((r) => r.startsWith(`POST ${CF}/distribution/${id}/invalidation`)).length).toBe(3);
    }
});

test("a distribution create whose response was lost makes one distribution", (t) => {
    aws(t);
    const api = t.use(cloudfront);
    // The retry sends the same CallerReference, which CloudFront answers
    // with the distribution the lost create made.
    api.fault("POST /distribution", "lost", { times: 1 });
    const def: CloudFrontDistributionDefinition = {
        region: "us-east-1",
        origins: [{ id: "web", domain_name: "example.com", custom_origin_config: { origin_protocol_policy: "https-only" } }],
        default_cache_behavior: { target_origin_id: "web", viewer_protocol_policy: "redirect-to-https" },
    };
    const d = t.entity(CloudFrontDistribution, def);
    d.create();
    expect(api.state.distributions.size).toBe(1);
}, { explore: false });

const WEB: CloudFrontDistributionDefinition = {
    region: "us-east-1",
    comment: "web",
    origins: [{ id: "web", domain_name: "example.com", custom_origin_config: { origin_protocol_policy: "https-only" } }],
    default_cache_behavior: { target_origin_id: "web", viewer_protocol_policy: "redirect-to-https" },
    tags: { team: "web", "app/name": "shop" },
};

test("a distribution is created with a CallerReference from its path, its tags and the owner tag", (t) => {
    aws(t);
    const api = t.use(cloudfront);
    const d = t.entity(CloudFrontDistribution, WEB);
    d.create();
    const dist = api.state.distributions.get(d.state.distribution_id as string)!;
    expect(/^monk-[0-9a-f]{24}-0$/.test(dist.callerReference)).toBe(true);
    expect(dist.tags.team).toBe("web");
    expect(dist.tags["app/name"]).toBe("shop");
    expect((dist.tags["monk.io/owner"] ?? "").length > 0).toBe(true);
});

test("a distribution whose create answer was lost on every try is found by its CallerReference, not made twice", (t) => {
    aws(t);
    const api = t.use(cloudfront);
    // The create goes through, but every answer is lost: the step fails.
    let losing = true;
    api.fault("POST /distribution", "lost", { times: 100, when: () => losing });
    const d = t.entity(CloudFrontDistribution, WEB);
    expect(() => d.create()).toThrow();
    expect(api.state.distributions.size).toBe(1);
    losing = false;
    // Run again with a changed config: CloudFront refuses the CallerReference,
    // and the distribution that has it is this entity's.
    d.redefine({ ...WEB, default_root_object: "index.html" });
    d.create();
    expect(api.state.distributions.size).toBe(1);
    expect(d.state.distribution_id).toBe([...api.state.distributions.keys()][0]);
}, { explore: false });

test("a CallerReference left by a deleted distribution is skipped for the next one", (t) => {
    aws(t);
    const api = t.use(cloudfront);
    const d = t.entity(CloudFrontDistribution, WEB);
    d.create();
    const first = d.state.distribution_id as string;
    const ref = api.state.distributions.get(first)!.callerReference;
    // As CloudFront may: the reference stays taken after its distribution is gone.
    api.state.distributions.get(first)!.id = "EGONE";
    api.state.distributions.set("EGONE", api.state.distributions.get(first)!);
    api.state.distributions.delete(first);
    t.http.use(`GET ${CF}/distribution`, (_req, _next) => ({ status: 200, headers: { "Content-Type": "text/xml" }, body: `<DistributionList><IsTruncated>false</IsTruncated><Items></Items></DistributionList>` }));
    // Created again (as after the entity was deleted), with another config.
    d.redefine({ ...WEB, default_root_object: "index.html" });
    d.create();
    expect(d.state.distribution_id).not.toBe("EGONE");
    expect(api.state.distributions.get(d.state.distribution_id as string)!.callerReference).toBe(ref.replace(/-0$/, "-1"));
}, { explore: false });

// The adoption rule for origin access controls: someone else's is refused
// without adopt: true, used as it is with it, and one whose create answer
// was lost is this entity's. (Distributions have no name, so there is never
// someone else's to find.)
let oacApi: any;
adoptionContract("a CloudFront origin access control", {
    entity: OriginAccessControl,
    definition: { name: "contract-oac", comment: "mine" },
    setup: (t) => { aws(t); oacApi = t.use(cloudfront); },
    foreign: (t) => { t.entity(OriginAccessControl, { name: "contract-oac" }).create(); },
    exists: (_t) => [...oacApi.state.oacs.values()].some((o: any) => o.name === "contract-oac"),
    writes: (_t) => oacApi.state.oacWrites.length,
    loseCreate: (_t) => oacApi.fault("POST /origin-access-control", "lost", { times: 1 }),
});
