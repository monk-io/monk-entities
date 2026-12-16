// Tests for cloudflare-queue-consumer, run by `monk entity test src/cloudflare`.
//
// The recorded test makes a queue with an http_pull consumer (no Worker
// needed) and sends, pulls and drains messages through the queue's actions;
// see test/recorded.ts for how to record it again (a token with Queues:Edit
// on the account). Worker consumers are tested on the fake API only.
import { test, expect, Test } from "monk/test";
import { adoptionContract } from "../../monkec/test/adoption.ts";
import { CloudflareQueue, CloudflareQueueDefinition } from "../queue.ts";
import { CloudflareQueueConsumer, CloudflareQueueConsumerDefinition } from "../queue-consumer.ts";
import { cloudflare } from "./fake-cloudflare.ts";
import { queues, consumers, addQueue, addConsumer } from "./fake/queues.ts";
import { API, ACCOUNT, live, token, rememberCreated } from "./recorded.ts";

const RECORDED = "recorded: an http_pull consumer is made, changed and removed, and messages go through it";

// Read as a plain value, as in queue.test.ts: scrub-recordings.py swaps it for the fake one.
function account(t: Test): string {
  return t.env("CLOUDFLARE_ACCOUNT_ID", ACCOUNT);
}

function remember(t: Test): void {
  rememberCreated(t, "POST /accounts/:account/queues", "GET /accounts/:account/queues", (q) => q?.queue_id);
  rememberCreated(t, "POST /accounts/:account/queues/:queue/consumers", "GET /accounts/:account/queues/:queue/consumers", (c) => c?.consumer_id);
}

function queueDef(t: Test): CloudflareQueueDefinition {
  return { account_id: account(t), name: "monk-test-queue-consumer", allow_destructive_delete: true };
}

function consumerDef(t: Test, queueId: string): CloudflareQueueConsumerDefinition {
  return {
    account_id: account(t),
    queue_id: queueId,
    consumer_type: "http_pull",
    settings: { batch_size: 5, visibility_timeout_ms: 10000 },
  };
}

test(RECORDED, (t) => {
  live(t);
  remember(t);
  const q = t.entity(CloudflareQueue, queueDef(t));
  token(t, q);
  q.create();
  q.waitReady(5);

  const def = consumerDef(t, q.state.id ?? "");
  const c = t.entity(CloudflareQueueConsumer, def);
  token(t, c);
  c.create();
  c.waitReady(5);
  expect(c.state.existing).toBe(false);
  expect(c.state.consumer_type).toBe("http_pull");
  expect(c.state.queue_name).toBe("monk-test-queue-consumer");

  // Nothing to change: nothing is sent.
  const puts = () => t.http.requests().filter((r) => r.startsWith("PUT ")).length;
  const before = puts();
  c.update();
  if (!t.exploring) expect(puts()).toBe(before);

  // A change sends the whole consumer, keeping visibility_timeout_ms.
  c.redefine({ ...def, settings: { batch_size: 7 } });
  c.update();
  if (!t.exploring) expect(puts()).toBe(before + 1);
  c.do("get-info");
  if (!t.exploring) {
    expect(c.output.join("\n")).toContain('"batch_size": 7');
    expect(c.output.join("\n")).toContain('"visibility_timeout_ms": 10000');
  }

  q.do("send-message", { message: "first" });
  q.do("send-message", { message: "second" });
  q.do("pull-messages", { batch_size: "1", visibility_timeout_ms: "1000" });
  q.do("drain-messages");
  if (!t.exploring) expect(q.output.join("\n")).toMatch(/Removed [12] message/);

  c.waitDeleted();
  expect(c.state.id).toBeFalsy();
  q.waitDeleted();
});

test("an http_pull consumer whose create answer was lost is found again and not duplicated", (t) => {
  live(t, RECORDED);
  remember(t);
  const q = t.entity(CloudflareQueue, queueDef(t));
  token(t, q);
  q.create();
  const c = t.entity(CloudflareQueueConsumer, consumerDef(t, q.state.id ?? ""));
  token(t, c);
  t.fault(`POST ${API}/accounts/:account/queues/:queue/consumers`, "lost", { times: 1 });
  c.create();
  expect(c.state.id).toBeTruthy();
  expect(c.state.existing).toBe(false);
  expect(t.http.requests().filter((r) => r.startsWith("POST ") && r.includes("/consumers")).length).toBe(1);
}, { explore: false });

// The fake API, for what a recording can't show (and worker consumers,
// which need a Worker script).

function setup(t: Test) {
  const api = t.use(cloudflare);
  const queue = addQueue(api.state, "jobs");
  return { api, queue };
}

function workerDef(queueId: string): CloudflareQueueConsumerDefinition {
  return {
    queue_id: queueId,
    script_name: "job-runner",
    settings: { batch_size: 10, max_retries: 5 },
    dead_letter_queue: "jobs-dlq",
  };
}

function make(t: Test, def: CloudflareQueueConsumerDefinition) {
  const c = t.entity(CloudflareQueueConsumer, def);
  c.secret("cloudflare-api-token", "t");
  return c;
}

test("a worker consumer is made with its script, settings and dead-letter queue", (t) => {
  const { api, queue } = setup(t);
  const c = make(t, workerDef(queue.queue_id));
  c.create();
  c.waitReady();
  const live = consumers(api.state).get(c.state.id ?? "");
  expect(live?.type).toBe("worker");
  expect(live?.script).toBe("job-runner");
  expect(live?.settings.max_retries).toBe(5);
  expect(live?.dead_letter_queue).toBe("jobs-dlq");
  expect(c.state.script_name).toBe("job-runner");
});

test("a worker consumer needs script_name", (t) => {
  const { queue } = setup(t);
  const c = make(t, { queue_id: queue.queue_id });
  expect(() => c.create()).toThrow(/script_name is required/);
});

test("consumer settings changed outside Monk are put back, keeping those the definition leaves out", (t) => {
  const { api, queue } = setup(t);
  const c = make(t, workerDef(queue.queue_id));
  c.create();
  const live = consumers(api.state).get(c.state.id ?? "");
  if (live) {
    live.settings.max_retries = 1;
    live.settings.max_wait_time_ms = 2000;
    live.dead_letter_queue = "";
  }
  c.update();
  const after = consumers(api.state).get(c.state.id ?? "");
  expect(after?.settings.max_retries).toBe(5);
  expect(after?.settings.max_wait_time_ms).toBe(2000);
  expect(after?.dead_letter_queue).toBe("jobs-dlq");
});

test("a consumer removed outside Monk is made again", (t) => {
  const { api, queue } = setup(t);
  const c = make(t, workerDef(queue.queue_id));
  c.create();
  consumers(api.state).clear();
  c.update();
  expect(consumers(api.state).size).toBe(1);
});

test("a consumer moved to another queue is removed from the old one and made on the new one", (t) => {
  const { api, queue } = setup(t);
  const other = addQueue(api.state, "jobs-2");
  const c = make(t, workerDef(queue.queue_id));
  c.create();
  c.redefine(workerDef(other.queue_id));
  c.update();
  const all = [...consumers(api.state).values()];
  expect(all.length).toBe(1);
  expect(all[0].queue_id).toBe(other.queue_id);
  expect(c.state.queue_id).toBe(other.queue_id);
});

test("a queue that already has another consumer fails the create clearly", (t) => {
  const { api, queue } = setup(t);
  addConsumer(api.state, queue.queue_id, { type: "worker", script: "someone-elses" });
  const c = make(t, workerDef(queue.queue_id));
  expect(() => c.create()).toThrow(/already has a consumer/);
  expect(consumers(api.state).size).toBe(1);
});

test("a consumer listing that fails is not taken for no consumer", (t) => {
  const { api, queue } = setup(t);
  const c = make(t, workerDef(queue.queue_id));
  api.fault("GET /accounts/:account/queues/:queue/consumers", 403, { times: 10 });
  expect(() => c.create()).toThrow();
  expect(consumers(api.state).size).toBe(0);
});

test("a consumer that is already gone counts as deleted", (t) => {
  const { api, queue } = setup(t);
  const c = make(t, workerDef(queue.queue_id));
  c.create();
  consumers(api.state).clear();
  c.delete();
  expect(c.output.join("\n")).toContain("already gone");
  expect(c.state.id).toBeFalsy();
  expect(queues(api.state).size).toBe(1);
});

test("a consumer the entity made before (its ID in state) stays its own", (t) => {
  const { api, queue } = setup(t);
  const c = make(t, workerDef(queue.queue_id));
  c.create();
  c.create();
  expect(c.state.existing).toBe(false);
  expect(consumers(api.state).size).toBe(1);
});

let contractApi: any;
let contractQueue = "";
adoptionContract("a worker queue consumer", {
  entity: CloudflareQueueConsumer,
  definition: { ...workerDef("QUEUE"), "permitted-secrets": { "cloudflare-api-token": true } } as CloudflareQueueConsumerDefinition,
  setup: (t) => {
    contractApi = t.use(cloudflare);
    // The contract's definition names queue QUEUE: plant it under that ID.
    const q = addQueue(contractApi.state, "jobs");
    queues(contractApi.state).delete(q.queue_id);
    q.queue_id = "QUEUE";
    queues(contractApi.state).set("QUEUE", q);
    contractQueue = q.queue_id;
    t.secret("cloudflare-api-token", "t");
  },
  foreign: (_t) => {
    addConsumer(contractApi.state, contractQueue, { type: "worker", script: "job-runner" });
  },
  exists: (_t) => [...consumers(contractApi.state).values()].some((c) => c.queue_id === contractQueue && c.script === "job-runner"),
  writes: (_t) => contractApi.state.changes.length,
  loseCreate: (_t) => contractApi.fault("POST /accounts/:account/queues/:queue/consumers", "lost", { times: 1 }),
});
