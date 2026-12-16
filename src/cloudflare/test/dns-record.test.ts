// Tests for cloudflare-dns-record, run by `monk entity test src/cloudflare`.
//
// The recorded test runs against the real Cloudflare API once and is
// replayed from test/recordings/ after that; see test/recorded.ts for how to
// record it again (a token with DNS:Edit on the test zone).
import { test, expect, Test } from "monk/test";
import { adoptionContract } from "../../monkec/test/adoption.ts";
import { CloudflareDNSRecord, CloudflareDNSRecordDefinition } from "../dns-record.ts";
import { cloudflare, addZone } from "./fake-cloudflare.ts";
import { records, addRecord } from "./fake/dns.ts";
import { API, live, testZone, token, rememberCreated } from "./recorded.ts";

const RECORDED = "recorded: a DNS record is created, changed, read and deleted";

function recordedDef(t: Test): CloudflareDNSRecordDefinition {
  return {
    zone_name: testZone(t),
    record_type: "TXT",
    name: "monk-test-dns-record",
    content: "\"monk entities test\"",
    ttl: 120,
  };
}

test(RECORDED, (t) => {
  live(t);
  rememberCreated(t, "POST /zones/:zone/dns_records", "GET /zones/:zone/dns_records");
  const def = recordedDef(t);
  const r = t.entity(CloudflareDNSRecord, def);
  token(t, r);
  r.create();
  r.waitReady(5);
  expect(r.state.existing).toBe(false);
  expect(r.state.name).toBe(`monk-test-dns-record.${def.zone_name}`);
  expect(r.state.id).toBeTruthy();

  // Nothing to change: nothing is sent.
  const puts = () => t.http.requests().filter((q) => q.startsWith("PUT ")).length;
  const before = puts();
  r.update();
  if (!t.exploring) expect(puts()).toBe(before);

  r.redefine({ ...def, content: "\"monk entities test, changed\"", ttl: 300, comment: "test record" });
  r.update();
  // A retried read takes the next recorded answer, so values read back are
  // checked on plain runs only.
  if (!t.exploring) expect(r.state.content).toBe("\"monk entities test, changed\"");

  r.do("get-info");
  expect(r.output.join("\n")).toContain("monk.io/owner=");

  r.waitDeleted();
  expect(r.state.id).toBeFalsy();
});

test("a DNS record whose create answer was lost is found again and not duplicated", (t) => {
  live(t, RECORDED);
  rememberCreated(t, "POST /zones/:zone/dns_records", "GET /zones/:zone/dns_records");
  const r = t.entity(CloudflareDNSRecord, recordedDef(t));
  token(t, r);
  t.fault(`POST ${API}/zones/:zone/dns_records`, "lost", { times: 1 });
  r.create();
  expect(r.state.id).toBeTruthy();
  expect(r.state.existing).toBe(false);
  expect(t.http.requests().filter((q) => q.startsWith("POST ")).length).toBe(1);
}, { explore: false });

// The fake API, for what a recording can't show.

const DEF: CloudflareDNSRecordDefinition = { zone_name: "example.com", record_type: "A", name: "www", content: "192.0.2.10", proxied: true };

function setup(t: Test) {
  const api = t.use(cloudflare);
  const zone = addZone(api.state, "example.com");
  return { api, zone };
}

test("a record is created with Monk's owner marker in its comment", (t) => {
  const { api } = setup(t);
  const r = t.entity(CloudflareDNSRecord, { ...DEF, comment: "web" });
  r.secret("cloudflare-api-token", "t");
  r.create();
  r.waitReady();
  const live = records(api.state).get(r.state.id ?? "");
  expect(live?.name).toBe("www.example.com");
  expect(live?.proxied).toBe(true);
  expect(live?.comment).toMatch(/^web monk\.io\/owner=\S+/);
  expect(r.state.account_id).toBe(undefined);
});

test("a record changed outside Monk is put back, and a deleted one made again", (t) => {
  const { api } = setup(t);
  const r = t.entity(CloudflareDNSRecord, DEF);
  r.secret("cloudflare-api-token", "t");
  r.create();
  const live = records(api.state).get(r.state.id ?? "");
  if (live) live.content = "198.51.100.1";
  r.update();
  expect(records(api.state).get(r.state.id ?? "")?.content).toBe("192.0.2.10");

  records(api.state).clear();
  r.update();
  expect(records(api.state).size).toBe(1);
  expect([...records(api.state).values()][0].content).toBe("192.0.2.10");
});

test("a bare name with only zone_id is made full, so reconciles don't rewrite the record", (t) => {
  const { api, zone } = setup(t);
  const r = t.entity(CloudflareDNSRecord, { zone_id: zone.id, record_type: "A", name: "www", content: "192.0.2.10", proxied: true });
  r.secret("cloudflare-api-token", "t");
  r.create();
  r.update();
  r.update();
  expect(records(api.state).get(r.state.id ?? "")?.name).toBe("www.example.com");
  expect(t.http.requests().filter((q) => q.startsWith("PUT ")).length).toBe(0);
});

test("a record moved to another zone is made there and removed from the old one", (t) => {
  const { api } = setup(t);
  const other = addZone(api.state, "example.org");
  const r = t.entity(CloudflareDNSRecord, DEF);
  r.secret("cloudflare-api-token", "t");
  r.create();
  r.redefine({ ...DEF, zone_name: "example.org" });
  r.update();
  const all = [...records(api.state).values()];
  expect(all.length).toBe(1);
  expect(all[0].name).toBe("www.example.org");
  expect(r.state.zone_id).toBe(other.id);
});

test("a zone the token can't see fails the create clearly", (t) => {
  t.use(cloudflare);
  const r = t.entity(CloudflareDNSRecord, DEF);
  r.secret("cloudflare-api-token", "t");
  expect(() => r.create()).toThrow(/No Cloudflare zone example\.com/);
});

test("a listing that fails is not taken for no record", (t) => {
  const { api } = setup(t);
  const r = t.entity(CloudflareDNSRecord, DEF);
  r.secret("cloudflare-api-token", "t");
  api.fault("GET /zones/:zone/dns_records", 403, { times: 10 });
  expect(() => r.create()).toThrow();
  expect(records(api.state).size).toBe(0);
});

test("a record that is already gone counts as deleted", (t) => {
  const { api } = setup(t);
  const r = t.entity(CloudflareDNSRecord, DEF);
  r.secret("cloudflare-api-token", "t");
  r.create();
  records(api.state).clear();
  r.delete();
  expect(r.output.join("\n")).toContain("already gone");
  expect(r.state.id).toBeFalsy();
});

test("a record the entity made before it marked its records stays its own", (t) => {
  const { api } = setup(t);
  const r = t.entity(CloudflareDNSRecord, DEF);
  r.secret("cloudflare-api-token", "t");
  r.create();
  // As entities before Monk 4 left it: in state, but with no marker.
  const live = records(api.state).get(r.state.id ?? "");
  if (live) live.comment = null;
  r.create();
  expect(r.state.existing).toBe(false);
  expect(records(api.state).size).toBe(1);
  expect(records(api.state).get(r.state.id ?? "")?.comment).toMatch(/monk\.io\/owner=/);
});

let contractApi: any;
adoptionContract("a DNS record", {
  entity: CloudflareDNSRecord,
  // The contract makes its own instances; they read the token as a global secret.
  definition: { ...DEF, "permitted-secrets": { "cloudflare-api-token": true } } as CloudflareDNSRecordDefinition,
  setup: (t) => {
    contractApi = t.use(cloudflare);
    addZone(contractApi.state, "example.com");
    t.secret("cloudflare-api-token", "t");
  },
  foreign: (_t) => {
    const zone = [...contractApi.state.zones.values()][0];
    addRecord(contractApi.state, zone.id, { type: "A", name: "www.example.com", content: "192.0.2.10", comment: "made by hand" });
  },
  exists: (_t) => [...records(contractApi.state).values()].some((r) => r.name === "www.example.com"),
  writes: (_t) => contractApi.state.changes.length,
  loseCreate: (_t) => contractApi.fault("POST /zones/:zone/dns_records", "lost", { times: 1 }),
});
