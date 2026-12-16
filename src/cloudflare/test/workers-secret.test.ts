// Tests for cloudflare-workers-secret, run by `monk entity test src/cloudflare`.
// The recorded test runs against the real API once (see test/recorded.ts),
// with a Worker script it reserves for the secret.
import { test, expect, Test, json } from "monk/test";
import { adoptionContract } from "../../monkec/test/adoption.ts";
import { CloudflareWorkersSecret, CloudflareWorkersSecretDefinition } from "../workers-secret.ts";
import { CloudflareWorkersScript } from "../workers-script.ts";
import { cloudflare } from "./fake-cloudflare.ts";
import { scripts, addScript } from "./fake/workers.ts";
import { API, live, testAccount, token } from "./recorded.ts";

const RECORDED = "recorded: a Worker secret is set, changed, read and deleted";
const SCRIPT = "monk-test-workers-secret";

/**
 * A recording holds what Cloudflare answered, not what it holds: a lookup
 * retried after a fault would take a later answer (the secret after its
 * PUT). On replays, a secret lookup answers from the PUTs and DELETEs sent
 * so far (none at first: the test's script is new), as Cloudflare would.
 */
function secretsFollowWrites(t: Test): void {
  if (t.live) return;
  const set = new Set<string>();
  const base = `${API}/accounts/:account/workers/scripts/:name/secrets`;
  t.http.use(`PUT ${base}`, (req, next) => {
    const resp = next();
    set.add((req.json() as { name: string }).name);
    return resp;
  });
  t.http.use(`DELETE ${base}/:secret`, (req, next) => {
    const resp = next();
    set.delete(decodeURIComponent(req.params.secret));
    return resp;
  });
  t.http.use(`GET ${base}/:secret`, (req) => {
    const name = decodeURIComponent(req.params.secret);
    return set.has(name)
      ? json(200, { success: true, errors: [], messages: [], result: { name, type: "secret_text" } })
      : json(404, { success: false, errors: [{ code: 10056, message: `Binding '${name}' not found.` }], messages: [], result: null });
  });
}

test(RECORDED, (t) => {
  live(t);
  secretsFollowWrites(t);
  const w = t.entity(CloudflareWorkersScript, { account_id: testAccount(t), name: SCRIPT });
  token(t, w);
  w.create();

  const def: CloudflareWorkersSecretDefinition = { account_id: testAccount(t), script_name: SCRIPT, name: "MONK_TEST", value_secret: "monk-test-value" };
  const s = t.entity(CloudflareWorkersSecret, def);
  token(t, s);
  s.secret("monk-test-value", "monk entities test value");
  s.create();
  s.waitReady(5);
  expect(s.state.existing).toBe(false);
  expect(s.state.value_hash).toBeTruthy();
  expect(JSON.stringify(s.state)).not.toContain("monk entities test value");

  // Nothing to change: nothing is sent.
  const puts = () => t.http.requests().filter((q) => q.startsWith("PUT ")).length;
  const before = puts();
  s.update();
  if (!t.exploring) expect(puts()).toBe(before);

  // The Monk secret changed: the new value is sent.
  const hash = s.state.value_hash;
  s.secret("monk-test-value", "monk entities test value, changed");
  s.update();
  expect(s.state.value_hash).not.toBe(hash);

  s.do("get-info");
  expect(s.output.join("\n")).toContain("MONK_TEST");

  s.waitDeleted();
  expect(s.state.id).toBeFalsy();
  w.waitDeleted();
});

// The fake API, for what a recording can't show.

const DEF: CloudflareWorkersSecretDefinition = { script_name: "my-worker", name: "API_KEY", value_secret: "my-api-key" };

function setup(t: Test) {
  const api = t.use(cloudflare);
  addScript(api.state, "my-worker");
  const s = t.entity(CloudflareWorkersSecret, DEF);
  s.secret("cloudflare-api-token", "t");
  s.secret("my-api-key", "v1");
  return { api, s };
}

const value = (api: any) => scripts(api.state).get("my-worker")?.secrets.get("API_KEY");

test("a Worker secret is set from the Monk secret, and state never holds the value", (t) => {
  const { api, s } = setup(t);
  s.create();
  s.waitReady();
  expect(value(api)).toBe("v1");
  expect(JSON.stringify(s.state)).not.toContain("v1\"");
  expect(s.state.value_hash).toMatch(/^[0-9a-f]{64}$/);
});

test("a Worker secret is sent again when the Monk secret changes, and only then", (t) => {
  const { api, s } = setup(t);
  s.create();
  const before = api.state.changes.length;
  s.update();
  expect(api.state.changes.length).toBe(before);
  s.secret("my-api-key", "v2");
  s.update();
  expect(value(api)).toBe("v2");
});

test("a Worker secret removed outside Monk is set again", (t) => {
  const { api, s } = setup(t);
  s.create();
  scripts(api.state).get("my-worker")?.secrets.clear();
  s.update();
  expect(value(api)).toBe("v1");
});

test("a Worker secret renamed is set under the new name and the old one removed", (t) => {
  const { api, s } = setup(t);
  s.create();
  s.redefine({ ...DEF, name: "TOKEN" });
  s.update();
  const secrets = scripts(api.state).get("my-worker")?.secrets;
  expect([...(secrets?.keys() ?? [])]).toEqual(["TOKEN"]);
});

test("a Worker secret with no Monk secret to read fails clearly", (t) => {
  const { s } = setup(t);
  s.redefine({ ...DEF, value_secret: "missing" });
  expect(() => s.create()).toThrow(/Monk secret missing is not set/);
});

test("a Worker secret lookup that fails is not taken for no secret", (t) => {
  const { api, s } = setup(t);
  scripts(api.state).get("my-worker")?.secrets.set("API_KEY", "someone else's");
  api.fault("GET /accounts/:account/workers/scripts/:name/secrets/:secret", 403, { times: 10 });
  expect(() => s.create()).toThrow();
  expect(value(api)).toBe("someone else's");
});

test("a Worker secret whose script is gone counts as deleted", (t) => {
  const { api, s } = setup(t);
  s.create();
  scripts(api.state).clear();
  s.delete();
  expect(s.output.join("\n")).toContain("already gone");
  expect(s.state.id).toBeFalsy();
});

let contractApi: any;
adoptionContract("a Worker secret", {
  entity: CloudflareWorkersSecret,
  definition: { ...DEF, "permitted-secrets": { "cloudflare-api-token": true, "my-api-key": true } } as CloudflareWorkersSecretDefinition,
  setup: (t) => {
    contractApi = t.use(cloudflare);
    addScript(contractApi.state, "my-worker");
    t.secret("cloudflare-api-token", "t");
    t.secret("my-api-key", "v1");
  },
  foreign: (_t) => {
    scripts(contractApi.state).get("my-worker")?.secrets.set("API_KEY", "set by hand");
  },
  exists: (_t) => !!scripts(contractApi.state).get("my-worker")?.secrets.has("API_KEY"),
  writes: (_t) => contractApi.state.changes.length,
  loseCreate: (_t) => contractApi.fault("PUT /accounts/:account/workers/scripts/:name/secrets", "lost", { times: 1 }),
});
