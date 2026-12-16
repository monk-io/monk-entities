// Tests for cloudflare-queue, run by `monk entity test src/cloudflare`.
//
// The recorded test runs against the real Cloudflare API once and is
// replayed from test/recordings/ after that; see test/recorded.ts for how to
// record it again (a token with Queues:Edit on the account).
import { test, expect, json, Test } from "monk/test";
import { adoptionContract } from "../../monkec/test/adoption.ts";
import { CloudflareQueue, CloudflareQueueDefinition } from "../queue.ts";
import { cloudflare } from "./fake-cloudflare.ts";
import { queues, addQueue } from "./fake/queues.ts";
import { API, ACCOUNT, live, token, rememberCreated } from "./recorded.ts";

const RECORDED = "recorded: a queue is created, changed, used and deleted";

// The account goes in request paths. Read as a plain value (not a secret, which the
// recorder would put a placeholder for in the paths, and replays wouldn't match):
// scrub-recordings.py swaps it for the fake one, which replays then read back.
function account(t: Test): string {
  return t.env("CLOUDFLARE_ACCOUNT_ID", ACCOUNT);
}

function recordedDef(t: Test): CloudflareQueueDefinition {
  return {
    account_id: account(t),
    name: "monk-test-queue",
    settings: { message_retention_period: 86400 },
    allow_destructive_delete: true,
  };
}

/** What the costs action reported (its last line; retries print before it). */
function costsOf(e: { output: string[] }): any {
  return JSON.parse(e.output[e.output.length - 1]).costs.month;
}

function remember(t: Test): void {
  rememberCreated(t, "POST /accounts/:account/queues", "GET /accounts/:account/queues", (q) => q?.queue_id);
}

test(RECORDED, (t) => {
  live(t);
  remember(t);
  const def = recordedDef(t);
  const q = t.entity(CloudflareQueue, def);
  token(t, q);
  q.create();
  q.waitReady(5);
  expect(q.state.existing).toBe(false);
  expect(q.state.name).toBe("monk-test-queue");
  expect(q.state.id).toBeTruthy();

  // Nothing to change: nothing is sent.
  const writes = () => t.http.requests().filter((r) => r.startsWith("PUT ")).length;
  const before = writes();
  q.update();
  if (!t.exploring) expect(writes()).toBe(before);

  q.redefine({ ...def, settings: { message_retention_period: 7200, delivery_delay: 5 } });
  q.update();
  if (!t.exploring) expect(writes()).toBe(before + 1);

  q.do("send-message", { message: "hello from monk" });
  if (!t.exploring) expect(q.output.join("\n")).toContain("Sent message: hello from monk");

  q.do("get-info");
  if (!t.exploring) expect(q.output.join("\n")).toContain('"message_retention_period": 7200');

  q.do("costs");
  expect(costsOf(q).currency).toBe("USD");

  q.waitDeleted();
  expect(q.state.id).toBeFalsy();
});

test("a queue whose create answer was lost is found again and not duplicated", (t) => {
  live(t, RECORDED);
  remember(t);
  const q = t.entity(CloudflareQueue, recordedDef(t));
  token(t, q);
  t.fault(`POST ${API}/accounts/:account/queues`, "lost", { times: 1 });
  q.create();
  expect(q.state.id).toBeTruthy();
  expect(q.state.existing).toBe(false);
  expect(t.http.requests().filter((r) => r.startsWith("POST ") && /\/queues\b(?!\/)/.test(r)).length).toBe(1);
}, { explore: false });

// The fake API, for what a recording can't show.

const DEF: CloudflareQueueDefinition = { name: "jobs", settings: { message_retention_period: 86400 } };

function setup(t: Test) {
  return t.use(cloudflare);
}

function make(t: Test, def: CloudflareQueueDefinition = DEF) {
  const q = t.entity(CloudflareQueue, def);
  q.secret("cloudflare-api-token", "t");
  return q;
}

test("a queue is created with its settings, in the token's only account", (t) => {
  const api = setup(t);
  const q = make(t);
  q.create();
  q.waitReady();
  const live = queues(api.state).get(q.state.id ?? "");
  expect(live?.queue_name).toBe("jobs");
  expect(live?.settings.message_retention_period).toBe(86400);
  expect(q.state.account_id).toBe("0123456789abcdef0123456789abcdef");
});

test("queue settings changed outside Monk are put back, keeping those the definition leaves out", (t) => {
  const api = setup(t);
  const q = make(t);
  q.create();
  const live = queues(api.state).get(q.state.id ?? "");
  if (live) {
    live.settings.message_retention_period = 3600;
    live.settings.delivery_delay = 30;
  }
  q.update();
  const after = queues(api.state).get(q.state.id ?? "");
  expect(after?.settings.message_retention_period).toBe(86400);
  expect(after?.settings.delivery_delay).toBe(30);
});

test("a queue deleted outside Monk is made again", (t) => {
  const api = setup(t);
  const q = make(t);
  q.create();
  queues(api.state).clear();
  q.update();
  expect(queues(api.state).size).toBe(1);
  expect([...queues(api.state).values()][0].queue_name).toBe("jobs");
});

test("a queue listing that fails is not taken for no queue", (t) => {
  const api = setup(t);
  const q = make(t);
  api.fault("GET /accounts/:account/queues", 403, { times: 10 });
  expect(() => q.create()).toThrow();
  expect(queues(api.state).size).toBe(0);
});

test("deleting keeps the queue unless allow_destructive_delete, and force-delete deletes it", (t) => {
  const api = setup(t);
  const q = make(t);
  q.create();
  q.delete();
  expect(q.output.join("\n")).toContain("Kept queue jobs");
  expect(queues(api.state).size).toBe(1);
  q.do("force-delete");
  expect(queues(api.state).size).toBe(0);
  expect(q.state.id).toBeFalsy();
});

test("a queue that is already gone counts as deleted", (t) => {
  const api = setup(t);
  const q = make(t, { ...DEF, allow_destructive_delete: true });
  q.create();
  queues(api.state).clear();
  q.delete();
  expect(q.output.join("\n")).toContain("already gone");
});

test("a queue the entity made before (its ID in state) stays its own", (t) => {
  const api = setup(t);
  const q = make(t);
  q.create();
  // Queues carry no marker: only state says it is ours, as the old entity left it.
  q.create();
  expect(q.state.existing).toBe(false);
  expect(queues(api.state).size).toBe(1);
});

test("an adopted queue is never force-deleted and costs nothing", (t) => {
  const api = setup(t);
  addQueue(api.state, "jobs");
  const q = make(t, { ...DEF, adopt: true });
  q.create();
  q.do("force-delete");
  expect(q.output.join("\n")).toContain("Refused");
  expect(queues(api.state).size).toBe(1);
  q.do("costs");
  expect(costsOf(q).amount).toBe("0.00");
});

test("a queue's cost comes from the last 30 days' billable operations", (t) => {
  setup(t);
  t.http.handle(`POST ${API}/graphql`, () =>
    json(200, {
      data: { viewer: { accounts: [{ queueMessageOperationsAdaptiveGroups: [
        { dimensions: { actionType: "WriteMessage" }, sum: { billableOperations: 2_000_000 } },
        { dimensions: { actionType: "ReadMessage" }, sum: { billableOperations: 2_000_000 } },
        { dimensions: { actionType: "DeleteMessage" }, sum: { billableOperations: 1_000_000 } },
      ] }] } },
      errors: null,
    })
  );
  const q = make(t);
  q.create();
  q.do("costs");
  if (!t.exploring) expect(costsOf(q).amount).toBe("2.00");
  q.do("get-cost-estimate");
  if (!t.exploring) expect(q.output.join("\n")).toContain("5000000 billable operations");
  if (!t.exploring) expect(q.output.join("\n")).toContain("not subtracted");
});

test("a queue cost the analytics API refuses is reported as an error", (t) => {
  setup(t);
  t.http.handle(`POST ${API}/graphql`, () => json(200, { data: null, errors: [{ message: "not authorized for that account" }] }));
  const q = make(t);
  q.create();
  q.do("costs");
  const month = costsOf(q);
  expect(month.amount).toBe("0.00");
  expect(month.error).toBeTruthy();
  if (!t.exploring) expect(month.error).toContain("not authorized");
});

let contractApi: any;
adoptionContract("a queue", {
  entity: CloudflareQueue,
  definition: { ...DEF, allow_destructive_delete: true, "permitted-secrets": { "cloudflare-api-token": true } } as CloudflareQueueDefinition,
  setup: (t) => {
    contractApi = t.use(cloudflare);
    t.secret("cloudflare-api-token", "t");
  },
  foreign: (_t) => {
    addQueue(contractApi.state, "jobs");
  },
  exists: (_t) => [...queues(contractApi.state).values()].some((q) => q.queue_name === "jobs"),
  writes: (_t) => contractApi.state.changes.length,
  loseCreate: (_t) => contractApi.fault("POST /accounts/:account/queues", "lost", { times: 1 }),
});
