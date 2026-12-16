// Tests for cloudflare-custom-hostname and
// cloudflare-custom-hostname-fallback-origin (Cloudflare for SaaS), run by
// `monk entity test src/cloudflare`.
//
// The recorded tests run against the real API once (a token with SSL and
// Certificates:Edit on the test zone) and are replayed from test/recordings/
// after that; see test/recorded.ts for how to record again.
import { test, expect, json, withJson, Test } from "monk/test";
import { adoptionContract } from "../../monkec/test/adoption.ts";
import { CloudflareCustomHostname, CloudflareCustomHostnameDefinition } from "../custom-hostname.ts";
import {
  CloudflareCustomHostnameFallbackOrigin,
  CloudflareCustomHostnameFallbackOriginDefinition,
} from "../custom-hostname-fallback-origin.ts";
import { cloudflare, addZone } from "./fake-cloudflare.ts";
import { customHostnames, addCustomHostname, fallbackOrigins, setFallbackOrigin } from "./fake/zones.ts";
import { API, live, testZone, token, rememberCreated } from "./recorded.ts";

/** What the last cli.output of a step said, as JSON (retries print before it). */
function last(output: string[]): any {
  return JSON.parse(output[output.length - 1]);
}

const HOSTNAME_RECORDED = "recorded: a custom hostname is created, changed, revalidated and deleted";
const FALLBACK_RECORDED = "recorded: a fallback origin is set, changed and cleared";

function hostnameDef(t: Test): CloudflareCustomHostnameDefinition {
  const zone = testZone(t);
  return { zone_name: zone, hostname: `monk-test-custom-hostname.${zone}` };
}

test(HOSTNAME_RECORDED, (t) => {
  live(t);
  rememberCreated(t, "POST /zones/:zone/custom_hostnames", "GET /zones/:zone/custom_hostnames");
  const def = hostnameDef(t);
  const h = t.entity(CloudflareCustomHostname, def);
  token(t, h);
  h.create();
  h.waitReady(5);
  expect(h.state.existing).toBe(false);
  expect(h.state.id).toBeTruthy();
  expect(h.state.hostname).toBe(def.hostname);

  // Nothing to change: nothing is sent.
  const patches = () => t.http.requests().filter((q) => q.startsWith("PATCH ")).length;
  const before = patches();
  h.update();
  if (!t.exploring) expect(patches()).toBe(before);

  h.redefine({ ...def, ssl_method: "txt", ssl_settings: { min_tls_version: "1.2" } });
  h.update();
  if (!t.exploring) expect(patches()).toBe(before + 1);
  const after = patches();
  h.update();
  if (!t.exploring) expect(patches()).toBe(after);

  h.do("trigger-revalidation");
  h.do("get-info");
  expect(h.output.join("\n")).toContain(def.hostname);
  h.do("costs");
  expect(last(h.output).costs.month.amount).toBe("0.00");

  h.waitDeleted();
  expect(h.state.id).toBeFalsy();
});

test("a custom hostname whose create answer was lost is found again and not duplicated", (t) => {
  live(t, HOSTNAME_RECORDED);
  rememberCreated(t, "POST /zones/:zone/custom_hostnames", "GET /zones/:zone/custom_hostnames");
  const h = t.entity(CloudflareCustomHostname, hostnameDef(t));
  token(t, h);
  t.fault(`POST ${API}/zones/:zone/custom_hostnames`, "lost", { times: 1 });
  h.create();
  expect(h.state.id).toBeTruthy();
  expect(h.state.existing).toBe(false);
  expect(t.http.requests().filter((q) => q.startsWith("POST ")).length).toBe(1);
}, { explore: false });

/**
 * A recording answers a retried read with the next recorded answer, which
 * for the fallback origin (one URL for every read) can be from a later step:
 * this makes GETs agree with what the test's PUTs and DELETE did, as
 * Cloudflare does. Live runs see the same answers.
 */
function rememberFallback(t: Test): void {
  const path = `${API}/zones/:zone/custom_hostnames/fallback_origin`;
  let origin: string | undefined;
  let deleted = false;
  t.http.use(`PUT ${path}`, (req, next) => {
    const resp = next();
    if (resp.status < 300) origin = req.json().origin;
    return resp;
  });
  t.http.use(`DELETE ${path}`, (_req, next) => {
    const resp = next();
    if (resp.status < 300 || resp.status === 404) deleted = true;
    return resp;
  });
  t.http.use(`GET ${path}`, (_req, next) => {
    const resp = next();
    if (deleted) return resp;
    if (!origin) return json(404, { success: false, errors: [{ code: 1551, message: "Resource not found." }], messages: [], result: null });
    if (resp.status !== 200) return resp;
    return withJson(resp, (b) => {
      if (!b?.result) return;
      b.result.origin = origin;
      if (b.result.status === "pending_deletion") b.result.status = "active";
    });
  });
}

test(FALLBACK_RECORDED, (t) => {
  live(t);
  rememberFallback(t);
  const zone = testZone(t);
  const def: CloudflareCustomHostnameFallbackOriginDefinition = { zone_name: zone, origin: `monk-test-fallback.${zone}` };
  const f = t.entity(CloudflareCustomHostnameFallbackOrigin, def);
  token(t, f);
  f.create();
  f.waitReady(5);
  expect(f.state.existing).toBe(false);
  expect(f.state.origin).toBe(def.origin);

  const puts = () => t.http.requests().filter((q) => q.startsWith("PUT ")).length;
  const before = puts();
  f.update();
  if (!t.exploring) expect(puts()).toBe(before);

  f.redefine({ ...def, origin: `monk-test-fallback-2.${zone}` });
  f.update();
  if (!t.exploring) expect(f.state.origin).toBe(`monk-test-fallback-2.${zone}`);

  f.do("get-info");
  expect(f.output.join("\n")).toContain("monk-test-fallback");

  f.waitDeleted(20);
});

// The fake API, for what a recording can't show.

const DEF: CloudflareCustomHostnameDefinition = { zone_name: "example.com", hostname: "shop.customer.test" };
const FALLBACK: CloudflareCustomHostnameFallbackOriginDefinition = { zone_name: "example.com", origin: "proxy.example.com" };

function setup(t: Test) {
  const api = t.use(cloudflare);
  const zone = addZone(api.state, "example.com");
  return { api, zone };
}

function hostnames(api: any) {
  return [...customHostnames(api.state).values()];
}

test("a custom hostname is created with the definition's settings", (t) => {
  const { api, zone } = setup(t);
  const h = t.entity(CloudflareCustomHostname, { ...DEF, ssl_settings: { min_tls_version: "1.2" }, custom_origin_server: "origin.example.com" });
  h.secret("cloudflare-api-token", "t");
  h.create();
  h.waitReady();
  const made = customHostnames(api.state).get(h.state.id ?? "");
  expect(made?.hostname).toBe("shop.customer.test");
  expect(made?.ssl.settings?.min_tls_version).toBe("1.2");
  expect(made?.custom_origin_server).toBe("origin.example.com");
  expect(h.state.zone_id).toBe(zone.id);
});

test("a custom hostname changed outside Monk is put back, and a deleted one made again", (t) => {
  const { api } = setup(t);
  const h = t.entity(CloudflareCustomHostname, { ...DEF, ssl_method: "txt" });
  h.secret("cloudflare-api-token", "t");
  h.create();
  const made = customHostnames(api.state).get(h.state.id ?? "");
  if (made) made.ssl.method = "http";
  h.update();
  expect(customHostnames(api.state).get(h.state.id ?? "")?.ssl.method).toBe("txt");

  customHostnames(api.state).clear();
  h.update();
  expect(hostnames(api).length).toBe(1);
  expect(hostnames(api)[0].ssl.method).toBe("txt");
});

test("a custom hostname whose name changes is made anew and the old one removed", (t) => {
  const { api } = setup(t);
  const h = t.entity(CloudflareCustomHostname, DEF);
  h.secret("cloudflare-api-token", "t");
  h.create();
  h.redefine({ ...DEF, hostname: "store.customer.test" });
  h.update();
  expect(hostnames(api).map((x) => x.hostname)).toEqual(["store.customer.test"]);
});

test("a custom hostname listing that fails is not taken for no hostname", (t) => {
  const { api } = setup(t);
  const h = t.entity(CloudflareCustomHostname, DEF);
  h.secret("cloudflare-api-token", "t");
  api.fault("GET /zones/:zone/custom_hostnames", 403, { times: 10 });
  expect(() => h.create()).toThrow();
  expect(hostnames(api).length).toBe(0);
});

test("a custom hostname that is already gone counts as deleted", (t) => {
  const { api } = setup(t);
  const h = t.entity(CloudflareCustomHostname, DEF);
  h.secret("cloudflare-api-token", "t");
  h.create();
  customHostnames(api.state).clear();
  h.delete();
  expect(h.output.join("\n")).toContain("already gone");
  expect(h.state.id).toBeFalsy();
});

test("an adopted custom hostname is not revalidated and costs 0", (t) => {
  const { api, zone } = setup(t);
  addCustomHostname(api.state, zone.id, "shop.customer.test");
  const h = t.entity(CloudflareCustomHostname, { ...DEF, adopt: true });
  h.secret("cloudflare-api-token", "t");
  h.create();
  const before = api.state.changes.length;
  h.do("trigger-revalidation");
  expect(h.output.join("\n")).toContain("adopted");
  h.do("costs");
  expect(last(h.output).costs.month.amount).toBe("0.00");
  expect(api.state.changes.length).toBe(before);
});

test("a custom hostname past the zone's free 100 costs $0.10 a month", (t) => {
  const { api, zone } = setup(t);
  for (let i = 0; i < 100; i++) addCustomHostname(api.state, zone.id, `t${i}.customer.test`);
  const h = t.entity(CloudflareCustomHostname, DEF);
  h.secret("cloudflare-api-token", "t");
  h.create();
  h.do("costs");
  expect(last(h.output).costs.month.amount).toBe("0.10");
  h.do("get-cost-estimate");
  expect(h.output.join("\n")).toContain("Hostnames on the zone: 101");
});

test("a fallback origin changed or cleared outside Monk is put back", (t) => {
  const { api, zone } = setup(t);
  const f = t.entity(CloudflareCustomHostnameFallbackOrigin, FALLBACK);
  f.secret("cloudflare-api-token", "t");
  f.create();
  f.waitReady();
  expect(fallbackOrigins(api.state).get(zone.id)?.origin).toBe("proxy.example.com");
  setFallbackOrigin(api.state, zone.id, "elsewhere.example.com");
  f.update();
  expect(fallbackOrigins(api.state).get(zone.id)?.origin).toBe("proxy.example.com");
  fallbackOrigins(api.state).clear();
  f.update();
  expect(fallbackOrigins(api.state).get(zone.id)?.origin).toBe("proxy.example.com");
  const before = api.state.changes.length;
  f.update();
  expect(api.state.changes.length).toBe(before);
});

test("a fallback origin is cleared on delete, and one already cleared counts as deleted", (t) => {
  const { api, zone } = setup(t);
  const f = t.entity(CloudflareCustomHostnameFallbackOrigin, FALLBACK);
  f.secret("cloudflare-api-token", "t");
  f.create();
  f.waitDeleted();
  expect(fallbackOrigins(api.state).has(zone.id)).toBe(false);

  const g = t.entity(CloudflareCustomHostnameFallbackOrigin, FALLBACK);
  g.secret("cloudflare-api-token", "t");
  g.create();
  fallbackOrigins(api.state).clear();
  g.delete();
  expect(g.output.join("\n")).toContain("already cleared");
});

test("deleting a fallback origin waits while Cloudflare clears it", (t) => {
  const { api, zone } = setup(t);
  const f = t.entity(CloudflareCustomHostnameFallbackOrigin, FALLBACK);
  f.secret("cloudflare-api-token", "t");
  f.create();
  // Cloudflare keeps it as pending_deletion for a moment.
  let pending = 2;
  t.http.use(`GET ${API}/zones/:zone/custom_hostnames/fallback_origin`, (req, next) => {
    if (fallbackOrigins(api.state).has(zone.id) || pending <= 0) return next();
    pending--;
    return json(200, { success: true, errors: [], messages: [], result: { origin: "proxy.example.com", status: "pending_deletion" } });
  });
  f.delete();
  expect(() => f.checkDeleted()).toThrow();
  f.waitDeleted(5);
  expect(f.state.origin).toBeFalsy();
}, { explore: false });

test("a fallback origin on a zone the token can't see fails clearly", (t) => {
  t.use(cloudflare);
  const f = t.entity(CloudflareCustomHostnameFallbackOrigin, FALLBACK);
  f.secret("cloudflare-api-token", "t");
  expect(() => f.create()).toThrow(/No Cloudflare zone example\.com/);
});

let hostnameApi: any;
adoptionContract("a custom hostname", {
  entity: CloudflareCustomHostname,
  definition: { ...DEF, "permitted-secrets": { "cloudflare-api-token": true } } as CloudflareCustomHostnameDefinition,
  setup: (t) => {
    hostnameApi = t.use(cloudflare);
    addZone(hostnameApi.state, "example.com");
    t.secret("cloudflare-api-token", "t");
  },
  foreign: (_t) => {
    const zone = [...hostnameApi.state.zones.values()][0];
    addCustomHostname(hostnameApi.state, zone.id, "shop.customer.test");
  },
  exists: (_t) => hostnames(hostnameApi).some((h) => h.hostname === "shop.customer.test"),
  writes: (_t) => hostnameApi.state.changes.length,
  loseCreate: (_t) => hostnameApi.fault("POST /zones/:zone/custom_hostnames", "lost", { times: 1 }),
});

let fallbackApi: any;
adoptionContract("a fallback origin", {
  entity: CloudflareCustomHostnameFallbackOrigin,
  definition: { ...FALLBACK, "permitted-secrets": { "cloudflare-api-token": true } } as CloudflareCustomHostnameFallbackOriginDefinition,
  setup: (t) => {
    fallbackApi = t.use(cloudflare);
    addZone(fallbackApi.state, "example.com");
    t.secret("cloudflare-api-token", "t");
  },
  // Any fallback origin already set is someone else's, even the same one.
  foreign: (_t) => {
    const zone = [...fallbackApi.state.zones.values()][0];
    setFallbackOrigin(fallbackApi.state, zone.id, "proxy.example.com");
  },
  exists: (_t) => fallbackOrigins(fallbackApi.state).size > 0,
  writes: (_t) => fallbackApi.state.changes.length,
  loseCreate: (_t) => fallbackApi.fault("PUT /zones/:zone/custom_hostnames/fallback_origin", "lost", { times: 1 }),
});
