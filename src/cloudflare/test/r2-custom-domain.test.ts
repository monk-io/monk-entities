// Tests for cloudflare-r2-custom-domain, run by `monk entity test src/cloudflare`.
//
// The recorded test makes a bucket and serves it on a monk-test-* hostname
// of the test zone; see test/recorded.ts for how to record it again (a token
// with Workers R2 Storage:Edit on the account and Zone:Read on the test zone).
import { test, expect, Test } from "monk/test";
import { adoptionContract } from "../../monkec/test/adoption.ts";
import { CloudflareR2Bucket } from "../r2-bucket.ts";
import { CloudflareR2CustomDomain, CloudflareR2CustomDomainDefinition } from "../r2-custom-domain.ts";
import { cloudflare, addZone } from "./fake-cloudflare.ts";
import { bucket, addBucket, trackR2Lookups } from "./fake/r2.ts";
import { API, ACCOUNT, live, testZone, token } from "./recorded.ts";

const RECORDED = "recorded: an R2 custom domain is added, changed and removed";

// Read as a plain value, as in queue.test.ts: scrub-recordings.py swaps it for the fake one.
function account(t: Test): string {
  return t.env("CLOUDFLARE_ACCOUNT_ID", ACCOUNT);
}

function recordedDef(t: Test): CloudflareR2CustomDomainDefinition {
  return { account_id: account(t), bucket: "monk-test-r2-custom-domain", zone_name: testZone(t), domain: "monk-test-r2-custom-domain" };
}

test(RECORDED, (t) => {
  live(t);
  if (!t.live) trackR2Lookups(t);
  const b = t.entity(CloudflareR2Bucket, { account_id: account(t), name: "monk-test-r2-custom-domain" });
  token(t, b);
  b.create();

  const def = recordedDef(t);
  const d = t.entity(CloudflareR2CustomDomain, def);
  token(t, d);
  d.create();
  expect(d.state.existing).toBe(false);
  expect(d.state.id).toBe(`monk-test-r2-custom-domain.${def.zone_name}`);
  expect(d.state.url).toBe(`https://monk-test-r2-custom-domain.${def.zone_name}`);
  d.waitReady(60);

  // Nothing to change: nothing is sent.
  const puts = () => t.http.requests().filter((r) => r.startsWith("PUT ")).length;
  const before = puts();
  d.update();
  if (!t.exploring) expect(puts()).toBe(before);

  d.redefine({ ...def, enabled: false, min_tls: "1.2" });
  d.update();
  if (!t.exploring) expect(puts()).toBe(before + 1);

  d.do("get-info");
  if (!t.exploring) expect(d.output.join("\n")).toContain('"minTLS": "1.2"');

  d.waitDeleted();
  expect(d.state.id).toBeFalsy();
  b.waitDeleted();
});

// The fake API, for what a recording can't show.

const DEF: CloudflareR2CustomDomainDefinition = { bucket: "assets", zone_name: "example.com", domain: "files" };

function setup(t: Test) {
  const api = t.use(cloudflare);
  const zone = addZone(api.state, "example.com");
  addBucket(api.state, "assets");
  return { api, zone };
}

function make(t: Test, def: CloudflareR2CustomDomainDefinition = DEF) {
  const d = t.entity(CloudflareR2CustomDomain, def);
  d.secret("cloudflare-api-token", "t");
  return d;
}

test("a custom domain is added to the bucket on the zone, enabled", (t) => {
  const { api, zone } = setup(t);
  const d = make(t, { ...DEF, min_tls: "1.2" });
  d.create();
  d.waitReady();
  const live = bucket(api.state, "assets")?.domains.get("files.example.com");
  expect(live?.zoneId).toBe(zone.id);
  expect(live?.enabled).toBe(true);
  expect(live?.minTLS).toBe("1.2");
  expect(d.state.ssl_status).toBe("active");
});

test("a custom domain waits for its certificate before it is ready", (t) => {
  const { api } = setup(t);
  const d = make(t);
  d.create();
  const live = bucket(api.state, "assets")?.domains.get("files.example.com");
  if (live) live.status.ssl = "pending";
  expect(() => d.checkReadiness()).toThrow();
  if (live) live.status.ssl = "active";
  d.checkReadiness();
});

test("a custom domain changed outside Monk is put back, and a removed one added again", (t) => {
  const { api } = setup(t);
  const d = make(t);
  d.create();
  const domains = bucket(api.state, "assets")?.domains;
  const live = domains?.get("files.example.com");
  if (live) live.enabled = false;
  d.update();
  expect(domains?.get("files.example.com")?.enabled).toBe(true);
  domains?.clear();
  d.update();
  expect(domains?.size).toBe(1);
});

test("a hostname another bucket serves fails the create clearly", (t) => {
  const { api, zone } = setup(t);
  const other = addBucket(api.state, "other");
  other.domains.set("files.example.com", { domain: "files.example.com", zoneId: zone.id, enabled: true, status: { ssl: "active", ownership: "active" } });
  const d = make(t);
  expect(() => d.create()).toThrow(/already in use/);
  expect(bucket(api.state, "assets")?.domains.size).toBe(0);
});

test("a domain moved to another bucket is removed from the old one and added to the new one", (t) => {
  const { api } = setup(t);
  addBucket(api.state, "assets-2");
  const d = make(t);
  d.create();
  d.redefine({ ...DEF, bucket: "assets-2" });
  d.update();
  expect(bucket(api.state, "assets")?.domains.size).toBe(0);
  expect(bucket(api.state, "assets-2")?.domains.has("files.example.com")).toBe(true);
});

test("a custom domain lookup that fails is not taken for no domain", (t) => {
  const { api } = setup(t);
  const d = make(t);
  api.fault("GET /accounts/:account/r2/buckets/:bucket/domains/custom/:domain", 403, { times: 10 });
  expect(() => d.create()).toThrow();
  expect(bucket(api.state, "assets")?.domains.size).toBe(0);
});

test("a custom domain that is already gone counts as removed", (t) => {
  const { api } = setup(t);
  const d = make(t);
  d.create();
  bucket(api.state, "assets")?.domains.clear();
  d.delete();
  expect(d.state.id).toBeFalsy();
});

let contractApi: any;
adoptionContract("an R2 custom domain", {
  entity: CloudflareR2CustomDomain,
  definition: { ...DEF, "permitted-secrets": { "cloudflare-api-token": true } } as CloudflareR2CustomDomainDefinition,
  setup: (t) => {
    contractApi = t.use(cloudflare);
    addZone(contractApi.state, "example.com");
    addBucket(contractApi.state, "assets");
    t.secret("cloudflare-api-token", "t");
  },
  foreign: (_t) => {
    const zone = [...contractApi.state.zones.values()][0];
    bucket(contractApi.state, "assets")?.domains.set("files.example.com", {
      domain: "files.example.com",
      zoneId: zone.id,
      enabled: true,
      status: { ssl: "active", ownership: "active" },
    });
  },
  exists: (_t) => !!bucket(contractApi.state, "assets")?.domains.has("files.example.com"),
  writes: (_t) => contractApi.state.changes.length,
  loseCreate: (_t) => contractApi.fault("POST /accounts/:account/r2/buckets/:bucket/domains/custom", "lost", { times: 1 }),
});
