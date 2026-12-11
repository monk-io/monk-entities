// Tests for who owns an S3 bucket and its policy (the adoption rule,
// doc/resilience.md), run by `monk entity test src/aws-s3`, against the fake
// S3 bucket in fake-s3.ts.
import { test, expect, Test } from "monk/test";
import { adoptionContract } from "../../monkec/test/adoption.ts";
import { S3Bucket, S3BucketDefinition } from "../bucket.ts";
import { BucketPolicy, BucketPolicyDefinition } from "../bucket-policy.ts";
import { s3, BUCKET } from "./fake-s3.ts";

const DIST_ARN = "arn:aws:cloudfront::123456789012:distribution/E2QWRUHEXAMPLE";
const THEIR_POLICY = JSON.stringify({ Version: "2012-10-17", Statement: [{ Sid: "Theirs", Effect: "Allow", Principal: "*", Action: "s3:GetObject", Resource: `arn:aws:s3:::${BUCKET}/public/*` }] });

const DEF: S3BucketDefinition = { region: "us-east-1", bucket_name: BUCKET, versioning: true, tags: { team: "web", "app/name": "shop" } };
const POLICY: BucketPolicyDefinition = { region: "us-east-1", bucket_name: BUCKET, cloudfront_distribution_arn: DIST_ARN };

function aws(t: Test) {
    t.provider("aws", { Access: "AKIAEXAMPLE", Secret: "secret" });
    // The runtime asks STS for the account, to send S3 requests only to the account's own buckets.
    t.http.handle("POST https://sts.us-east-1.amazonaws.com/", () => ({
        status: 200,
        headers: { "Content-Type": "text/xml" },
        body: "<GetCallerIdentityResponse><GetCallerIdentityResult><Account>123456789012</Account><Arn>arn:aws:iam::123456789012:user/test</Arn><UserId>AIDAEXAMPLE</UserId></GetCallerIdentityResult></GetCallerIdentityResponse>",
    }));
}

/** The fake S3 with no bucket yet. */
function noBucket(t: Test) {
    const api = t.use(s3);
    api.state.exists = false;
    return api;
}

test("a bucket it creates carries the owner tag beside the definition's tags", (t) => {
    aws(t);
    const api = noBucket(t);
    const b = t.entity(S3Bucket, DEF);
    b.create();
    expect(b.state.existing).toBe(false);
    expect(api.state.tags).toEqual({ team: "web", "app/name": "shop", "monk.io/owner": api.state.tags!["monk.io/owner"] });
    expect((api.state.tags!["monk.io/owner"] ?? "").length > 0).toBe(true);
    // PutBucketTagging replaces every tag: an update keeps the owner tag.
    b.redefine({ ...DEF, tags: { team: "platform" } });
    b.update();
    expect(Object.keys(api.state.tags!).sort()).toEqual(["monk.io/owner", "team"]);
    expect(api.state.tags!.team).toBe("platform");
    b.waitDeleted();
    expect(api.state.exists).toBe(false);
});

test("a bucket someone else made is refused, and with adopt: true never configured or deleted", (t) => {
    aws(t);
    const api = t.use(s3);
    api.state.tags = { team: "theirs" };
    const refused = t.entity(S3Bucket, DEF);
    expect(() => refused.create()).toThrow(/S3 bucket site-bucket exists already.*adopt: true/);
    // Refused, and so never in state: deleting the entity leaves the bucket alone.
    refused.waitDeleted();
    expect(api.state.exists).toBe(true);

    const b = t.entity(S3Bucket, { ...DEF, adopt: true });
    b.create();
    expect(b.state.existing).toBe(true);
    b.update();
    b.do("costs");
    expect(JSON.parse(b.output[b.output.length - 1]).costs.month.amount).toBe("0");
    b.waitDeleted();
    expect(api.state.changes).toEqual([]);
    expect(api.state.tags).toEqual({ team: "theirs" });
    expect(api.state.exists).toBe(true);
});

test("a bucket recorded as adopted stays adopted without adopt: true", (t) => {
    aws(t);
    const api = t.use(s3);
    // As a bucket an earlier version adopted by itself is: existing in state.
    const b = t.entity(S3Bucket, { ...DEF, adopt: true });
    b.create();
    b.redefine({ ...DEF, versioning: false, public_read_access: true });
    b.update();
    b.waitDeleted();
    expect(api.state.changes).toEqual([]);
    expect(api.state.exists).toBe(true);
});

test("a bucket made by a create that failed later is this entity's on the next try", (t) => {
    aws(t);
    const api = noBucket(t);
    // The versioning PUT fails after the bucket was made and tagged.
    api.fault("PUT /", 400, { times: 1, when: (req) => Object.keys(req.query ?? {}).indexOf("versioning") >= 0, body: `<Error><Code>InvalidRequest</Code><Message>no</Message></Error>` });
    const b = t.entity(S3Bucket, DEF);
    expect(() => b.create()).toThrow(/InvalidRequest/);
    b.create();
    expect(b.state.existing).toBe(false);
    b.waitDeleted();
    expect(api.state.exists).toBe(false);
}, { explore: false });

test("a bucket policy refuses a policy someone else set, and with adopt: true leaves it", (t) => {
    aws(t);
    const api = t.use(s3);
    api.state.policy = THEIR_POLICY;
    const refused = t.entity(BucketPolicy, POLICY);
    expect(() => refused.create()).toThrow(/the policy of S3 bucket site-bucket exists already.*adopt: true/);
    refused.waitDeleted();
    expect(api.state.policy).toBe(THEIR_POLICY);

    const p = t.entity(BucketPolicy, { ...POLICY, adopt: true });
    p.create();
    expect(p.state.existing).toBe(true);
    p.waitReady();
    p.redefine({ ...POLICY, cloudfront_key_pattern: "site/*", adopt: true });
    p.update();
    p.waitDeleted();
    expect(api.state.policy).toBe(THEIR_POLICY);
    expect(api.state.changes).toEqual([]);
});

test("a bucket policy this entity set is set again, not refused, when create runs again", (t) => {
    aws(t);
    const api = t.use(s3);
    const p = t.entity(BucketPolicy, POLICY);
    p.create();
    p.redefine({ ...POLICY, cloudfront_key_pattern: "site/*" });
    p.create();
    expect(p.state.existing).toBe(false);
    expect(JSON.parse(api.state.policy!).Statement[0].Resource).toBe(`arn:aws:s3:::${BUCKET}/site/*`);
    p.waitDeleted();
    expect(api.state.policy).toBe(undefined);
});

// The adoption rule: someone else's bucket or bucket policy is refused
// without adopt: true, used as it is with it, and one whose create answer
// was lost is this entity's.
let bucketApi: any;
adoptionContract("an S3 bucket", {
    entity: S3Bucket,
    definition: DEF,
    setup: (t) => { aws(t); bucketApi = noBucket(t); },
    foreign: (_t) => { bucketApi.state.exists = true; bucketApi.state.tags = { team: "theirs" }; },
    exists: (_t) => bucketApi.state.exists,
    writes: (_t) => bucketApi.state.changes.length + bucketApi.state.writes.length,
    loseCreate: (_t) => bucketApi.fault("PUT /", "lost", { times: 1, when: (req: any) => Object.keys(req.query ?? {}).length === 0 }),
});

let policyApi: any;
adoptionContract("an S3 bucket policy", {
    entity: BucketPolicy,
    definition: POLICY,
    setup: (t) => { aws(t); policyApi = t.use(s3); },
    foreign: (_t) => { policyApi.state.policy = THEIR_POLICY; },
    exists: (_t) => policyApi.state.policy !== undefined,
    writes: (_t) => policyApi.state.changes.length,
    loseCreate: (_t) => policyApi.fault("PUT /", "lost", { times: 1, when: (req: any) => Object.keys(req.query ?? {}).indexOf("policy") >= 0 }),
});
