// Tests for cloudflare-pages-project, run by `monk entity test src/cloudflare`.
//
// The recorded test runs against the real Cloudflare API once and is
// replayed from test/recordings/ after that; see test/recorded.ts for how to
// record it again (a token with Cloudflare Pages:Edit on the account).
import { test, expect, Test } from "monk/test";
import { adoptionContract } from "../../monkec/test/adoption.ts";
import { CloudflarePagesProject, CloudflarePagesProjectDefinition } from "../pages-project.ts";
import { cloudflare } from "./fake-cloudflare.ts";
import { projects, addProject, existsOnceCreated, projectNotFound } from "./fake/pages.ts";
import { API, live, testAccount, token } from "./recorded.ts";

const RECORDED = "recorded: a Pages project is created, changed, read and deleted";

function recordedDef(t: Test): CloudflarePagesProjectDefinition {
  return {
    account_id: testAccount(t),
    name: "monk-test-pages-project",
    production_env_vars: { PUBLIC_GREETING: "hello" },
  };
}

/** Replays answer the project GET with not-found until a create went through. */
function projectState(t: Test): void {
  existsOnceCreated(
    t,
    `POST ${API}/accounts/:account/pages/projects`,
    `GET ${API}/accounts/:account/pages/projects/:name`,
    `DELETE ${API}/accounts/:account/pages/projects/:name`,
    projectNotFound
  );
}

const changes = (t: Test) => t.http.requests().filter((q) => /^(POST|PUT|PATCH|DELETE) /.test(q)).length;

test(RECORDED, (t) => {
  live(t);
  projectState(t);
  const def = recordedDef(t);
  const p = t.entity(CloudflarePagesProject, def);
  token(t, p);
  p.create();
  p.waitReady(5);
  expect(p.state.existing).toBe(false);
  expect(p.state.id).toBe("monk-test-pages-project");
  expect(p.state.subdomain).toMatch(/^monk-test-pages-project.*\.pages\.dev$/);
  expect(p.state.production_branch).toBe("main");

  // Nothing to change: nothing is sent.
  const before = changes(t);
  p.update();
  if (!t.exploring) expect(changes(t)).toBe(before);

  p.redefine({ ...def, production_branch: "release", production_env_vars: { PUBLIC_GREETING: "hi" }, preview_env_vars: { PUBLIC_GREETING: "preview" } });
  p.update();
  if (!t.exploring) expect(p.state.production_branch).toBe("release");

  p.do("list-deployments");
  expect(p.output.join("\n")).toContain("0 deployment(s)");
  p.do("get-info");
  if (!t.exploring) expect(p.output.join("\n")).toContain("preview");

  p.waitDeleted();
  expect(p.state.id).toBeFalsy();
});

test("a Pages project whose create answer was lost is found again and not duplicated", (t) => {
  live(t, RECORDED);
  projectState(t);
  const p = t.entity(CloudflarePagesProject, recordedDef(t));
  token(t, p);
  t.fault(`POST ${API}/accounts/:account/pages/projects`, "lost", { times: 1 });
  p.create();
  expect(p.state.id).toBe("monk-test-pages-project");
  expect(p.state.existing).toBe(false);
  expect(t.http.requests().filter((q) => q.startsWith("POST ")).length).toBe(1);
}, { explore: false });

// The fake API, for what a recording can't show.

const DEF: CloudflarePagesProjectDefinition = { name: "site", production_env_vars: { API: "https://api.example.com" } };

function make(t: Test, def: CloudflarePagesProjectDefinition = DEF) {
  const p = t.entity(CloudflarePagesProject, def);
  p.secret("cloudflare-api-token", "t");
  return p;
}

test("a Pages project is created with the definition's branch and variables", (t) => {
  const api = t.use(cloudflare);
  const p = make(t, { ...DEF, production_branch: "prod", preview_env_vars: { API: "https://staging.example.com" } });
  p.create();
  p.waitReady();
  const live = projects(api.state).get("site");
  expect(live?.production_branch).toBe("prod");
  expect(live?.deployment_configs.production.env_vars.API?.value).toBe("https://api.example.com");
  expect(live?.deployment_configs.preview.env_vars.API?.value).toBe("https://staging.example.com");
  expect(p.state.subdomain).toBe("site.pages.dev");
});

test("a Pages project changed outside Monk is put back, keeping variables the definition doesn't name", (t) => {
  const api = t.use(cloudflare);
  const p = make(t);
  p.create();
  const live = projects(api.state).get("site");
  if (live) {
    live.production_branch = "other";
    live.deployment_configs.production.env_vars.API = { type: "plain_text", value: "changed" };
    live.deployment_configs.production.env_vars.EXTRA = { type: "plain_text", value: "kept" };
  }
  p.update();
  expect(live?.production_branch).toBe("main");
  expect(live?.deployment_configs.production.env_vars.API?.value).toBe("https://api.example.com");
  expect(live?.deployment_configs.production.env_vars.EXTRA?.value).toBe("kept");
});

test("a Pages project deleted outside Monk is made again", (t) => {
  const api = t.use(cloudflare);
  const p = make(t);
  p.create();
  projects(api.state).clear();
  p.update();
  expect(projects(api.state).has("site")).toBe(true);
});

test("renaming a Pages project is refused, and neither project changes", (t) => {
  const api = t.use(cloudflare);
  const p = make(t);
  p.create();
  p.redefine({ ...DEF, name: "site-2" });
  expect(() => p.update()).toThrow();
  expect(projects(api.state).has("site")).toBe(true);
  expect(projects(api.state).has("site-2")).toBe(false);
});

test("deleting a Pages project deletes it by default", (t) => {
  const api = t.use(cloudflare);
  const p = make(t);
  p.create();
  p.delete();
  expect(projects(api.state).has("site")).toBe(false);
  if (!t.exploring) expect(p.output.join("\n")).toContain("Deleted Pages project site");
  expect(p.state.id).toBeFalsy();
});

test("allow_destructive_delete: false keeps the Pages project, and the entity's claim on it, until force-delete", (t) => {
  const api = t.use(cloudflare);
  const p = make(t, { ...DEF, allow_destructive_delete: false });
  p.create();
  expect(() => p.delete()).toThrow(/allow_destructive_delete is false/);
  expect(projects(api.state).has("site")).toBe(true);
  // Still the entity's: running it again needs no adopt.
  expect(p.state.id).toBe("site");
  p.update();
  expect(p.state.existing).toBe(false);
  p.do("force-delete");
  expect(projects(api.state).has("site")).toBe(false);
  expect(p.state.id).toBeFalsy();
});

test("a Pages project lookup that fails is not taken for no project", (t) => {
  const api = t.use(cloudflare);
  const p = make(t);
  api.fault("GET /accounts/:account/pages/projects/:name", 403, { times: 10 });
  expect(() => p.create()).toThrow();
  expect(projects(api.state).size).toBe(0);
});

test("a Pages project that is already gone counts as deleted", (t) => {
  const api = t.use(cloudflare);
  const p = make(t);
  p.create();
  projects(api.state).clear();
  p.delete();
  expect(p.output.join("\n")).toContain("already gone");
  expect(p.state.id).toBeFalsy();
});

test("a Pages project the entity made before Monk 4 stays its own", (t) => {
  const api = t.use(cloudflare);
  const p = make(t);
  p.create();
  // Projects carry no marker: state alone says it is the entity's.
  p.create();
  expect(p.state.existing).toBe(false);
  expect(projects(api.state).size).toBe(1);
});

let contractApi: any;
adoptionContract("a Pages project", {
  entity: CloudflarePagesProject,
  // The contract makes its own instances; they read the token as a global secret.
  definition: { ...DEF, "permitted-secrets": { "cloudflare-api-token": true } } as CloudflarePagesProjectDefinition,
  setup: (t) => {
    contractApi = t.use(cloudflare);
    t.secret("cloudflare-api-token", "t");
  },
  foreign: (_t) => {
    addProject(contractApi.state, "site");
  },
  exists: (_t) => projects(contractApi.state).has("site"),
  writes: (_t) => contractApi.state.changes.length,
  loseCreate: (_t) => contractApi.fault("POST /accounts/:account/pages/projects", "lost", { times: 1 }),
});
