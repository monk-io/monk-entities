// Tests for cloudflare-d1-database, run by `monk entity test src/cloudflare`.
//
// The recorded test ran once against the real Cloudflare API and replays
// from test/recordings/ (see test/recorded.ts to record again: a token with
// D1:Edit and Account Analytics:Read). The rest use the fake API in
// test/fake/d1.ts.
import { test, expect, Test } from "monk/test";
import { adoptionContract } from "../../monkec/test/adoption.ts";
import { CloudflareD1Database, CloudflareD1DatabaseDefinition } from "../d1-database.ts";
import { cloudflare } from "./fake-cloudflare.ts";
import { databases, addDatabase, setQueryAnswer } from "./fake/d1.ts";
import { setAnalytics } from "./fake/kv.ts";
import { API, live, testAccount, token, rememberCreated } from "./recorded.ts";

const RECORDED = "recorded: a D1 database is created, changed, queried and deleted";
const DB_ROUTE = "/accounts/:account/d1/database";

function recordedDef(t: Test): CloudflareD1DatabaseDefinition {
  return { account_id: testAccount(t), name: "monk-test-d1", primary_location_hint: "weur" };
}

test(RECORDED, (t) => {
  live(t);
  rememberCreated(t, `POST ${DB_ROUTE}`, `GET ${DB_ROUTE}`, (r) => r?.uuid);
  const def = recordedDef(t);
  const db = t.entity(CloudflareD1Database, def);
  token(t, db);
  db.create();
  db.waitReady(5);
  expect(db.state.existing).toBe(false);
  expect(db.state.id).toBeTruthy();
  expect(db.state.name).toBe("monk-test-d1");

  // Nothing to change: nothing is sent.
  const patches = () => t.http.requests().filter((q) => q.startsWith("PATCH ")).length;
  const before = patches();
  db.update();
  if (!t.exploring) expect(patches()).toBe(before);

  db.redefine({ ...def, read_replication: "auto" });
  db.update();
  if (!t.exploring) expect(patches()).toBe(before + 1);

  // SQL may write, so the query action never resends; exploration would
  // count a resent query as a duplicate, so queries run on plain runs only.
  if (!t.exploring) {
    db.do("query", { sql: "CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT); INSERT INTO notes (body) VALUES ('hello from monk')" });
    db.do("query", { sql: "SELECT body FROM notes WHERE id = ?", params: "[1]" });
    expect(db.output.join("\n")).toContain("hello from monk");
  }

  db.do("get-info");
  if (!t.exploring) expect(db.output.join("\n")).toContain("monk-test-d1");
  db.do("costs");
  if (!t.exploring) expect(JSON.parse(db.output.join("")).costs.month.error).toBe(undefined);

  db.waitDeleted();
  expect(db.state.id).toBeFalsy();
});

test("a D1 database whose create answer was lost is found again and not duplicated", (t) => {
  live(t, RECORDED);
  rememberCreated(t, `POST ${DB_ROUTE}`, `GET ${DB_ROUTE}`, (r) => r?.uuid);
  const db = t.entity(CloudflareD1Database, recordedDef(t));
  token(t, db);
  t.fault(`POST ${API}${DB_ROUTE}`, "lost", { times: 1 });
  db.create();
  expect(db.state.id).toBeTruthy();
  expect(db.state.existing).toBe(false);
  expect(t.http.requests().filter((q) => q.startsWith("POST ")).length).toBe(1);
}, { explore: false });

// The fake API, for what a recording can't show.

const DEF: CloudflareD1DatabaseDefinition = { name: "app-db" };

function setup(t: Test) {
  return t.use(cloudflare);
}

test("a D1 database is created with its placement and read replication", (t) => {
  const api = setup(t);
  const db = t.entity(CloudflareD1Database, { ...DEF, primary_location_hint: "enam", jurisdiction: "eu", read_replication: "auto" });
  db.secret("cloudflare-api-token", "t");
  db.create();
  db.waitReady();
  // Read replication set by a create that failed partway is put on by the next update.
  db.update();
  const live = databases(api.state).get(db.state.id ?? "");
  expect(live?.primary_location_hint).toBe("enam");
  expect(live?.jurisdiction).toBe("eu");
  expect(live?.read_replication.mode).toBe("auto");
  expect(db.state.file_size).toBe(12288);
});

test("read replication changed outside Monk is put back, and a deleted database made again", (t) => {
  const api = setup(t);
  const db = t.entity(CloudflareD1Database, { ...DEF, read_replication: "disabled" });
  db.secret("cloudflare-api-token", "t");
  db.create();
  const live = databases(api.state).get(db.state.id ?? "");
  if (live) live.read_replication = { mode: "auto" };
  db.update();
  expect(databases(api.state).get(db.state.id ?? "")?.read_replication.mode).toBe("disabled");

  databases(api.state).clear();
  db.update();
  expect(databases(api.state).size).toBe(1);
  expect([...databases(api.state).values()][0].name).toBe("app-db");
});

test("a D1 database is not renamed: changing its name fails clearly", (t) => {
  const api = setup(t);
  const db = t.entity(CloudflareD1Database, DEF);
  db.secret("cloudflare-api-token", "t");
  db.create();
  db.redefine({ ...DEF, name: "other-db" });
  expect(() => db.update()).toThrow(/can't be renamed/);
  expect(databases(api.state).size).toBe(1);
});

test("a failing database listing is not taken for no database", (t) => {
  const api = setup(t);
  const db = t.entity(CloudflareD1Database, DEF);
  db.secret("cloudflare-api-token", "t");
  api.fault(`GET ${DB_ROUTE}`, 403, { times: 10 });
  expect(() => db.create()).toThrow();
  expect(databases(api.state).size).toBe(0);
});

test("a database past the first page of the listing is found", (t) => {
  const api = setup(t);
  for (let i = 0; i < 120; i++) addDatabase(api.state, `app-db-${i}`);
  const theirs = addDatabase(api.state, "app-db");
  const db = t.entity(CloudflareD1Database, { ...DEF, adopt: true });
  db.secret("cloudflare-api-token", "t");
  db.create();
  expect(db.state.id).toBe(theirs.uuid);
  expect(db.state.existing).toBe(true);
});

test("a D1 database that is already gone counts as deleted", (t) => {
  const api = setup(t);
  const db = t.entity(CloudflareD1Database, DEF);
  db.secret("cloudflare-api-token", "t");
  db.create();
  databases(api.state).clear();
  db.delete();
  expect(db.output.join("\n")).toContain("already gone");
  expect(db.state.id).toBeFalsy();
});

test("the query action prints rows and binds params", (t) => {
  const api = setup(t);
  const db = t.entity(CloudflareD1Database, DEF);
  db.secret("cloudflare-api-token", "t");
  db.create();
  setQueryAnswer(api.state, [{ results: [{ id: 1, body: "hi" }], success: true, meta: { rows_read: 1, rows_written: 0, duration: 0.2 } }]);
  db.do("query", { sql: "SELECT * FROM notes WHERE id = ?", params: "[1]" });
  expect(db.output.join("\n")).toContain('"body": "hi"');
  expect(db.output.join("\n")).toContain("1 row(s); 1 read");
  expect(() => db.do("query", { sql: "SELECT 1", params: "nope" })).toThrow(/JSON array/);
  expect(() => db.do("query")).toThrow(/Give sql/);
  // A query is never resent (the next test pins that down), which
  // exploration would report as a duplicate when it reruns the action.
}, { explore: false });

test("a query whose answer was lost is not sent again", (t) => {
  const api = setup(t);
  const db = t.entity(CloudflareD1Database, DEF);
  db.secret("cloudflare-api-token", "t");
  db.create();
  api.fault(`POST ${DB_ROUTE}/:id/query`, "lost", { times: 1 });
  expect(() => db.do("query", { sql: "INSERT INTO notes (body) VALUES ('x')" })).toThrow();
  expect(databases(api.state).get(db.state.id ?? "")?.queries.length).toBe(1);
}, { explore: false });

test("D1 costs come from rows in the last 30 days and the database's size, and an adopted database costs nothing", (t) => {
  const api = setup(t);
  setAnalytics(api.state, { d1: [{ sum: { rowsRead: 1_000_000_000, rowsWritten: 2_000_000 } }] });
  const db = t.entity(CloudflareD1Database, DEF);
  db.secret("cloudflare-api-token", "t");
  db.create();
  const live = databases(api.state).get(db.state.id ?? "");
  if (live) live.file_size = 4e9;
  db.do("costs");
  // 1B rows read at $0.001/M + 2M written at $1/M + 4 GB at $0.75 = $1 + $2 + $3.
  // A failed analytics query is reported, not retried: checked on plain runs.
  if (!t.exploring) expect(JSON.parse(db.output.join("")).costs.month.amount).toBe("6.00");
  db.do("get-cost-estimate");
  if (!t.exploring) expect(db.output.join("\n")).toContain("$6.00 per month");

  addDatabase(api.state, "theirs");
  const adopted = t.entity(CloudflareD1Database, { name: "theirs", adopt: true });
  adopted.secret("cloudflare-api-token", "t");
  adopted.create();
  adopted.do("costs");
  expect(JSON.parse(adopted.output.join("")).costs.month.amount).toBe("0.00");
});

let contractApi: any;
adoptionContract("a D1 database", {
  entity: CloudflareD1Database,
  // The contract makes its own instances; they read the token as a global secret.
  definition: { ...DEF, "permitted-secrets": { "cloudflare-api-token": true } } as CloudflareD1DatabaseDefinition,
  setup: (t) => {
    contractApi = t.use(cloudflare);
    t.secret("cloudflare-api-token", "t");
  },
  foreign: (_t) => {
    addDatabase(contractApi.state, "app-db");
  },
  exists: (_t) => [...databases(contractApi.state).values()].some((d) => d.name === "app-db"),
  writes: (_t) => contractApi.state.changes.length,
  loseCreate: (_t) => contractApi.fault(`POST ${DB_ROUTE}`, "lost", { times: 1 }),
});
