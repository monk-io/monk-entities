// Tests for cloudflare-workers-script, run by `monk entity test src/cloudflare`.
// The recorded test runs against the real API once (see test/recorded.ts).
import { test, expect, Test } from "monk/test";
import { adoptionContract } from "../../monkec/test/adoption.ts";
import { CloudflareWorkersScript, CloudflareWorkersScriptDefinition } from "../workers-script.ts";
import { cloudflare } from "./fake-cloudflare.ts";
import { scripts, addScript, addNamespace, namespaces, usage } from "./fake/workers.ts";
import { addApplication, applications } from "./fake/containers.ts";
import { API, live, testAccount, token, rememberCreated } from "./recorded.ts";

const RECORDED = "recorded: a Worker script is reserved, read, not renamed and deleted";

function recordedDef(t: Test): CloudflareWorkersScriptDefinition {
  return { account_id: testAccount(t), name: "monk-test-workers-script", compatibility_date: "2025-04-01" };
}

test(RECORDED, (t) => {
  live(t);
  rememberCreated(t, "PUT /accounts/:account/workers/scripts/:name", "GET /accounts/:account/workers/scripts");
  const def = recordedDef(t);
  const w = t.entity(CloudflareWorkersScript, def);
  token(t, w);
  w.create();
  w.waitReady(5);
  expect(w.state.existing).toBe(false);
  expect(w.state.id).toBe("monk-test-workers-script");
  expect(w.state.url).toMatch(/^https:\/\/monk-test-workers-script\..+\.workers\.dev$/);

  // Nothing to change: nothing is sent.
  const writes = () => t.http.requests().filter((q) => q.startsWith("PUT ") || q.startsWith("DELETE ")).length;
  const before = writes();
  w.update();
  if (!t.exploring) expect(writes()).toBe(before);

  w.do("get-info");
  expect(w.output.join("\n")).toContain("monk.io/owner=");

  // Renamed: refused, and the script it has is still its own.
  w.redefine({ ...def, name: "monk-test-workers-script-2" });
  expect(() => w.update()).toThrow(/can't be renamed to monk-test-workers-script-2/);
  expect(w.state.id).toBe("monk-test-workers-script");
  w.redefine(def);

  w.waitDeleted();
  expect(w.state.id).toBeFalsy();
});

test("a Worker script whose upload answer was lost is found again and not duplicated", (t) => {
  live(t, RECORDED);
  rememberCreated(t, "PUT /accounts/:account/workers/scripts/:name", "GET /accounts/:account/workers/scripts");
  const w = t.entity(CloudflareWorkersScript, recordedDef(t));
  token(t, w);
  t.fault(`PUT ${API}/accounts/:account/workers/scripts/:name`, "lost", { times: 1 });
  w.create();
  expect(w.state.id).toBe("monk-test-workers-script");
  expect(w.state.existing).toBe(false);
}, { explore: false });

// Recorded against a real Worker with a lite nginx container: before
// recording, deploy monk-test-wd-containers with a container (class
// MonkTestContainer) and set its tags to
// ["monk.io/owner=templates/local/enttest/cloudflare-workers-script-1"], so
// the entity finds it as its own. Cloudflare keeps a Worker's container
// application when the Worker is deleted; the entity deletes it first.
test("recorded: deleting a Worker script deletes the container application Cloudflare would keep", (t) => {
  live(t);
  const w = t.entity(CloudflareWorkersScript, { account_id: testAccount(t), name: "monk-test-wd-containers" });
  token(t, w);
  w.create();
  expect(w.state.existing).toBe(false);
  w.delete();
  const out = w.output.join("\n");
  if (!t.exploring) {
    expect(out).toContain("Deleted container application monk-test-wd-containers-monktestcontainer");
    expect(out).toContain("Deleted Worker script monk-test-wd-containers");
  }
  const deletes = t.http.requests().filter((q) => q.startsWith("DELETE "));
  if (!t.exploring) {
    expect(deletes.length).toBe(2);
    expect(deletes[0]).toMatch(/\/containers\/applications\//);
    expect(deletes[1]).toMatch(/\/workers\/scripts\/monk-test-wd-containers/);
  }
});

// The fake API, for what a recording can't show.

const DEF: CloudflareWorkersScriptDefinition = { name: "my-worker" };

function setup(t: Test) {
  const api = t.use(cloudflare);
  const w = t.entity(CloudflareWorkersScript, DEF);
  w.secret("cloudflare-api-token", "t");
  return { api, w };
}

test("a Worker script is reserved with a stub that carries Monk's owner tag", (t) => {
  const { api, w } = setup(t);
  w.create();
  w.waitReady();
  const s = scripts(api.state).get("my-worker");
  expect(s?.tags.some((x) => x.startsWith("monk.io/owner="))).toBe(true);
  expect(s?.handlers).toEqual(["fetch", "queue", "scheduled"]);
  expect(s?.code).toContain("export default");
  expect(w.state.url).toBe("https://my-worker.test-account.workers.dev");
  expect(w.state.account_id).toBe("0123456789abcdef0123456789abcdef");
});

test("a Worker script wrangler deployed over keeps its marker and is not uploaded again", (t) => {
  const { api, w } = setup(t);
  w.create();
  const s = scripts(api.state).get("my-worker");
  if (s) s.code = "real code";
  const before = api.state.changes.length;
  w.update();
  expect(api.state.changes.length).toBe(before);
  expect(scripts(api.state).get("my-worker")?.code).toBe("real code");
});

test("a Worker script deleted outside Monk is reserved again, and a lost marker put back", (t) => {
  const { api, w } = setup(t);
  w.create();
  const s = scripts(api.state).get("my-worker");
  if (s) s.tags = ["team=web"];
  w.update();
  const tags = scripts(api.state).get("my-worker")?.tags ?? [];
  expect(tags[0]).toBe("team=web");
  expect(tags[1]).toMatch(/^monk\.io\/owner=\S+/);

  scripts(api.state).clear();
  w.update();
  expect(scripts(api.state).has("my-worker")).toBe(true);
});

test("a Worker script the entity made before it tagged its scripts stays its own", (t) => {
  const { api, w } = setup(t);
  w.create();
  // As entities before Monk 4 left it: in state, with no tag.
  const s = scripts(api.state).get("my-worker");
  if (s) s.tags = [];
  w.create();
  expect(w.state.existing).toBe(false);
  expect(scripts(api.state).get("my-worker")?.tags.join(",")).toMatch(/^monk\.io\/owner=\S+$/);
});

test("a Worker script listing that fails is not taken for no script", (t) => {
  const { api, w } = setup(t);
  api.fault("GET /accounts/:account/workers/scripts", 403, { times: 10 });
  expect(() => w.create()).toThrow();
  expect(scripts(api.state).size).toBe(0);
});

test("a Worker script that is already gone counts as deleted", (t) => {
  const { api, w } = setup(t);
  w.create();
  scripts(api.state).clear();
  w.delete();
  expect(w.output.join("\n")).toContain("already gone");
  expect(w.state.id).toBeFalsy();
});

test("a Worker script with allow_destructive_delete: false is kept until force-delete", (t) => {
  const { api, w } = setup(t);
  w.redefine({ ...DEF, allow_destructive_delete: false });
  w.create();
  expect(() => w.delete()).toThrow(/force-delete/);
  expect(scripts(api.state).has("my-worker")).toBe(true);
  w.do("force-delete");
  expect(scripts(api.state).has("my-worker")).toBe(false);
});

test("deleting an owned Worker script deletes its container applications first", (t) => {
  const { api, w } = setup(t);
  w.create();
  const ns = addNamespace(api.state, "my-worker", "Api", true);
  addApplication(api.state, "my-worker-api", { durable_objects: { namespace_id: ns.id } });
  addApplication(api.state, "unrelated-app", { durable_objects: { namespace_id: "f".repeat(32) } });
  w.waitDeleted();
  expect(scripts(api.state).has("my-worker")).toBe(false);
  expect([...applications(api.state).values()].map((a) => a.name)).toEqual(["unrelated-app"]);
  if (!t.exploring) {
    expect(api.state.changes.filter((c) => c.startsWith("DELETE"))).toEqual(["DELETE container application my-worker-api", "DELETE script my-worker"]);
  }
});

/** A deploy gave the script a container; then the script was deleted outside Monk, leaving the application. */
function orphaned(t: Test) {
  const { api, w } = setup(t);
  w.create();
  const ns = addNamespace(api.state, "my-worker", "Api", true);
  addApplication(api.state, "my-worker-api", { durable_objects: { namespace_id: ns.id } });
  addApplication(api.state, "unrelated-app", { durable_objects: { namespace_id: "f".repeat(32) } });
  w.update(); // reads the script with its Durable Object class
  scripts(api.state).delete("my-worker");
  namespaces(api.state).delete(ns.id);
  return { api, w };
}

test("deleting a Worker script deleted outside Monk removes the container applications it left", (t) => {
  const { api, w } = orphaned(t);
  w.delete();
  expect([...applications(api.state).values()].map((a) => a.name)).toEqual(["unrelated-app"]);
});

test("a Worker script deleted outside Monk is reserved again after the container applications it left are removed", (t) => {
  const { api, w } = orphaned(t);
  w.update();
  expect(scripts(api.state).has("my-worker")).toBe(true);
  expect([...applications(api.state).values()].map((a) => a.name)).toEqual(["unrelated-app"]);
});

test("deleting a Worker script without Durable Object classes looks for no containers", (t) => {
  const { api, w } = setup(t);
  w.create();
  w.delete();
  expect(scripts(api.state).has("my-worker")).toBe(false);
  if (!t.exploring) expect(t.http.requests().some((r) => r.includes("durable_objects") || r.includes("containers"))).toBe(false);
});

test("a Worker script's costs are its last 30 days of usage at Workers Paid rates", (t) => {
  const { api, w } = setup(t);
  w.create();
  usage(api.state).set("my-worker", { requests: 20_000_000, cpuTimeUs: 100_000_000_000 });
  w.do("costs");
  // 20M requests * $0.30/M + 100M CPU ms * $0.02/M
  // A failed analytics query is reported in the answer, so values are checked on plain runs.
  if (!t.exploring) {
    expect(JSON.parse(w.output.join(""))).toEqual({ type: "cloudflare-workers-script", costs: { month: { amount: "8.00", currency: "USD" } } });
  }
  w.do("get-cost-estimate");
  if (!t.exploring) expect(w.output.join("\n")).toContain("20000000 requests");
});

test("an adopted Worker script costs nothing", (t) => {
  const { api, w } = setup(t);
  addScript(api.state, "my-worker");
  usage(api.state).set("my-worker", { requests: 20_000_000, cpuTimeUs: 0 });
  w.redefine({ ...DEF, adopt: true });
  w.create();
  w.do("costs");
  expect(JSON.parse(w.output.join("")).costs.month.amount).toBe("0.00");
});

let contractApi: any;
adoptionContract("a Worker script", {
  entity: CloudflareWorkersScript,
  definition: { ...DEF, permissions: { secrets: ["cloudflare-api-token"] } } as CloudflareWorkersScriptDefinition,
  setup: (t) => {
    contractApi = t.use(cloudflare);
    t.secret("cloudflare-api-token", "t");
  },
  foreign: (_t) => {
    addScript(contractApi.state, "my-worker", { tags: ["cf:service=other"] });
  },
  exists: (_t) => scripts(contractApi.state).has("my-worker"),
  writes: (_t) => contractApi.state.changes.length,
  loseCreate: (_t) => contractApi.fault("PUT /accounts/:account/workers/scripts/:name", "lost", { times: 1 }),
});

test("a Worker script renamed in its definition is refused, and the old script is still its own", (t) => {
  const api = t.use(cloudflare);
  const w = t.entity(CloudflareWorkersScript, { name: "shop" });
  w.secret("cloudflare-api-token", "t");
  w.create();
  w.redefine({ name: "shop-2" });
  expect(() => w.update()).toThrow(/Worker script shop can't be renamed to shop-2/);
  expect(w.state.id).toBe("shop");
  expect(scripts(api.state).has("shop-2")).toBe(false);
  w.redefine({ name: "shop" });
  w.delete();
  expect(scripts(api.state).has("shop")).toBe(false);
});
