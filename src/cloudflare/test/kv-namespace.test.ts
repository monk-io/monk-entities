// Tests for cloudflare-kv-namespace, run by `monk entity test src/cloudflare`.
//
// The recorded test ran once against the real Cloudflare API and replays
// from test/recordings/ (see test/recorded.ts to record again: a token with
// Workers KV Storage:Edit and Account Analytics:Read). The rest use the fake
// API in test/fake/kv.ts.
import { test, expect, Test } from "monk/test";
import { adoptionContract } from "../../monkec/test/adoption.ts";
import { CloudflareKVNamespace, CloudflareKVNamespaceDefinition } from "../kv-namespace.ts";
import { cloudflare } from "./fake-cloudflare.ts";
import { namespaces, addNamespace, setAnalytics } from "./fake/kv.ts";
import { API, live, testAccount, token, rememberCreated } from "./recorded.ts";

const RECORDED = "recorded: a KV namespace is created, renamed, used and deleted";
const NS_ROUTE = "/accounts/:account/storage/kv/namespaces";

function recordedDef(t: Test): CloudflareKVNamespaceDefinition {
  return { account_id: testAccount(t), name: "monk-test-kv" };
}

test(RECORDED, (t) => {
  live(t);
  rememberCreated(t, `POST ${NS_ROUTE}`, `GET ${NS_ROUTE}`);
  const def = recordedDef(t);
  const ns = t.entity(CloudflareKVNamespace, def);
  token(t, ns);
  ns.create();
  ns.waitReady(5);
  expect(ns.state.existing).toBe(false);
  expect(ns.state.id).toBeTruthy();
  expect(ns.state.name).toBe("monk-test-kv");

  // Nothing to change: nothing is sent.
  const puts = () => t.http.requests().filter((q) => q.startsWith("PUT ")).length;
  const before = puts();
  ns.update();
  if (!t.exploring) expect(puts()).toBe(before);

  ns.redefine({ ...def, name: "monk-test-kv-renamed" });
  ns.update();
  expect(ns.state.name).toBe("monk-test-kv-renamed");

  ns.do("put-key", { key: "greeting", value: "hello from monk" });
  ns.do("get-key", { key: "greeting" });
  // A retried read takes the next recorded answer, so values read back are
  // checked on plain runs only.
  if (!t.exploring) expect(ns.output.join("\n")).toContain("hello from monk");
  ns.do("list-keys");
  if (!t.exploring) expect(ns.output.join("\n")).toContain("greeting");
  ns.do("delete-key", { key: "greeting" });

  ns.do("get-info");
  if (!t.exploring) expect(ns.output.join("\n")).toContain("monk-test-kv-renamed");
  ns.do("costs");
  if (!t.exploring) expect(JSON.parse(ns.output.join("")).costs.month.error).toBe(undefined);

  ns.waitDeleted();
  expect(ns.state.id).toBeFalsy();
});

test("a KV namespace whose create answer was lost is found again and not duplicated", (t) => {
  live(t, RECORDED);
  rememberCreated(t, `POST ${NS_ROUTE}`, `GET ${NS_ROUTE}`);
  const ns = t.entity(CloudflareKVNamespace, recordedDef(t));
  token(t, ns);
  t.fault(`POST ${API}${NS_ROUTE}`, "lost", { times: 1 });
  ns.create();
  expect(ns.state.id).toBeTruthy();
  expect(ns.state.existing).toBe(false);
  expect(t.http.requests().filter((q) => q.startsWith("POST ")).length).toBe(1);
}, { explore: false });

// The fake API, for what a recording can't show.

const DEF: CloudflareKVNamespaceDefinition = { name: "app-cache" };

function setup(t: Test) {
  return t.use(cloudflare);
}

test("a KV namespace is created in the token's only account", (t) => {
  const api = setup(t);
  const ns = t.entity(CloudflareKVNamespace, DEF);
  ns.secret("cloudflare-api-token", "t");
  ns.create();
  ns.waitReady();
  expect(namespaces(api.state).get(ns.state.id ?? "")?.title).toBe("app-cache");
  expect(ns.state.account_id).toBe("0123456789abcdef0123456789abcdef");
});

test("a KV namespace renamed or deleted outside Monk is put back", (t) => {
  const api = setup(t);
  const ns = t.entity(CloudflareKVNamespace, DEF);
  ns.secret("cloudflare-api-token", "t");
  ns.create();
  const first = namespaces(api.state).get(ns.state.id ?? "");
  if (first) first.title = "renamed-by-hand";
  ns.update();
  expect(namespaces(api.state).get(ns.state.id ?? "")?.title).toBe("app-cache");

  namespaces(api.state).clear();
  ns.update();
  expect(namespaces(api.state).size).toBe(1);
  expect([...namespaces(api.state).values()][0].title).toBe("app-cache");
});

test("a failing namespace listing is not taken for no namespace", (t) => {
  const api = setup(t);
  const ns = t.entity(CloudflareKVNamespace, DEF);
  ns.secret("cloudflare-api-token", "t");
  api.fault(`GET ${NS_ROUTE}`, 403, { times: 10 });
  expect(() => ns.create()).toThrow();
  expect(namespaces(api.state).size).toBe(0);
});

test("a KV namespace that is already gone counts as deleted", (t) => {
  const api = setup(t);
  const ns = t.entity(CloudflareKVNamespace, DEF);
  ns.secret("cloudflare-api-token", "t");
  ns.create();
  namespaces(api.state).clear();
  ns.delete();
  expect(ns.output.join("\n")).toContain("already gone");
  expect(ns.state.id).toBeFalsy();
});

test("key actions write, read, list and delete keys", (t) => {
  const api = setup(t);
  const ns = t.entity(CloudflareKVNamespace, DEF);
  ns.secret("cloudflare-api-token", "t");
  ns.create();
  ns.do("put-key", { key: "a/1", value: "one", ttl: "120" });
  ns.do("put-key", { key: "b/2", value: "two" });
  expect(namespaces(api.state).get(ns.state.id ?? "")?.keys.get("a/1")?.value).toBe("one");
  ns.do("get-key", { key: "b/2" });
  // The value is raw text: a garbled answer can't be told from a value, so checked on plain runs.
  if (!t.exploring) expect(ns.output.join("\n")).toContain("two");
  ns.do("list-keys", { prefix: "a/" });
  expect(ns.output.join("\n")).toContain("1 key(s)");
  ns.do("delete-key", { key: "a/1" });
  ns.do("get-key", { key: "a/1" });
  expect(ns.output.join("\n")).toContain("No key a/1");
  expect(() => ns.do("get-key")).toThrow(/Give key/);
});

test("KV costs come from the last 30 days of analytics, and an adopted namespace costs nothing", (t) => {
  const api = setup(t);
  setAnalytics(api.state, {
    ops: [
      { sum: { requests: 2_000_000 }, dimensions: { actionType: "read" } },
      { sum: { requests: 200_000 }, dimensions: { actionType: "write" } },
    ],
    storage: [{ max: { byteCount: 2e9, keyCount: 10 } }],
  });
  const ns = t.entity(CloudflareKVNamespace, DEF);
  ns.secret("cloudflare-api-token", "t");
  ns.create();
  ns.do("costs");
  // 2M reads at $0.50/M + 0.2M writes at $5/M + 2 GB at $0.50 = $1 + $1 + $1.
  // A failed analytics query is reported, not retried: checked on plain runs.
  if (!t.exploring) expect(JSON.parse(ns.output.join("")).costs.month.amount).toBe("3.00");
  ns.do("get-cost-estimate");
  if (!t.exploring) expect(ns.output.join("\n")).toContain("$3.00 per month");

  addNamespace(api.state, "theirs");
  const adopted = t.entity(CloudflareKVNamespace, { name: "theirs", adopt: true });
  adopted.secret("cloudflare-api-token", "t");
  adopted.create();
  adopted.do("costs");
  expect(JSON.parse(adopted.output.join("")).costs.month.amount).toBe("0.00");
});

test("a failing analytics query is reported in costs, not taken for zero", (t) => {
  const api = setup(t);
  const ns = t.entity(CloudflareKVNamespace, DEF);
  ns.secret("cloudflare-api-token", "t");
  ns.create();
  api.fault("POST /graphql", 403, { times: 10 });
  ns.do("costs");
  expect(JSON.parse(ns.output.join("")).costs.month.error).toBeTruthy();
});

let contractApi: any;
adoptionContract("a KV namespace", {
  entity: CloudflareKVNamespace,
  // The contract makes its own instances; they read the token as a global secret.
  definition: { ...DEF, "permitted-secrets": { "cloudflare-api-token": true } } as CloudflareKVNamespaceDefinition,
  setup: (t) => {
    contractApi = t.use(cloudflare);
    t.secret("cloudflare-api-token", "t");
  },
  foreign: (_t) => {
    addNamespace(contractApi.state, "app-cache");
  },
  exists: (_t) => [...namespaces(contractApi.state).values()].some((n) => n.title === "app-cache"),
  writes: (_t) => contractApi.state.changes.length,
  loseCreate: (_t) => contractApi.fault(`POST ${NS_ROUTE}`, "lost", { times: 1 }),
});
