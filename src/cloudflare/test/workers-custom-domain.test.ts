// Tests for cloudflare-workers-custom-domain, run by `monk entity test src/cloudflare`.
// The recorded test runs against the real API once (see test/recorded.ts),
// on the test zone, with a Worker script it reserves for the domain.
import { test, expect, Test } from "monk/test";
import { adoptionContract } from "../../monkec/test/adoption.ts";
import { CloudflareWorkersCustomDomain, CloudflareWorkersCustomDomainDefinition } from "../workers-custom-domain.ts";
import { CloudflareWorkersScript } from "../workers-script.ts";
import { cloudflare, addZone } from "./fake-cloudflare.ts";
import { domains, addDomain, addScript } from "./fake/workers.ts";
import { API, live, testZone, testAccount, token, rememberCreated } from "./recorded.ts";

const RECORDED = "recorded: a Workers custom domain is attached, moved, read and detached";
const SCRIPT = "monk-test-workers-custom-domain";

function recordedDef(t: Test): CloudflareWorkersCustomDomainDefinition {
  return { account_id: testAccount(t), zone_name: testZone(t), hostname: `monk-test-workers.${testZone(t)}`, service: SCRIPT };
}

test(RECORDED, (t) => {
  live(t);
  rememberCreated(t, "PUT /accounts/:account/workers/domains", "GET /accounts/:account/workers/domains");
  const w = t.entity(CloudflareWorkersScript, { account_id: testAccount(t), name: SCRIPT });
  token(t, w);
  w.create();

  const def = recordedDef(t);
  const d = t.entity(CloudflareWorkersCustomDomain, def);
  token(t, d);
  d.create();
  d.waitReady(10);
  expect(d.state.existing).toBe(false);
  // A retried attach takes the next recorded answer, so values read back are checked on plain runs only.
  if (!t.exploring) expect(d.state.hostname).toBe(`monk-test-workers.${testZone(t)}`);
  expect(d.state.zone_id).toBeTruthy();

  // Nothing to change: nothing is sent.
  const puts = () => t.http.requests().filter((q) => q.startsWith("PUT ")).length;
  const before = puts();
  d.update();
  if (!t.exploring) expect(puts()).toBe(before);

  // Another hostname: attached, and the old one detached.
  d.redefine({ ...def, hostname: `monk-test-workers-2.${testZone(t)}` });
  d.update();
  if (!t.exploring) expect(d.state.hostname).toBe(`monk-test-workers-2.${testZone(t)}`);

  d.do("get-info");
  expect(d.output.join("\n")).toContain(SCRIPT);

  d.waitDeleted();
  expect(d.state.id).toBeFalsy();
  w.waitDeleted();
});

test("a Workers custom domain whose attach answer was lost is found again", (t) => {
  live(t, RECORDED);
  rememberCreated(t, "PUT /accounts/:account/workers/domains", "GET /accounts/:account/workers/domains");
  const d = t.entity(CloudflareWorkersCustomDomain, recordedDef(t));
  token(t, d);
  t.fault(`PUT ${API}/accounts/:account/workers/domains`, "lost", { times: 1 });
  d.create();
  expect(d.state.id).toBeTruthy();
  expect(d.state.existing).toBe(false);
}, { explore: false });

// The fake API, for what a recording can't show.

const DEF: CloudflareWorkersCustomDomainDefinition = { hostname: "api.example.com", service: "my-worker" };

function setup(t: Test) {
  const api = t.use(cloudflare);
  const zone = addZone(api.state, "example.com");
  addScript(api.state, "my-worker");
  addScript(api.state, "other-worker");
  const d = t.entity(CloudflareWorkersCustomDomain, DEF);
  d.secret("cloudflare-api-token", "t");
  return { api, zone, d };
}

test("a Workers custom domain is attached in the hostname's zone", (t) => {
  const { api, zone, d } = setup(t);
  d.create();
  d.waitReady();
  const live = domains(api.state).get(d.state.id ?? "");
  expect(live?.service).toBe("my-worker");
  expect(live?.environment).toBe("production");
  expect(d.state.zone_id).toBe(zone.id);
  expect(d.state.service).toBe("my-worker");
});

test("a Workers custom domain re-pointed outside Monk is put back, and a detached one attached again", (t) => {
  const { api, d } = setup(t);
  d.create();
  const live = domains(api.state).get(d.state.id ?? "");
  if (live) live.service = "other-worker";
  d.update();
  expect(domains(api.state).get(d.state.id ?? "")?.service).toBe("my-worker");

  domains(api.state).clear();
  d.update();
  expect(domains(api.state).size).toBe(1);
  expect([...domains(api.state).values()][0].hostname).toBe("api.example.com");
});

test("a Workers custom domain given another Worker serves that one", (t) => {
  const { api, d } = setup(t);
  d.create();
  d.redefine({ ...DEF, service: "other-worker" });
  d.update();
  expect(domains(api.state).get(d.state.id ?? "")?.service).toBe("other-worker");
  expect(domains(api.state).size).toBe(1);
});

test("a Workers custom domain listing that fails is not taken for no domain", (t) => {
  const { api, d } = setup(t);
  api.fault("GET /accounts/:account/workers/domains", 403, { times: 10 });
  expect(() => d.create()).toThrow();
  expect(domains(api.state).size).toBe(0);
});

test("a Workers custom domain that is already gone counts as deleted", (t) => {
  const { api, d } = setup(t);
  d.create();
  domains(api.state).clear();
  d.delete();
  expect(d.output.join("\n")).toContain("already gone");
  expect(d.state.id).toBeFalsy();
});

let contractApi: any;
adoptionContract("a Workers custom domain", {
  entity: CloudflareWorkersCustomDomain,
  definition: { ...DEF, "permitted-secrets": { "cloudflare-api-token": true } } as CloudflareWorkersCustomDomainDefinition,
  setup: (t) => {
    contractApi = t.use(cloudflare);
    addZone(contractApi.state, "example.com");
    addScript(contractApi.state, "my-worker");
    t.secret("cloudflare-api-token", "t");
  },
  foreign: (_t) => {
    const zone = [...contractApi.state.zones.values()][0];
    addScript(contractApi.state, "someone-elses-worker");
    addDomain(contractApi.state, { hostname: "api.example.com", service: "someone-elses-worker", environment: "production", zone_id: zone.id, zone_name: zone.name });
  },
  exists: (_t) => [...domains(contractApi.state).values()].some((d) => d.hostname === "api.example.com"),
  writes: (_t) => contractApi.state.changes.length,
  loseCreate: (_t) => contractApi.fault("PUT /accounts/:account/workers/domains", "lost", { times: 1 }),
});
