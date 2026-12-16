// Tests for cloudflare-tunnel, run by `monk entity test src/cloudflare`.
//
// The recorded test runs against the real Cloudflare API once and is
// replayed from test/recordings/ after that; see test/recorded.ts for how to
// record it again (a token with Cloudflare Tunnel:Edit on the account).
// scrub-recordings.py replaces the tunnel tokens the recording holds.
import { test, expect, Test } from "monk/test";
import { adoptionContract } from "../../monkec/test/adoption.ts";
import { CloudflareTunnel, CloudflareTunnelDefinition } from "../tunnel.ts";
import { cloudflare } from "./fake-cloudflare.ts";
import { tunnels, addTunnel, tokenOf } from "./fake/tunnels.ts";
import { API, live, testAccount, token, rememberCreated } from "./recorded.ts";

const RECORDED = "recorded: a tunnel is created, renamed, read and deleted";

function recordedDef(t: Test): CloudflareTunnelDefinition {
  return { account_id: testAccount(t), name: "monk-test-tunnel", token_secret_ref: "monk-test-tunnel-token" };
}

const changes = (t: Test) => t.http.requests().filter((q) => /^(POST|PUT|PATCH|DELETE) /.test(q)).length;

test(RECORDED, (t) => {
  live(t);
  rememberCreated(t, "POST /accounts/:account/cfd_tunnel", "GET /accounts/:account/cfd_tunnel");
  const def = recordedDef(t);
  const r = t.entity(CloudflareTunnel, def);
  token(t, r);
  r.create();
  r.waitReady(5);
  expect(r.state.existing).toBe(false);
  expect(r.state.id).toBeTruthy();
  expect(r.state.tunnel_domain).toBe(`${r.state.id}.cfargotunnel.com`);
  expect(r.state.token_secret_ref).toBe("monk-test-tunnel-token");
  // The token goes to the secret only.
  expect(JSON.stringify(r.state)).not.toMatch(/token":"[^m]/);

  // Nothing to change: nothing is sent.
  const before = changes(t);
  r.update();
  if (!t.exploring) expect(changes(t)).toBe(before);

  r.redefine({ ...def, name: "monk-test-tunnel-renamed" });
  r.update();
  if (!t.exploring) expect(r.state.name).toBe("monk-test-tunnel-renamed");

  r.do("get-info");
  expect(r.output.join("\n")).toContain("monk.io/owner");

  r.waitDeleted();
  expect(r.state.id).toBeFalsy();
});

test("a tunnel whose create answer was lost is found again and not duplicated", (t) => {
  live(t, RECORDED);
  rememberCreated(t, "POST /accounts/:account/cfd_tunnel", "GET /accounts/:account/cfd_tunnel");
  const r = t.entity(CloudflareTunnel, recordedDef(t));
  token(t, r);
  t.fault(`POST ${API}/accounts/:account/cfd_tunnel`, "lost", { times: 1 });
  r.create();
  expect(r.state.id).toBeTruthy();
  expect(r.state.existing).toBe(false);
  expect(t.http.requests().filter((q) => q.startsWith("POST ")).length).toBe(1);
}, { explore: false });

// The fake API, for what a recording can't show.

const DEF: CloudflareTunnelDefinition = { name: "web" };

function setup(t: Test) {
  return t.use(cloudflare);
}

function make(t: Test, def: CloudflareTunnelDefinition = DEF) {
  const r = t.entity(CloudflareTunnel, def);
  r.secret("cloudflare-api-token", "t");
  return r;
}

test("a tunnel is created with Monk's owner marker in its metadata, its token in the secret only", (t) => {
  const api = setup(t);
  const r = make(t);
  r.create();
  r.waitReady();
  const live = tunnels(api.state).get(r.state.id ?? "");
  expect(live?.name).toBe("web");
  expect(live?.config_src).toBe("cloudflare");
  expect(String(live?.metadata["monk.io/owner"])).toMatch(/\S+/);
  expect(r.state.token_secret_ref).toBe("cloudflare-tunnel-token");
  expect(JSON.stringify(r.state)).not.toContain(tokenOf(r.state.id ?? ""));
  expect(r.state.account_id).toBe(api.state.accounts[0].id);
});

test("a tunnel deleted outside Monk is made again", (t) => {
  const api = setup(t);
  const r = make(t);
  r.create();
  const first = r.state.id ?? "";
  const live = tunnels(api.state).get(first);
  if (live) live.deleted_at = "2026-01-02T00:00:00Z";
  r.update();
  expect(r.state.id).not.toBe(first);
  expect(tunnels(api.state).get(r.state.id ?? "")?.deleted_at).toBe(null);
});

test("a tunnel renamed outside Monk is named back", (t) => {
  const api = setup(t);
  const r = make(t);
  r.create();
  const live = tunnels(api.state).get(r.state.id ?? "");
  if (live) live.name = "renamed";
  r.update();
  expect(tunnels(api.state).get(r.state.id ?? "")?.name).toBe("web");
});

test("a tunnel with connections has them removed before it is deleted", (t) => {
  const api = setup(t);
  const r = make(t);
  r.create();
  const live = tunnels(api.state).get(r.state.id ?? "");
  live?.connections.push({ id: "c-1" });
  r.waitDeleted();
  expect(live?.deleted_at).toBeTruthy();
  expect(r.state.id).toBeFalsy();
});

test("a deleted tunnel of the same name is not taken for the definition's", (t) => {
  const api = setup(t);
  addTunnel(api.state, "web", { deleted_at: "2026-01-02T00:00:00Z" });
  const r = make(t);
  r.create();
  expect(r.state.existing).toBe(false);
  expect([...tunnels(api.state).values()].filter((x) => !x.deleted_at).length).toBe(1);
});

test("a tunnel listing that fails is not taken for no tunnel", (t) => {
  const api = setup(t);
  const r = make(t);
  api.fault("GET /accounts/:account/cfd_tunnel", 403, { times: 10 });
  expect(() => r.create()).toThrow();
  expect(tunnels(api.state).size).toBe(0);
});

test("a tunnel token that can't be read fails the step, not quietly", (t) => {
  const api = setup(t);
  const r = make(t);
  api.fault("GET /accounts/:account/cfd_tunnel/:id/token", 403, { times: 10 });
  expect(() => r.create()).toThrow();
});

test("a tunnel that is already gone counts as deleted", (t) => {
  const api = setup(t);
  const r = make(t);
  r.create();
  tunnels(api.state).clear();
  r.delete();
  expect(r.output.join("\n")).toContain("already gone");
  expect(r.state.id).toBeFalsy();
});

test("a tunnel the entity made before it marked its tunnels stays its own", (t) => {
  const api = setup(t);
  const r = make(t);
  r.create();
  // As entities before Monk 4 left it: in state, but with no marker.
  const live = tunnels(api.state).get(r.state.id ?? "");
  if (live) live.metadata = {};
  r.create();
  expect(r.state.existing).toBe(false);
  expect([...tunnels(api.state).values()].length).toBe(1);
  expect(String(tunnels(api.state).get(r.state.id ?? "")?.metadata["monk.io/owner"])).toMatch(/\S+/);
});

let contractApi: any;
adoptionContract("a tunnel", {
  entity: CloudflareTunnel,
  // The contract makes its own instances; they read the token as a global secret.
  definition: { ...DEF, "permitted-secrets": { "cloudflare-api-token": true } } as CloudflareTunnelDefinition,
  setup: (t) => {
    contractApi = t.use(cloudflare);
    t.secret("cloudflare-api-token", "t");
  },
  foreign: (_t) => {
    addTunnel(contractApi.state, "web", { metadata: { note: "made by hand" } });
  },
  exists: (_t) => [...tunnels(contractApi.state).values()].some((x) => x.name === "web" && !x.deleted_at),
  writes: (_t) => contractApi.state.changes.length,
  loseCreate: (_t) => contractApi.fault("POST /accounts/:account/cfd_tunnel", "lost", { times: 1 }),
});
