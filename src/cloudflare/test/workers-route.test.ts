// Tests for cloudflare-workers-route, run by `monk entity test src/cloudflare`.
// The recorded test runs against the real API once (see test/recorded.ts),
// on the test zone, with a Worker script it reserves for the route.
import { test, expect, Test } from "monk/test";
import { adoptionContract } from "../../monkec/test/adoption.ts";
import { CloudflareWorkersRoute, CloudflareWorkersRouteDefinition } from "../workers-route.ts";
import { CloudflareWorkersScript } from "../workers-script.ts";
import { cloudflare, addZone } from "./fake-cloudflare.ts";
import { workersRoutes, addWorkersRoute, addScript } from "./fake/workers.ts";
import { API, live, testZone, testAccount, token, rememberCreated } from "./recorded.ts";

const RECORDED = "recorded: a Workers route is created, changed, read and deleted";
const SCRIPT = "monk-test-workers-route";

function recordedDef(t: Test): CloudflareWorkersRouteDefinition {
  return { account_id: testAccount(t), zone_name: testZone(t), route_pattern: `${SCRIPT}.${testZone(t)}/*`, script_name: SCRIPT };
}

test(RECORDED, (t) => {
  live(t);
  rememberCreated(t, "POST /zones/:zone/workers/routes", "GET /zones/:zone/workers/routes");
  const w = t.entity(CloudflareWorkersScript, { account_id: testAccount(t), name: SCRIPT });
  token(t, w);
  w.create();

  const def = recordedDef(t);
  const r = t.entity(CloudflareWorkersRoute, def);
  token(t, r);
  r.create();
  r.waitReady(5);
  expect(r.state.existing).toBe(false);
  expect(r.state.id).toBeTruthy();
  expect(r.state.zone_id).toBeTruthy();

  // Nothing to change: nothing is sent.
  const puts = () => t.http.requests().filter((q) => q.startsWith("PUT ")).length;
  const before = puts();
  r.update();
  if (!t.exploring) expect(puts()).toBe(before);

  r.redefine({ ...def, route_pattern: `${SCRIPT}.${testZone(t)}/api/*` });
  r.update();
  if (!t.exploring) expect(r.state.pattern).toBe(`${SCRIPT}.${testZone(t)}/api/*`);

  r.do("get-info");
  expect(r.output.join("\n")).toContain(SCRIPT);

  r.waitDeleted();
  expect(r.state.id).toBeFalsy();
  w.waitDeleted();
});

test("a Workers route whose create answer was lost is found again and not duplicated", (t) => {
  live(t, RECORDED);
  rememberCreated(t, "POST /zones/:zone/workers/routes", "GET /zones/:zone/workers/routes");
  const r = t.entity(CloudflareWorkersRoute, recordedDef(t));
  token(t, r);
  t.fault(`POST ${API}/zones/:zone/workers/routes`, "lost", { times: 1 });
  r.create();
  expect(r.state.id).toBeTruthy();
  expect(r.state.existing).toBe(false);
  expect(t.http.requests().filter((q) => q.startsWith("POST ")).length).toBe(1);
}, { explore: false });

// The fake API, for what a recording can't show.

const DEF: CloudflareWorkersRouteDefinition = { zone_name: "example.com", route_pattern: "example.com/api/*", script_name: "my-worker" };

function setup(t: Test) {
  const api = t.use(cloudflare);
  const zone = addZone(api.state, "example.com");
  addScript(api.state, "my-worker");
  addScript(api.state, "other-worker");
  const r = t.entity(CloudflareWorkersRoute, DEF);
  r.secret("cloudflare-api-token", "t");
  return { api, zone, r };
}

test("a Workers route pointed elsewhere outside Monk is put back, and a deleted one made again", (t) => {
  const { api, r } = setup(t);
  r.create();
  const live = workersRoutes(api.state).get(r.state.id ?? "");
  if (live) live.script = "other-worker";
  r.update();
  expect(workersRoutes(api.state).get(r.state.id ?? "")?.script).toBe("my-worker");

  workersRoutes(api.state).clear();
  r.update();
  expect(workersRoutes(api.state).size).toBe(1);
  expect([...workersRoutes(api.state).values()][0].pattern).toBe("example.com/api/*");
});

test("a Workers route moved to another zone is made there and removed from the old one", (t) => {
  const { api, r } = setup(t);
  const other = addZone(api.state, "example.org");
  r.create();
  r.redefine({ ...DEF, zone_name: "example.org", route_pattern: "example.org/api/*" });
  r.update();
  const all = [...workersRoutes(api.state).values()];
  expect(all.length).toBe(1);
  expect(all[0].zone_id).toBe(other.id);
});

test("a Workers route found again with the entity's ID in state stays the entity's", (t) => {
  const { api, zone, r } = setup(t);
  r.create();
  // Run again, as after a step that failed partway: the route has no marker, the state knows it.
  r.create();
  expect(r.state.existing).toBe(false);
  expect(r.state.zone_id).toBe(zone.id);
  expect(workersRoutes(api.state).size).toBe(1);
});

test("a Workers route listing that fails is not taken for no route", (t) => {
  const { api, r } = setup(t);
  api.fault("GET /zones/:zone/workers/routes", 403, { times: 10 });
  expect(() => r.create()).toThrow();
  expect(workersRoutes(api.state).size).toBe(0);
});

test("a Workers route that is already gone counts as deleted", (t) => {
  const { api, r } = setup(t);
  r.create();
  workersRoutes(api.state).clear();
  r.delete();
  expect(r.output.join("\n")).toContain("already gone");
  expect(r.state.id).toBeFalsy();
});

let contractApi: any;
adoptionContract("a Workers route", {
  entity: CloudflareWorkersRoute,
  definition: { ...DEF, "permitted-secrets": { "cloudflare-api-token": true } } as CloudflareWorkersRouteDefinition,
  setup: (t) => {
    contractApi = t.use(cloudflare);
    addZone(contractApi.state, "example.com");
    addScript(contractApi.state, "my-worker");
    t.secret("cloudflare-api-token", "t");
  },
  foreign: (_t) => {
    const zone = [...contractApi.state.zones.values()][0];
    addWorkersRoute(contractApi.state, zone.id, "example.com/api/*", "someone-elses-worker");
  },
  exists: (_t) => [...workersRoutes(contractApi.state).values()].some((r) => r.pattern === "example.com/api/*"),
  writes: (_t) => contractApi.state.changes.length,
  loseCreate: (_t) => contractApi.fault("POST /zones/:zone/workers/routes", "lost", { times: 1 }),
});
