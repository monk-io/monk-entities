// Tests for cloudflare-tunnel-application, run by `monk entity test src/cloudflare`.
//
// The recorded test runs against the real Cloudflare API once and is
// replayed from test/recordings/ after that; see test/recorded.ts for how to
// record it again (a token with Cloudflare Tunnel:Edit on the account and
// DNS:Edit on the test zone).
import { test, expect, Test, withJson } from "monk/test";
import { adoptionContract } from "../../monkec/test/adoption.ts";
import { CloudflareTunnel } from "../tunnel.ts";
import { CloudflareTunnelApplication, CloudflareTunnelApplicationDefinition } from "../tunnel-application.ts";
import { cloudflare, addZone } from "./fake-cloudflare.ts";
import { records, addRecord } from "./fake/dns.ts";
import { tunnels, addTunnel, FakeTunnel } from "./fake/tunnels.ts";
import { API, live, testZone, testAccount, token, rememberCreated } from "./recorded.ts";

const RECORDED = "recorded: a tunnel application is published, changed, read and taken down";

const changes = (t: Test) => t.http.requests().filter((q) => /^(POST|PUT|PATCH|DELETE) /.test(q)).length;

test(RECORDED, (t) => {
  live(t);
  rememberCreated(t, "POST /zones/:zone/dns_records", "GET /zones/:zone/dns_records");
  rememberCreated(t, "POST /accounts/:account/cfd_tunnel", "GET /accounts/:account/cfd_tunnel");
  const account = testAccount(t);
  const zone = testZone(t);
  const tun = t.entity(CloudflareTunnel, { account_id: account, name: "monk-test-tunnel-app", token_secret_ref: "monk-test-tunnel-app-token" });
  token(t, tun);
  tun.create();
  const tunnelId = tun.state.id ?? "";

  // Someone else's rule on the same tunnel, which the application must keep.
  const other = t.entity(CloudflareTunnelApplication, {
    account_id: account,
    tunnel_id: tunnelId,
    hostname: `monk-test-tunnel-app-other.${zone}`,
    service: "http://localhost:8002",
  });
  token(t, other);
  other.create();

  const def: CloudflareTunnelApplicationDefinition = {
    account_id: account,
    tunnel_id: tunnelId,
    zone_name: zone,
    hostname: "monk-test-tunnel-app",
    service: "http://localhost:8001",
  };
  const app = t.entity(CloudflareTunnelApplication, def);
  token(t, app);
  app.create();
  app.waitReady(5);
  expect(app.state.existing).toBe(false);
  expect(app.state.dns_record_existing).toBe(false);
  expect(app.state.hostname).toBe(`monk-test-tunnel-app.${zone}`);
  expect(app.state.dns_record_id).toBeTruthy();

  // Nothing to change: nothing is sent.
  const before = changes(t);
  app.update();
  if (!t.exploring) expect(changes(t)).toBe(before);

  app.redefine({ ...def, service: "http://localhost:8003", origin_request: { noTLSVerify: true } });
  app.update();

  app.do("get-info");
  const info = app.output.join("\n");
  if (!t.exploring) expect(info).toContain("http://localhost:8003");
  expect(info).toContain("monk.io/owner=");

  app.waitDeleted();
  expect(app.state.dns_record_id).toBeFalsy();
  // The other application's rule is still there.
  other.waitReady(2);

  other.waitDeleted();
  tun.waitDeleted();
});

test("a tunnel application's CNAME whose create answer was lost is found again and not duplicated", (t) => {
  live(t, RECORDED);
  rememberCreated(t, "POST /zones/:zone/dns_records", "GET /zones/:zone/dns_records");
  rememberCreated(t, "POST /accounts/:account/cfd_tunnel", "GET /accounts/:account/cfd_tunnel");
  const account = testAccount(t);
  const zone = testZone(t);
  const tun = t.entity(CloudflareTunnel, { account_id: account, name: "monk-test-tunnel-app", token_secret_ref: "monk-test-tunnel-app-token" });
  token(t, tun);
  tun.create();
  const other = t.entity(CloudflareTunnelApplication, {
    account_id: account,
    tunnel_id: tun.state.id ?? "",
    hostname: `monk-test-tunnel-app-other.${zone}`,
    service: "http://localhost:8002",
  });
  token(t, other);
  other.create();
  const app = t.entity(CloudflareTunnelApplication, {
    account_id: account,
    tunnel_id: tun.state.id ?? "",
    zone_name: zone,
    hostname: "monk-test-tunnel-app",
    service: "http://localhost:8001",
  });
  token(t, app);
  t.fault(`POST ${API}/zones/:zone/dns_records`, "lost", { times: 1 });
  app.create();
  expect(app.state.dns_record_id).toBeTruthy();
  expect(app.state.dns_record_existing).toBe(false);
  expect(t.http.requests().filter((q) => q.startsWith("POST ") && q.includes("dns_records")).length).toBe(1);
}, { explore: false });

// The fake API, for what a recording can't show.

function setup(t: Test) {
  const api = t.use(cloudflare);
  const zone = addZone(api.state, "example.com");
  const tun = addTunnel(api.state, "web", {
    config: {
      ingress: [{ hostname: "other.example.com", service: "http://other:80" }, { service: "http_status:404" }],
      "warp-routing": { enabled: true },
    },
  });
  return { api, zone, tun };
}

function def(tun: FakeTunnel): CloudflareTunnelApplicationDefinition {
  return { tunnel_id: tun.id, zone_name: "example.com", hostname: "app", service: "http://app:8080" };
}

function make(t: Test, d: CloudflareTunnelApplicationDefinition) {
  const a = t.entity(CloudflareTunnelApplication, d);
  a.secret("cloudflare-api-token", "t");
  return a;
}

const hosts = (tun: FakeTunnel) => (tun.config?.ingress ?? []).map((r) => r.hostname ?? "*");

test("a tunnel application adds its rule before the catch-all and keeps the tunnel's other rules and settings", (t) => {
  const { api, tun } = setup(t);
  const a = make(t, def(tun));
  a.create();
  a.waitReady();
  expect(hosts(tun)).toEqual(["other.example.com", "app.example.com", "*"]);
  expect(JSON.stringify(tun.config?.["warp-routing"])).toBe(`{"enabled":true}`);
  const rec = records(api.state).get(a.state.dns_record_id ?? "");
  expect(rec?.type).toBe("CNAME");
  expect(rec?.content).toBe(`${tun.id}.cfargotunnel.com`);
  expect(rec?.proxied).toBe(true);
  expect(rec?.comment).toMatch(/^monk\.io\/owner=\S+$/);

  a.delete();
  expect(hosts(tun)).toEqual(["other.example.com", "*"]);
  expect(JSON.stringify(tun.config?.["warp-routing"])).toBe(`{"enabled":true}`);
  expect(records(api.state).size).toBe(0);
});

test("a tunnel application on a tunnel with no configuration adds a catch-all after its rule", (t) => {
  const { tun } = setup(t);
  tun.config = null;
  const a = make(t, { ...def(tun), catch_all_service: "http_status:503" });
  a.create();
  const want: unknown[] = [{ hostname: "app.example.com", service: "http://app:8080" }, { service: "http_status:503" }];
  expect(JSON.stringify(tun.config?.ingress)).toBe(JSON.stringify(want));
});

test("a tunnel application's rule and record changed or removed outside Monk are put back", (t) => {
  const { api, tun } = setup(t);
  const a = make(t, def(tun));
  a.create();
  const rule = tun.config?.ingress?.find((r) => r.hostname === "app.example.com");
  if (rule) rule.service = "http://elsewhere:1";
  const rec = records(api.state).get(a.state.dns_record_id ?? "");
  if (rec) rec.proxied = false;
  a.update();
  const service: string | undefined = (tun.config?.ingress ?? []).find((r) => r.hostname === "app.example.com")?.service;
  expect(service).toBe("http://app:8080");
  expect(records(api.state).get(a.state.dns_record_id ?? "")?.proxied).toBe(true);

  if (tun.config) tun.config.ingress = (tun.config.ingress ?? []).filter((r) => r.hostname !== "app.example.com");
  records(api.state).clear();
  a.update();
  expect(hosts(tun)).toEqual(["other.example.com", "app.example.com", "*"]);
  expect(records(api.state).size).toBe(1);
});

test("a tunnel application moved to another hostname takes its old rule and record away", (t) => {
  const { api, tun } = setup(t);
  const a = make(t, def(tun));
  a.create();
  a.redefine({ ...def(tun), hostname: "app2" });
  a.update();
  expect(hosts(tun)).toEqual(["other.example.com", "app2.example.com", "*"]);
  const all = [...records(api.state).values()];
  expect(all.length).toBe(1);
  expect(all[0].name).toBe("app2.example.com");
});

test("a tunnel application moved to another tunnel takes its rule off the old one", (t) => {
  const { api, tun } = setup(t);
  const tun2 = addTunnel(api.state, "web2");
  const a = make(t, def(tun));
  a.create();
  a.redefine({ ...def(tun2) });
  a.update();
  expect(hosts(tun)).toEqual(["other.example.com", "*"]);
  expect(hosts(tun2)).toEqual(["app.example.com", "*"]);
  const all = [...records(api.state).values()];
  expect(all.length).toBe(1);
  expect(all[0].content).toBe(`${tun2.id}.cfargotunnel.com`);
});

test("a tunnel application without a zone makes no DNS record", (t) => {
  const { api, tun } = setup(t);
  const a = make(t, { tunnel_id: tun.id, hostname: "app.example.com", service: "http://app:8080" });
  a.create();
  a.waitReady();
  expect(hosts(tun)).toEqual(["other.example.com", "app.example.com", "*"]);
  expect(records(api.state).size).toBe(0);
});

test("a rule for the hostname that someone else put on the tunnel is refused", (t) => {
  const { tun } = setup(t);
  const a = make(t, { ...def(tun), hostname: "other" });
  expect(() => a.create()).toThrow(/adopt: true/);
  expect(tun.config?.ingress?.[0].service).toBe("http://other:80");
});

test("an empty tunnel_id fails the create clearly", (t) => {
  const { tun } = setup(t);
  const a = make(t, { ...def(tun), tunnel_id: "" });
  expect(() => a.create()).toThrow(/tunnel_id is empty/);
});

test("a tunnel application whose DNS listing fails doesn't take it for no record", (t) => {
  const { api, tun } = setup(t);
  const a = make(t, def(tun));
  api.fault("GET /zones/:zone/dns_records", 403, { times: 10 });
  expect(() => a.create()).toThrow();
  expect(records(api.state).size).toBe(0);
});

test("a tunnel application whose tunnel is gone still finishes deleting", (t) => {
  const { api, tun } = setup(t);
  const a = make(t, def(tun));
  a.create();
  tunnels(api.state).clear();
  records(api.state).clear();
  a.delete();
  expect(a.state.dns_record_id).toBeFalsy();
});

test("a tunnel application's CNAME made before it marked its records stays its own", (t) => {
  const { api, tun } = setup(t);
  const a = make(t, def(tun));
  a.create();
  // As entities before Monk 4 left it: in state, but with no marker.
  const rec = records(api.state).get(a.state.dns_record_id ?? "");
  if (rec) rec.comment = null;
  a.create();
  expect(a.state.existing).toBe(false);
  expect(a.state.dns_record_existing).toBe(false);
  expect(records(api.state).size).toBe(1);
  expect(records(api.state).get(a.state.dns_record_id ?? "")?.comment).toMatch(/monk\.io\/owner=/);
});

// Two writers of one tunnel's ingress list. Cloudflare has no precondition
// on the PUT, so these stand in another writer at the moments that matter.

const CONFIG = `${API}/accounts/:account/cfd_tunnel/:id/configurations`;

test("a writer that read before our write and wrote after it doesn't make our rule disappear", (t) => {
  const { tun } = setup(t);
  const a = make(t, def(tun));
  // Right after our first write, another writer that read the list before it
  // writes what it read plus its own rule, dropping ours.
  let raced = false;
  t.http.use(`PUT ${CONFIG}`, (req, next) => {
    const before = JSON.parse(JSON.stringify(tun.config));
    const resp = next();
    if (!raced && resp.status === 200) {
      raced = true;
      const ingress = [...(before?.ingress ?? [])];
      ingress.splice(ingress.length - 1, 0, { hostname: "b.example.com", service: "http://b:80" });
      tun.config = { ...before, ingress };
      tun.version++;
    }
    return resp;
  });
  a.create();
  expect(hosts(tun)).toEqual(["other.example.com", "b.example.com", "app.example.com", "*"]);
  if (!t.exploring) expect(a.output.join("\n")).toContain("Another writer overwrote our change");
  a.waitReady();
});

test("a rule another application wrote between our read and our write is put back by that application", (t) => {
  const { api, tun } = setup(t);
  const b = make(t, { tunnel_id: tun.id, hostname: "b.example.com", service: "http://b:80" });
  b.create();
  expect(hosts(tun)).toEqual(["other.example.com", "b.example.com", "*"]);

  // a read the list before b wrote it: its reads show the list without b's
  // rule, at the version before, until its write lands and drops b's rule.
  const a = make(t, def(tun));
  let stale = true;
  t.http.use(`GET ${CONFIG}`, (req, next) =>
    withJson(next(), (body) => {
      if (!stale || !body?.result?.config) return;
      body.result.config.ingress = body.result.config.ingress.filter((r: any) => r.hostname !== "b.example.com");
      body.result.version -= 1;
    })
  );
  t.http.use(`PUT ${CONFIG}`, (req, next) => {
    const resp = next();
    if (resp.status === 200) stale = false;
    return resp;
  });
  a.create();
  stale = false;
  expect(hosts(tun)).toEqual(["other.example.com", "app.example.com", "*"]);
  if (!t.exploring) expect(a.output.join("\n")).toContain("written by someone else between our read and our write");

  // b notices its rule is gone and puts it back, keeping a's.
  b.waitReady();
  expect(hosts(tun)).toEqual(["other.example.com", "app.example.com", "b.example.com", "*"]);
  a.waitReady();
  expect(api.state.changes.filter((c: string) => c.startsWith("PUT cfd_tunnel_config")).length).toBeGreaterThan(2);
});

test("a rule removed while a stale writer puts it back is removed again", (t) => {
  const { tun } = setup(t);
  const a = make(t, def(tun));
  a.create();
  let raced = false;
  t.http.use(`PUT ${CONFIG}`, (req, next) => {
    const before = JSON.parse(JSON.stringify(tun.config));
    const resp = next();
    if (!raced && resp.status === 200) {
      raced = true;
      tun.config = before;
      tun.version++;
    }
    return resp;
  });
  a.delete();
  expect(hosts(tun)).toEqual(["other.example.com", "*"]);
});

test("a writer that keeps overwriting our rule fails the step, saying so", (t) => {
  const { tun } = setup(t);
  const a = make(t, def(tun));
  t.http.use(`PUT ${CONFIG}`, (req, next) => {
    const before = JSON.parse(JSON.stringify(tun.config));
    const resp = next();
    tun.config = before;
    tun.version++;
    return resp;
  });
  expect(() => a.create()).toThrow(/other writers kept overwriting/);
  expect(hosts(tun)).toEqual(["other.example.com", "*"]);
}, { explore: false });

test("the configuration is written once per read: a failed write is not resent with what was read before", (t) => {
  const { tun } = setup(t);
  const a = make(t, def(tun));
  t.fault(`PUT ${CONFIG}`, 503, { times: 1 });
  a.create();
  expect(hosts(tun)).toEqual(["other.example.com", "app.example.com", "*"]);
  const reqs = t.http.requests().filter((r) => r.includes("/configurations"));
  const firstPut = reqs.findIndex((r) => r.startsWith("PUT "));
  expect(reqs[firstPut + 1].startsWith("GET ")).toBe(true);
}, { explore: false });

let contractApi: any;
let contractTunnel: FakeTunnel;
adoptionContract("a tunnel application (ingress rule and CNAME)", {
  entity: CloudflareTunnelApplication,
  // The contract makes its own instances; they read the token as a global secret.
  definition: {
    tunnel_id: "00000000-0000-4000-8000-0000000000ff",
    zone_name: "example.com",
    hostname: "app",
    service: "http://app:8080",
    "permitted-secrets": { "cloudflare-api-token": true },
  } as CloudflareTunnelApplicationDefinition,
  setup: (t) => {
    contractApi = t.use(cloudflare);
    addZone(contractApi.state, "example.com");
    contractTunnel = addTunnel(contractApi.state, "web", { id: "00000000-0000-4000-8000-0000000000ff", config: { ingress: [{ service: "http_status:404" }] } });
    t.secret("cloudflare-api-token", "t");
  },
  foreign: (_t) => {
    const zone = [...contractApi.state.zones.values()][0];
    contractTunnel.config = { ingress: [{ hostname: "app.example.com", service: "http://by-hand:80" }, { service: "http_status:404" }] };
    addRecord(contractApi.state, zone.id, { type: "CNAME", name: "app.example.com", content: `${contractTunnel.id}.cfargotunnel.com`, comment: "made by hand" });
  },
  exists: (_t) =>
    !!contractTunnel.config?.ingress?.some((r) => r.hostname === "app.example.com") &&
    [...records(contractApi.state).values()].some((r) => r.name === "app.example.com"),
  writes: (_t) => contractApi.state.changes.length,
  loseCreate: (_t) => contractApi.fault("POST /zones/:zone/dns_records", "lost", { times: 1 }),
});
