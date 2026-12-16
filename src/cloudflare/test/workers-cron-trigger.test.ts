// Tests for cloudflare-workers-cron-trigger, run by `monk entity test src/cloudflare`.
// The recorded test runs against the real API once (see test/recorded.ts),
// with a Worker script it reserves for the schedule.
import { test, expect, Test, json } from "monk/test";
import { adoptionContract } from "../../monkec/test/adoption.ts";
import { CloudflareWorkersCronTrigger, CloudflareWorkersCronTriggerDefinition } from "../workers-cron-trigger.ts";
import { CloudflareWorkersScript } from "../workers-script.ts";
import { cloudflare } from "./fake-cloudflare.ts";
import { scripts, addScript } from "./fake/workers.ts";
import { API, live, testAccount, token } from "./recorded.ts";

const RECORDED = "recorded: a Worker's cron schedule is set, changed, read and cleared";
const SCRIPT = "monk-test-workers-cron-trigger";

/**
 * A recording holds what Cloudflare answered, not what it holds: a read
 * retried after a fault would take a later answer (the list after a PUT).
 * On replays, schedule reads answer with what the last PUT set (none at
 * first: the test's script is new), as Cloudflare would.
 */
function schedulesFollowWrites(t: Test): void {
  if (t.live) return;
  let current: Array<{ cron: string }> = [];
  const route = `${API}/accounts/:account/workers/scripts/:name/schedules`;
  t.http.use(`PUT ${route}`, (req, next) => {
    const resp = next();
    current = req.json() as Array<{ cron: string }>;
    return resp;
  });
  t.http.use(`GET ${route}`, () => json(200, { success: true, errors: [], messages: [], result: { schedules: current } }));
}

test(RECORDED, (t) => {
  live(t);
  schedulesFollowWrites(t);
  const w = t.entity(CloudflareWorkersScript, { account_id: testAccount(t), name: SCRIPT });
  token(t, w);
  w.create();

  const def: CloudflareWorkersCronTriggerDefinition = { account_id: testAccount(t), script_name: SCRIPT, crons: ["*/30 * * * *"] };
  const c = t.entity(CloudflareWorkersCronTrigger, def);
  token(t, c);
  c.create();
  c.waitReady(5);
  expect(c.state.existing).toBe(false);
  // A retried write takes the next recorded answer, so values read back are checked on plain runs only.
  if (!t.exploring) expect(c.state.applied_crons).toEqual(["*/30 * * * *"]);

  // Nothing to change: nothing is sent.
  const puts = () => t.http.requests().filter((q) => q.startsWith("PUT ")).length;
  const before = puts();
  c.update();
  if (!t.exploring) expect(puts()).toBe(before);

  c.redefine({ ...def, crons: ["0 * * * *", "*/30 * * * *"] });
  c.update();
  if (!t.exploring) expect([...(c.state.applied_crons ?? [])].sort()).toEqual(["*/30 * * * *", "0 * * * *"]);

  c.do("get-schedules");
  expect(c.output.join("\n")).toContain("0 * * * *");

  c.waitDeleted();
  expect(c.state.id).toBeFalsy();
  w.waitDeleted();
});

// The fake API, for what a recording can't show.

const DEF: CloudflareWorkersCronTriggerDefinition = { script_name: "my-worker", crons: ["*/5 * * * *"] };

function setup(t: Test) {
  const api = t.use(cloudflare);
  addScript(api.state, "my-worker", { handlers: ["fetch", "scheduled"] });
  const c = t.entity(CloudflareWorkersCronTrigger, DEF);
  c.secret("cloudflare-api-token", "t");
  return { api, c };
}

const crons = (api: any) => scripts(api.state).get("my-worker")?.crons;

test("a cron schedule on a script with none is set, and cleared on delete", (t) => {
  const { api, c } = setup(t);
  c.create();
  c.waitReady();
  expect(crons(api)).toEqual(["*/5 * * * *"]);
  c.delete();
  expect(crons(api)).toEqual([]);
});

test("a cron schedule changed outside Monk is put back", (t) => {
  const { api, c } = setup(t);
  c.create();
  const s = scripts(api.state).get("my-worker");
  if (s) s.crons = ["0 0 * * *"];
  c.update();
  expect(crons(api)).toEqual(["*/5 * * * *"]);
});

test("a cron schedule moved to another script is set there and cleared on the old one", (t) => {
  const { api, c } = setup(t);
  addScript(api.state, "next-worker", { handlers: ["scheduled"] });
  c.create();
  c.redefine({ ...DEF, script_name: "next-worker" });
  c.update();
  expect(crons(api)).toEqual([]);
  expect(scripts(api.state).get("next-worker")?.crons).toEqual(["*/5 * * * *"]);
});

test("a cron schedule whose script is gone counts as cleared", (t) => {
  const { api, c } = setup(t);
  c.create();
  scripts(api.state).clear();
  c.delete();
  expect(c.output.join("\n")).toContain("is gone");
  expect(c.state.id).toBeFalsy();
});

test("a cron schedule the old entity adopted stays adopted", (t) => {
  const { api, c } = setup(t);
  const s = scripts(api.state).get("my-worker");
  if (s) s.crons = ["*/5 * * * *"];
  // The old entity adopted a list holding the same crons; adopt: true does that now.
  c.redefine({ ...DEF, adopt: true });
  c.create();
  expect(c.state.existing).toBe(true);
  c.redefine(DEF);
  const before = api.state.changes.length;
  c.update();
  c.delete();
  expect(api.state.changes.length).toBe(before);
  expect(crons(api)).toEqual(["*/5 * * * *"]);
});

test("a schedule listing that fails is not taken for no schedule", (t) => {
  const { api, c } = setup(t);
  const s = scripts(api.state).get("my-worker");
  if (s) s.crons = ["0 0 * * *"];
  api.fault("GET /accounts/:account/workers/scripts/:name/schedules", 403, { times: 10 });
  expect(() => c.create()).toThrow();
  expect(crons(api)).toEqual(["0 0 * * *"]);
});

let contractApi: any;
adoptionContract("a Worker's cron schedule", {
  entity: CloudflareWorkersCronTrigger,
  definition: { ...DEF, "permitted-secrets": { "cloudflare-api-token": true } } as CloudflareWorkersCronTriggerDefinition,
  setup: (t) => {
    contractApi = t.use(cloudflare);
    addScript(contractApi.state, "my-worker", { handlers: ["fetch", "scheduled"] });
    t.secret("cloudflare-api-token", "t");
  },
  // Someone else's: any crons on the script, even the same ones.
  foreign: (_t) => {
    const s = scripts(contractApi.state).get("my-worker");
    if (s) s.crons = ["*/5 * * * *"];
  },
  exists: (_t) => (scripts(contractApi.state).get("my-worker")?.crons.length ?? 0) > 0,
  writes: (_t) => contractApi.state.changes.length,
  loseCreate: (_t) => contractApi.fault("PUT /accounts/:account/workers/scripts/:name/schedules", "lost", { times: 1 }),
});
