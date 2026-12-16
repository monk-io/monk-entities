// Tests for cloudflare-dns-zone, run by `monk entity test src/cloudflare`.
//
// The recorded test adopts the test zone (adopt: true) and only reads it:
// the test token has no Zone:Edit, and zones are not made or deleted on the
// real account. Creating and deleting zones is tested on the fake API. See
// test/recorded.ts for how to record again.
import { test, expect, Test } from "monk/test";
import { adoptionContract } from "../../monkec/test/adoption.ts";
import { CloudflareDNSZone, CloudflareDNSZoneDefinition } from "../dns-zone.ts";
import { cloudflare, addZone } from "./fake-cloudflare.ts";
import { setPlan } from "./fake/zones.ts";
import { live, testZone, token } from "./recorded.ts";

/** What the last cli.output of a step said, as JSON (retries print before it). */
function last(output: string[]): any {
  return JSON.parse(output[output.length - 1]);
}

const RECORDED = "recorded: an existing zone is adopted and read, never changed";

test(RECORDED, (t) => {
  live(t);
  const name = testZone(t);
  const z = t.entity(CloudflareDNSZone, { name, adopt: true });
  token(t, z);
  z.create();
  expect(z.state.existing).toBe(true);
  expect(z.state.id).toBeTruthy();
  expect(z.state.name).toBe(name);
  z.waitReady(5);
  z.update();
  z.do("get-info");
  expect(z.output.join("\n")).toContain(name);
  z.do("costs");
  expect(last(z.output).costs.month.amount).toBe("0.00");
  z.waitDeleted();
  // Adopted: nothing but reads.
  expect(t.http.requests().filter((q) => !q.startsWith("GET ")).length).toBe(0);
});

// The fake API, for what the token may not do on the real account.

const DEF: CloudflareDNSZoneDefinition = { name: "example.com", create: true };

function setup(t: Test) {
  const api = t.use(cloudflare);
  return api;
}

function zoneNamed(api: any, name: string): any {
  return [...api.state.zones.values()].find((z: any) => z.name === name);
}

test("a zone is created with create: true, and deleted with the entity", (t) => {
  const api = setup(t);
  const z = t.entity(CloudflareDNSZone, DEF);
  z.secret("cloudflare-api-token", "t");
  z.create();
  z.waitReady();
  const made = zoneNamed(api, "example.com");
  expect(made?.id).toBe(z.state.id);
  expect(made?.type).toBe("full");
  expect(z.state.existing).toBe(false);
  expect(z.state.status).toBe("pending");
  expect(z.state.name_servers?.length).toBe(2);
  z.update();
  z.waitDeleted();
  expect(zoneNamed(api, "example.com")).toBe(undefined);
  expect(z.state.id).toBeFalsy();
});

test("a zone that doesn't exist is an error that says to set create: true", (t) => {
  const api = setup(t);
  const z = t.entity(CloudflareDNSZone, { name: "example.com" });
  z.secret("cloudflare-api-token", "t");
  expect(() => z.create()).toThrow(/create: true/);
  expect(api.state.changes.length).toBe(0);
});

test("a zone someone else has is refused with a message that says adopt: true", (t) => {
  const api = setup(t);
  addZone(api.state, "example.com");
  const z = t.entity(CloudflareDNSZone, DEF);
  z.secret("cloudflare-api-token", "t");
  expect(() => z.create()).toThrow(/zone you already have, set adopt: true/);
});

test("a zone the entity made that was deleted outside Monk is made again", (t) => {
  const api = setup(t);
  const z = t.entity(CloudflareDNSZone, DEF);
  z.secret("cloudflare-api-token", "t");
  z.create();
  api.state.zones.clear();
  z.update();
  expect(zoneNamed(api, "example.com")?.id).toBe(z.state.id);
  expect(z.state.existing).toBe(false);
});

test("a zone type changed outside Monk is put back", (t) => {
  const api = setup(t);
  const z = t.entity(CloudflareDNSZone, DEF);
  z.secret("cloudflare-api-token", "t");
  z.create();
  zoneNamed(api, "example.com").type = "partial";
  z.update();
  expect(zoneNamed(api, "example.com").type).toBe("full");
  const before = api.state.changes.length;
  z.update();
  expect(api.state.changes.length).toBe(before);
});

test("a renamed zone is refused, not replaced", (t) => {
  const api = setup(t);
  const z = t.entity(CloudflareDNSZone, DEF);
  z.secret("cloudflare-api-token", "t");
  z.create();
  z.redefine({ ...DEF, name: "example.org" });
  expect(() => z.update()).toThrow(/can't be renamed/);
  expect(zoneNamed(api, "example.com")).toBeTruthy();
});

test("a zone listing that fails is not taken for no zone", (t) => {
  const api = setup(t);
  const z = t.entity(CloudflareDNSZone, DEF);
  z.secret("cloudflare-api-token", "t");
  api.fault("GET /zones", 403, { times: 10 });
  expect(() => z.create()).toThrow();
  expect(api.state.changes.length).toBe(0);
});

test("a zone that is already gone counts as deleted", (t) => {
  const api = setup(t);
  const z = t.entity(CloudflareDNSZone, DEF);
  z.secret("cloudflare-api-token", "t");
  z.create();
  api.state.zones.clear();
  z.delete();
  expect(z.output.join("\n")).toContain("already gone");
});

test("a zone recorded as adopted stays adopted without adopt: true, and is never deleted", (t) => {
  const api = setup(t);
  addZone(api.state, "example.com");
  const z = t.entity(CloudflareDNSZone, { name: "example.com", adopt: true });
  z.secret("cloudflare-api-token", "t");
  z.create();
  // As the entity before Monk 4 left every zone: existing, with no adopt in the definition.
  z.redefine({ name: "example.com" });
  z.update();
  z.waitDeleted();
  expect(zoneNamed(api, "example.com")).toBeTruthy();
  expect(api.state.changes.length).toBe(0);
});

test("a zone's cost is its plan's price per month; an adopted zone costs 0", (t) => {
  const api = setup(t);
  const z = t.entity(CloudflareDNSZone, DEF);
  z.secret("cloudflare-api-token", "t");
  z.create();
  setPlan(zoneNamed(api, "example.com"), "Business", 2400, "annual");
  z.do("costs");
  expect(last(z.output).costs.month.amount).toBe("200.00");
  z.do("get-cost-estimate");
  expect(z.output.join("\n")).toContain("$200.00 per month");

  const other = addZone(api.state, "example.org");
  setPlan(other, "Pro", 25);
  const a = t.entity(CloudflareDNSZone, { name: "example.org", adopt: true });
  a.secret("cloudflare-api-token", "t");
  a.create();
  a.do("costs");
  expect(last(a.output).costs.month.amount).toBe("0.00");
});

test("list-zones lists the zones the token sees", (t) => {
  const api = setup(t);
  addZone(api.state, "example.com");
  addZone(api.state, "example.org");
  const z = t.entity(CloudflareDNSZone, { name: "example.com", adopt: true });
  z.secret("cloudflare-api-token", "t");
  z.do("list-zones");
  const names = last(z.output).map((x: any) => x.name);
  expect(names).toEqual(["example.com", "example.org"]);
});

let contractApi: any;
adoptionContract("a Cloudflare zone", {
  entity: CloudflareDNSZone,
  definition: { ...DEF, "permitted-secrets": { "cloudflare-api-token": true } } as CloudflareDNSZoneDefinition,
  setup: (t) => {
    contractApi = t.use(cloudflare);
    t.secret("cloudflare-api-token", "t");
  },
  foreign: (_t) => {
    addZone(contractApi.state, "example.com");
  },
  exists: (_t) => !!zoneNamed(contractApi, "example.com"),
  writes: (_t) => contractApi.state.changes.length,
  loseCreate: (_t) => contractApi.fault("POST /zones", "lost", { times: 1 }),
});
