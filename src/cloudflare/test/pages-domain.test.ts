// Tests for cloudflare-pages-domain, run by `monk entity test src/cloudflare`.
//
// The recorded test runs against the real Cloudflare API once and is
// replayed from test/recordings/ after that; see test/recorded.ts for how to
// record it again (a token with Cloudflare Pages:Edit on the account and
// DNS:Edit on the test zone). It makes a Pages project, the CNAME record the
// domain needs, and the domain, and waits for Cloudflare to validate it.
import { test, expect, Test } from "monk/test";
import { adoptionContract } from "../../monkec/test/adoption.ts";
import { CloudflarePagesDomain, CloudflarePagesDomainDefinition } from "../pages-domain.ts";
import { CloudflarePagesProject } from "../pages-project.ts";
import { CloudflareDNSRecord } from "../dns-record.ts";
import { cloudflare } from "./fake-cloudflare.ts";
import { projects, domains, addProject, addDomain, existsOnceCreated, projectNotFound, domainNotFound } from "./fake/pages.ts";
import { API, live, testZone, testAccount, token, rememberCreated } from "./recorded.ts";

const RECORDED = "recorded: a Pages domain is attached, validated and detached";

const PROJECT = "monk-test-pages-project";

/** Replays answer the project and domain GETs with not-found until their creates went through. */
function pagesState(t: Test): void {
  const p = `${API}/accounts/:account/pages/projects`;
  existsOnceCreated(t, `POST ${p}`, `GET ${p}/:name`, `DELETE ${p}/:name`, projectNotFound);
  existsOnceCreated(t, `POST ${p}/:name/domains`, `GET ${p}/:name/domains/:domain`, `DELETE ${p}/:name/domains/:domain`, domainNotFound);
}

function recordedSetup(t: Test, from?: string) {
  live(t, from);
  pagesState(t);
  rememberCreated(t, "POST /zones/:zone/dns_records", "GET /zones/:zone/dns_records");
  const account = testAccount(t);
  const zone = testZone(t);
  const project = t.entity(CloudflarePagesProject, { account_id: account, name: PROJECT });
  token(t, project);
  const record = t.entity(CloudflareDNSRecord, {
    zone_name: zone,
    record_type: "CNAME",
    name: "monk-test-pages",
    content: `${PROJECT}.pages.dev`,
    proxied: true,
  });
  token(t, record);
  const def: CloudflarePagesDomainDefinition = {
    account_id: account,
    project_name: PROJECT,
    domain: `monk-test-pages.${zone}`,
  };
  return { project, record, def };
}

const changes = (t: Test) => t.http.requests().filter((q) => /^(POST|PUT|PATCH|DELETE) /.test(q)).length;

test(RECORDED, (t) => {
  const { project, record, def } = recordedSetup(t);
  project.create();
  project.waitReady(5);
  record.create();
  const d = t.entity(CloudflarePagesDomain, def);
  token(t, d);
  d.create();
  expect(d.state.existing).toBe(false);
  expect(d.state.id).toBe(def.domain);
  expect(d.state.project_name).toBe(PROJECT);
  d.waitReady(40, 10);
  expect(d.state.status).toBe("active");

  // Nothing to change: nothing is sent.
  const before = changes(t);
  d.update();
  if (!t.exploring) expect(changes(t)).toBe(before);

  d.do("retry-validation");
  expect(d.output.join("\n")).toContain("nothing to validate again");
  d.do("get-info");
  expect(d.output.join("\n")).toContain(def.domain);

  d.waitDeleted();
  expect(d.state.id).toBeFalsy();
  record.waitDeleted();
  project.waitDeleted();
});

test("a Pages domain whose create answer was lost is found again and not attached twice", (t) => {
  const { project, record, def } = recordedSetup(t, RECORDED);
  project.create();
  record.create();
  const d = t.entity(CloudflarePagesDomain, def);
  token(t, d);
  t.fault(`POST ${API}/accounts/:account/pages/projects/:name/domains`, "lost", { times: 1 });
  d.create();
  expect(d.state.id).toBe(def.domain);
  expect(d.state.existing).toBe(false);
  expect(t.http.requests().filter((q) => q.startsWith("POST ") && q.includes("/domains")).length).toBe(1);
}, { explore: false });

// The fake API, for what a recording can't show.

const DEF: CloudflarePagesDomainDefinition = { project_name: "site", domain: "www.example.com" };

function setup(t: Test) {
  const api = t.use(cloudflare);
  addProject(api.state, "site");
  return api;
}

function make(t: Test, def: CloudflarePagesDomainDefinition = DEF) {
  const d = t.entity(CloudflarePagesDomain, def);
  d.secret("cloudflare-api-token", "t");
  return d;
}

test("a Pages domain is ready only once Cloudflare reports it active", (t) => {
  const api = setup(t);
  const d = make(t);
  d.create();
  expect(() => d.checkReadiness()).toThrow();
  expect(d.output.join("\n")).toContain("pending");
  const live = domains(api.state).get("site/www.example.com");
  if (live) live.status = "active";
  d.waitReady();
  expect(d.state.status).toBe("active");
});

test("retry-validation asks Cloudflare to check a pending Pages domain again", (t) => {
  const api = setup(t);
  const d = make(t);
  d.create();
  d.do("retry-validation");
  expect(d.output.join("\n")).toContain("validate www.example.com again");
  expect(api.state.changes).toContain("PATCH pages_domains www.example.com");
  // Not explored: asking again after a lost answer just asks twice, which is harmless.
}, { explore: false });

test("a Pages domain detached outside Monk is attached again", (t) => {
  const api = setup(t);
  const d = make(t);
  d.create();
  domains(api.state).clear();
  d.update();
  expect(domains(api.state).has("site/www.example.com")).toBe(true);
});

test("a Pages domain moved to another project or name is detached from the old one", (t) => {
  const api = setup(t);
  addProject(api.state, "site2");
  const d = make(t);
  d.create();
  d.redefine({ ...DEF, project_name: "site2" });
  d.update();
  expect(domains(api.state).has("site/www.example.com")).toBe(false);
  expect(domains(api.state).has("site2/www.example.com")).toBe(true);
  d.redefine({ ...DEF, project_name: "site2", domain: "app.example.com" });
  d.update();
  expect([...domains(api.state).keys()]).toEqual(["site2/app.example.com"]);
});

test("with allow_destructive_delete: false a Pages domain is not detached to move it, until force-delete", (t) => {
  const api = setup(t);
  addProject(api.state, "site2");
  const d = make(t, { ...DEF, allow_destructive_delete: false });
  d.create();
  d.redefine({ ...DEF, allow_destructive_delete: false, project_name: "site2" });
  expect(() => d.update()).toThrow(/allow_destructive_delete/);
  expect([...domains(api.state).keys()]).toEqual(["site/www.example.com"]);
  d.do("force-delete");
  d.update();
  expect([...domains(api.state).keys()]).toEqual(["site2/www.example.com"]);
});

test("deleting a Pages domain detaches it by default", (t) => {
  const api = setup(t);
  const d = make(t);
  d.create();
  d.delete();
  expect(domains(api.state).size).toBe(0);
  if (!t.exploring) expect(d.output.join("\n")).toContain("Detached Pages domain www.example.com");
  expect(d.state.id).toBeFalsy();
});

test("allow_destructive_delete: false keeps the Pages domain, and the entity's claim on it, until force-delete", (t) => {
  const api = setup(t);
  const d = make(t, { ...DEF, allow_destructive_delete: false });
  d.create();
  expect(() => d.delete()).toThrow(/allow_destructive_delete is false/);
  expect(domains(api.state).size).toBe(1);
  expect(d.state.id).toBe("www.example.com");
  d.update();
  expect(d.state.existing).toBe(false);
  d.do("force-delete");
  expect(domains(api.state).size).toBe(0);
});

test("force-delete detaches a Pages domain", (t) => {
  const api = setup(t);
  const d = make(t, { ...DEF, allow_destructive_delete: false });
  d.create();
  d.do("force-delete");
  expect(domains(api.state).size).toBe(0);
});

test("a Pages domain lookup that fails is not taken for no domain", (t) => {
  const api = setup(t);
  const d = make(t);
  api.fault("GET /accounts/:account/pages/projects/:name/domains/:domain", 403, { times: 10 });
  expect(() => d.create()).toThrow();
  expect(domains(api.state).size).toBe(0);
});

test("a Pages domain that is already gone counts as deleted", (t) => {
  const api = setup(t);
  const d = make(t);
  d.create();
  domains(api.state).clear();
  d.delete();
  expect(d.output.join("\n")).toContain("already gone");
  expect(d.state.id).toBeFalsy();
});

test("a Pages domain the entity attached before Monk 4 stays its own", (t) => {
  const api = setup(t);
  const d = make(t);
  d.create();
  // Domains carry no marker: state alone says it is the entity's.
  d.create();
  expect(d.state.existing).toBe(false);
  expect(domains(api.state).size).toBe(1);
  expect(projects(api.state).get("site")?.domains).toEqual(["www.example.com"]);
});

let contractApi: any;
adoptionContract("a Pages domain", {
  entity: CloudflarePagesDomain,
  // The contract makes its own instances; they read the token as a global secret.
  definition: { ...DEF, "permitted-secrets": { "cloudflare-api-token": true } } as CloudflarePagesDomainDefinition,
  setup: (t) => {
    contractApi = t.use(cloudflare);
    addProject(contractApi.state, "site");
    t.secret("cloudflare-api-token", "t");
  },
  foreign: (_t) => {
    addDomain(contractApi.state, "site", "www.example.com");
  },
  exists: (_t) => domains(contractApi.state).has("site/www.example.com"),
  writes: (_t) => contractApi.state.changes.length,
  loseCreate: (_t) => contractApi.fault("POST /accounts/:account/pages/projects/:name/domains", "lost", { times: 1 }),
});
