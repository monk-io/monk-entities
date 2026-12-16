// Tests for cloudflare-r2-bucket, run by `monk entity test src/cloudflare`.
//
// The recorded test runs against the real Cloudflare API once and is
// replayed from test/recordings/ after that; see test/recorded.ts for how to
// record it again (a token with Workers R2 Storage:Edit on the account).
import { test, expect, json, withJson, Test } from "monk/test";
import { adoptionContract } from "../../monkec/test/adoption.ts";
import { CloudflareR2Bucket, CloudflareR2BucketDefinition } from "../r2-bucket.ts";
import { cloudflare } from "./fake-cloudflare.ts";
import { buckets, bucket, addBucket } from "./fake/r2.ts";
import { API, ACCOUNT, live, token } from "./recorded.ts";

const RECORDED = "recorded: an R2 bucket is created with its settings, changed, read and deleted";

// Read as a plain value, as in queue.test.ts: scrub-recordings.py swaps it for the fake one.
function account(t: Test): string {
  return t.env("CLOUDFLARE_ACCOUNT_ID", ACCOUNT);
}

/** What the costs action reported (its last line; retries print before it). */
function costsOf(e: { output: string[] }): any {
  return JSON.parse(e.output[e.output.length - 1]).costs.month;
}

const CORS = [{ allowed: { origins: ["https://example.com"], methods: ["GET", "HEAD"] }, maxAgeSeconds: 3600 }];
const LIFECYCLE = [
  { id: "expire-tmp", enabled: true, conditions: { prefix: "tmp/" }, deleteObjectsTransition: { condition: { type: "Age", maxAge: 86400 } } },
];

function recordedDef(t: Test): CloudflareR2BucketDefinition {
  return {
    account_id: account(t),
    name: "monk-test-r2-bucket",
    location_hint: "weur",
    cors_rules: CORS,
    lifecycle_rules: LIFECYCLE,
    r2_dev_access: true,
  };
}

/**
 * A recording answers lookups of the bucket by name in the order they were
 * made, not by what exists: one made after a failed create would find the
 * bucket the recorded run had made by then. This answers them from what this
 * run did: not found until a create went through (even one whose answer was
 * lost), the bucket after that.
 */
function trackBucket(t: Test): void {
  let made: any;
  t.http.use(`POST ${API}/accounts/:account/r2/buckets`, (req, next) => {
    const resp = next();
    try {
      const r = JSON.parse(resp.body ?? "").result;
      if (r?.name) made = r;
    } catch (_e) {
      // not a create answer
    }
    return resp;
  });
  // A storage class change (even one whose answer was lost) shows in later lookups.
  let storageClass: string | undefined;
  t.http.use(`PATCH ${API}/accounts/:account/r2/buckets/:bucket`, (req, next) => {
    const k = Object.keys(req.headers ?? {}).find((h) => h.toLowerCase() === "cf-r2-storage-class");
    if (k) storageClass = req.headers[k];
    return next();
  });
  const notFound = () => json(404, { success: false, errors: [{ code: 10006, message: "The specified bucket does not exist." }], messages: [], result: null });
  t.http.use(`GET ${API}/accounts/:account/r2/buckets/:bucket`, (req, next) => {
    if (!made) return notFound();
    const resp = next();
    const answer = resp.status === 404 ? json(200, { success: true, errors: [], messages: [], result: made }) : resp;
    return withJson(answer, (b) => {
      if (storageClass && b?.result) b.result.storage_class = storageClass;
    });
  });
}

test(RECORDED, (t) => {
  live(t);
  if (!t.live) trackBucket(t);
  const def = recordedDef(t);
  const b = t.entity(CloudflareR2Bucket, def);
  token(t, b);
  b.create();
  b.waitReady(5);
  expect(b.state.existing).toBe(false);
  expect(b.state.id).toBe("monk-test-r2-bucket");
  expect(b.state.endpoint).toBe(`https://${def.account_id}.r2.cloudflarestorage.com`);
  if (!t.exploring) expect(b.state.r2_dev_domain).toMatch(/\.r2\.dev$/);

  // Nothing to change: nothing is sent.
  const writes = () => t.http.requests().filter((r) => /^(PUT|PATCH|DELETE) /.test(r)).length;
  const before = writes();
  b.update();
  if (!t.exploring) expect(writes()).toBe(before);

  // A real change: storage class, CORS rules, r2.dev access.
  b.redefine({
    ...def,
    storage_class: "InfrequentAccess",
    cors_rules: [{ allowed: { origins: ["*"], methods: ["GET"] } }],
    r2_dev_access: false,
  });
  b.update();
  if (!t.exploring) {
    expect(writes()).toBe(before + 3);
    expect(b.state.storage_class).toBe("InfrequentAccess");
    expect(b.state.r2_dev_domain).toBeFalsy();
  }

  b.do("get-info");
  if (!t.exploring) expect(b.output.join("\n")).toContain("expire-tmp");

  b.do("costs");
  expect(costsOf(b).currency).toBe("USD");

  b.waitDeleted();
  expect(b.state.id).toBeFalsy();
});

test("an R2 bucket whose create answer was lost is found again and not duplicated", (t) => {
  live(t, RECORDED);
  const b = t.entity(CloudflareR2Bucket, recordedDef(t));
  token(t, b);
  trackBucket(t);
  t.fault(`POST ${API}/accounts/:account/r2/buckets`, "lost", { times: 1 });
  b.create();
  expect(b.state.id).toBe("monk-test-r2-bucket");
  expect(b.state.existing).toBe(false);
  expect(t.http.requests().filter((r) => r.startsWith("POST ") && /\/r2\/buckets(\?|$|\s)/.test(r)).length).toBe(1);
}, { explore: false });

// The fake API, for what a recording can't show.

const DEF: CloudflareR2BucketDefinition = { name: "assets", cors_rules: CORS, lifecycle_rules: LIFECYCLE, r2_dev_access: true };

function setup(t: Test) {
  return t.use(cloudflare);
}

function make(t: Test, def: CloudflareR2BucketDefinition = DEF) {
  const b = t.entity(CloudflareR2Bucket, def);
  b.secret("cloudflare-api-token", "t");
  return b;
}

test("a bucket is created with its CORS rules, lifecycle rules and r2.dev access", (t) => {
  const api = setup(t);
  const b = make(t);
  b.create();
  b.waitReady();
  const live = bucket(api.state, "assets");
  expect(live?.cors).toEqual(CORS);
  expect(live?.lifecycle.map((r: any) => r.id)).toEqual(["expire-tmp"]);
  expect(live?.r2_dev).toBe(true);
  expect(b.state.r2_dev_domain).toBe(`pub-${live?.bucket_id}.r2.dev`);
});

test("bucket settings changed outside Monk are put back", (t) => {
  const api = setup(t);
  const b = make(t);
  b.create();
  const live = bucket(api.state, "assets");
  if (live) {
    live.cors = undefined;
    live.lifecycle = [];
    live.r2_dev = false;
  }
  b.update();
  const after = bucket(api.state, "assets");
  expect(after?.cors).toEqual(CORS);
  expect(after?.lifecycle.map((r: any) => r.id)).toEqual(["expire-tmp"]);
  expect(after?.r2_dev).toBe(true);
});

test("settings the definition leaves out are left as the bucket has them", (t) => {
  const api = setup(t);
  const b = make(t, { name: "assets" });
  b.create();
  expect(bucket(api.state, "assets")?.lifecycle.map((r: any) => r.id)).toEqual(["Default Multipart Abort Rule"]);
  const changes = api.state.changes.length;
  b.update();
  expect(api.state.changes.length).toBe(changes);
});

test("a bucket deleted outside Monk is made again", (t) => {
  const api = setup(t);
  const b = make(t);
  b.create();
  buckets(api.state).clear();
  b.update();
  expect(bucket(api.state, "assets")?.cors).toEqual(CORS);
});

test("a bucket lookup that fails is not taken for no bucket", (t) => {
  const api = setup(t);
  const b = make(t);
  api.fault("GET /accounts/:account/r2/buckets/:bucket", 403, { times: 10 });
  expect(() => b.create()).toThrow();
  expect(buckets(api.state).size).toBe(0);
});

test("a bucket that still holds objects is not deleted, and delete says why", (t) => {
  const api = setup(t);
  const b = make(t);
  b.create();
  const live = bucket(api.state, "assets");
  if (live) live.objects = 3;
  expect(() => b.delete()).toThrow(/still holds objects/);
  expect(buckets(api.state).size).toBe(1);
  if (live) live.objects = 0;
  b.delete();
  expect(buckets(api.state).size).toBe(0);
});

test("allow_destructive_delete: false keeps the bucket until force-delete", (t) => {
  const api = setup(t);
  const b = make(t, { ...DEF, allow_destructive_delete: false });
  b.create();
  expect(() => b.delete()).toThrow(/allow_destructive_delete is false/);
  expect(buckets(api.state).size).toBe(1);
  b.do("force-delete");
  expect(buckets(api.state).size).toBe(0);
});

test("a bucket that is already gone counts as deleted", (t) => {
  const api = setup(t);
  const b = make(t);
  b.create();
  buckets(api.state).clear();
  b.delete();
  expect(b.output.join("\n")).toContain("already gone");
  expect(b.state.id).toBeFalsy();
});

test("an EU bucket is made in the EU jurisdiction, apart from a default bucket of the same name", (t) => {
  const api = setup(t);
  addBucket(api.state, "assets");
  const b = make(t, { name: "assets", jurisdiction: "eu" });
  b.create();
  expect(bucket(api.state, "assets", "eu")).toBeTruthy();
  expect(b.state.existing).toBe(false);
  expect(b.state.jurisdiction).toBe("eu");
  expect(b.state.endpoint).toBe("https://0123456789abcdef0123456789abcdef.eu.r2.cloudflarestorage.com");
});

test("a bucket the entity made before (its name in state) stays its own", (t) => {
  const api = setup(t);
  const b = make(t);
  b.create();
  b.create();
  expect(b.state.existing).toBe(false);
  expect(buckets(api.state).size).toBe(1);
});

test("a bucket's cost comes from what it stores and the last 30 days' operations", (t) => {
  const api = setup(t);
  t.http.handle(`POST ${API}/graphql`, () =>
    json(200, {
      data: { viewer: { accounts: [{ r2OperationsAdaptiveGroups: [
        { dimensions: { actionType: "PutObject" }, sum: { requests: 1_000_000 } },
        { dimensions: { actionType: "GetObject" }, sum: { requests: 10_000_000 } },
        { dimensions: { actionType: "DeleteObject" }, sum: { requests: 5_000 } },
      ] }] } },
      errors: null,
    })
  );
  const b = make(t, { name: "assets" });
  b.create();
  const live = bucket(api.state, "assets");
  if (live) {
    live.bytes = 100 * 1024 * 1024 * 1024;
    live.objects = 1000;
  }
  b.do("costs");
  // 100 GB x $0.015 + 1M Class A x $4.50 + 10M Class B x $0.36
  if (!t.exploring) expect(costsOf(b).amount).toBe("9.60");
  b.do("get-cost-estimate");
  if (!t.exploring) {
    expect(b.output.join("\n")).toContain("1000000 Class A operations");
    expect(b.output.join("\n")).toContain("not subtracted");
  }
});

test("an adopted bucket costs nothing", (t) => {
  const api = setup(t);
  addBucket(api.state, "assets", { bytes: 1024 * 1024 * 1024 * 1024 });
  const b = make(t, { name: "assets", adopt: true });
  b.create();
  b.do("costs");
  expect(costsOf(b).amount).toBe("0.00");
});

let contractApi: any;
adoptionContract("an R2 bucket", {
  entity: CloudflareR2Bucket,
  definition: { ...DEF, "permitted-secrets": { "cloudflare-api-token": true } } as CloudflareR2BucketDefinition,
  setup: (t) => {
    contractApi = t.use(cloudflare);
    t.secret("cloudflare-api-token", "t");
  },
  foreign: (_t) => {
    addBucket(contractApi.state, "assets");
  },
  exists: (_t) => !!bucket(contractApi.state, "assets"),
  writes: (_t) => contractApi.state.changes.length,
  loseCreate: (_t) => contractApi.fault("POST /accounts/:account/r2/buckets", "lost", { times: 1 }),
});
