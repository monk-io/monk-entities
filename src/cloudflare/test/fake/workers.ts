// Workers in the fake Cloudflare API (see ../fake-cloudflare.ts): scripts
// (multipart upload, settings, tags), their schedules and secrets, the
// account's workers.dev subdomain, zone routes and custom domains. Per-script
// usage for cost estimates is planted in usage() and served by analytics.ts.
import { Request, json, text } from "monk/test";
import { CFState, Route, store, newId, ok, fail, paged, zoneOf } from "./core.ts";

export interface FakeScript {
  id: string;
  tags: string[];
  created_on: string;
  modified_on: string;
  etag: string;
  handlers: string[];
  compatibility_date?: string;
  /** The uploaded module's source. */
  code: string;
  crons: string[];
  /** Secret bindings: name -> value. */
  secrets: Map<string, string>;
  /** Durable Object classes the script exports (named_handlers with "class"). */
  classes?: string[];
  /** Deployments, oldest first (the API lists them newest first). */
  deployments?: FakeDeployment[];
}

export interface FakeDeployment {
  id: string;
  source: string;
  annotations: Record<string, string>;
  versions: Array<{ version_id: string; percentage: number }>;
}

/** Records a deployment of a new version of the script, as an upload, a secret change or a wrangler deploy makes one. */
export function addDeployment(st: CFState, s: FakeScript, triggeredBy: string, versionId?: string): FakeDeployment {
  const d: FakeDeployment = {
    id: newId(st),
    source: triggeredBy === "secret" ? "api" : "wrangler",
    annotations: { "workers/triggered_by": triggeredBy },
    versions: [{ version_id: versionId ?? newId(st), percentage: 100 }],
  };
  s.deployments = [...(s.deployments ?? []), d];
  return d;
}

/** A Durable Object namespace, as GET /workers/durable_objects/namespaces lists it. */
export interface FakeNamespace {
  id: string;
  name: string;
  script: string;
  class: string;
  use_sqlite: boolean;
  use_containers?: boolean;
}

export function namespaces(st: CFState): Map<string, FakeNamespace> {
  return store<FakeNamespace>(st, "do_namespaces");
}

/**
 * Adds a Durable Object class to a script with its namespace, as a deploy
 * that exports the class makes it; withContainers marks the namespace as one
 * a container application runs behind.
 */
export function addNamespace(st: CFState, script: string, cls: string, withContainers = false): FakeNamespace {
  const s = scripts(st).get(script);
  if (s) s.classes = [...(s.classes ?? []), cls];
  const ns: FakeNamespace = { id: newId(st), name: `${script}_${cls}`, script, class: cls, use_sqlite: true, ...(withContainers ? { use_containers: true } : {}) };
  namespaces(st).set(ns.id, ns);
  return ns;
}

export interface FakeWorkersRoute {
  id: string;
  zone_id: string;
  pattern: string;
  script: string;
}

export interface FakeDomain {
  id: string;
  hostname: string;
  service: string;
  environment: string;
  zone_id: string;
  zone_name: string;
}

export function scripts(st: CFState): Map<string, FakeScript> {
  return store<FakeScript>(st, "workers_scripts");
}

export function workersRoutes(st: CFState): Map<string, FakeWorkersRoute> {
  return store<FakeWorkersRoute>(st, "workers_routes");
}

export function domains(st: CFState): Map<string, FakeDomain> {
  return store<FakeDomain>(st, "workers_domains");
}

/** Requests and CPU microseconds the analytics query answers with, by script. */
export function usage(st: CFState): Map<string, { requests: number; cpuTimeUs: number }> {
  return store(st, "workers_usage");
}

/** Adds a script to the fake, as someone else uploaded it. */
export function addScript(st: CFState, id: string, more: Partial<FakeScript> = {}): FakeScript {
  const s: FakeScript = {
    id,
    tags: [],
    created_on: "2025-01-01T00:00:00Z",
    modified_on: "2025-01-01T00:00:00Z",
    etag: newId(st),
    handlers: ["fetch"],
    code: "",
    crons: [],
    secrets: new Map(),
    ...more,
  };
  scripts(st).set(id, s);
  return s;
}

export function addWorkersRoute(st: CFState, zoneId: string, pattern: string, script: string): FakeWorkersRoute {
  const r = { id: newId(st), zone_id: zoneId, pattern, script };
  workersRoutes(st).set(r.id, r);
  return r;
}

export function addDomain(st: CFState, d: Omit<FakeDomain, "id">): FakeDomain {
  const full = { id: newId(st) + "00000000", ...d };
  domains(st).set(full.id, full);
  return full;
}

function routeView(r: FakeWorkersRoute) {
  return { id: r.id, pattern: r.pattern, script: r.script, request_limit_fail_open: false };
}

const noScript = () => fail(404, 10007, "This Worker does not exist on your account.");

function scriptView(s: FakeScript) {
  return {
    id: s.id,
    tags: s.tags,
    created_on: s.created_on,
    modified_on: s.modified_on,
    etag: s.etag,
    handlers: s.handlers,
    named_handlers: (s.classes ?? []).map((name) => ({ name, handlers: ["class"] })),
    usage_model: "standard",
  };
}

/** The metadata part and the module of a multipart script upload. */
function parseUpload(req: Request): { metadata: any; code: string } | undefined {
  const ct = String(req.headers?.["Content-Type"] ?? req.headers?.["content-type"] ?? "");
  const m = ct.match(/boundary=(.+)$/);
  if (!m) return undefined;
  const parts = String(req.body ?? "").split(`--${m[1]}`);
  let metadata: any;
  let code = "";
  for (const p of parts) {
    const at = p.indexOf("\r\n\r\n");
    if (at < 0) continue;
    const head = p.slice(0, at);
    const content = p.slice(at + 4).replace(/\r\n$/, "");
    if (/name="metadata"/.test(head)) metadata = JSON.parse(content);
    else if (/filename=/.test(head)) code = content;
  }
  return metadata ? { metadata, code } : undefined;
}

export function routes(st: CFState): Record<string, Route> {
  const S = "/accounts/:account/workers/scripts";
  return {
    [`GET ${S}`]: (req) => paged(req, [...scripts(st).values()].map(scriptView)),
    [`PUT ${S}/:name`]: (req) => {
      const up = parseUpload(req);
      if (!up) return fail(400, 10021, "Uploaded script must be multipart with metadata");
      const now = "2025-06-01T00:00:00Z";
      let s = scripts(st).get(req.params.name);
      const handlers = ["fetch", "queue", "scheduled"].filter((h) => up.code.includes(`${h}(`));
      if (!s) {
        s = addScript(st, req.params.name, { created_on: now });
        // Tags are set by the first upload that names them; later uploads without tags keep them.
      }
      if (Array.isArray(up.metadata.tags)) s.tags = up.metadata.tags.slice();
      s.code = up.code;
      s.handlers = handlers;
      s.modified_on = now;
      s.etag = newId(st);
      s.compatibility_date = up.metadata.compatibility_date;
      addDeployment(st, s, "upload");
      st.changes.push(`PUT script ${s.id}`);
      return ok({ ...scriptView(s), entry_point: up.metadata.main_module });
    },
    [`GET ${S}/:name/settings`]: (req) => {
      const s = scripts(st).get(req.params.name);
      return s ? ok({ tags: s.tags, compatibility_date: s.compatibility_date, bindings: [] }) : noScript();
    },
    [`DELETE ${S}/:name`]: (req) => {
      const s = scripts(st).get(req.params.name);
      if (!s) return noScript();
      scripts(st).delete(s.id);
      // Its Durable Object namespaces go with it; container applications don't (see containers.ts).
      for (const ns of [...namespaces(st).values()]) if (ns.script === s.id) namespaces(st).delete(ns.id);
      st.changes.push(`DELETE script ${s.id}`);
      return ok({ id: s.etag });
    },
    [`GET ${S}/:name/tags`]: (req) => {
      const s = scripts(st).get(req.params.name);
      return s ? ok(s.tags) : noScript();
    },
    [`PUT ${S}/:name/tags`]: (req) => {
      const s = scripts(st).get(req.params.name);
      if (!s) return noScript();
      s.tags = (req.json() as string[]).slice();
      st.changes.push(`PUT tags ${s.id}`);
      return ok(s.tags);
    },
    [`GET ${S}/:name/schedules`]: (req) => {
      const s = scripts(st).get(req.params.name);
      return s ? ok({ schedules: s.crons.map((cron) => ({ cron })) }) : noScript();
    },
    [`PUT ${S}/:name/schedules`]: (req) => {
      const s = scripts(st).get(req.params.name);
      if (!s) return noScript();
      const body = req.json() as Array<{ cron: string }>;
      if (body.length && !s.handlers.includes("scheduled")) {
        return fail(400, 10021, "Script does not have a scheduled handler");
      }
      s.crons = body.map((b) => b.cron);
      st.changes.push(`PUT schedules ${s.id} [${s.crons.join(", ")}]`);
      return ok({ schedules: s.crons.map((cron) => ({ cron })) });
    },
    [`GET ${S}/:name/secrets`]: (req) => {
      const s = scripts(st).get(req.params.name);
      return s ? ok([...s.secrets.keys()].map((name) => ({ name, type: "secret_text" }))) : noScript();
    },
    [`PUT ${S}/:name/secrets`]: (req) => {
      const s = scripts(st).get(req.params.name);
      if (!s) return noScript();
      const b = req.json() as { name: string; text: string; type: string };
      s.secrets.set(b.name, b.text);
      addDeployment(st, s, "secret");
      st.changes.push(`PUT secret ${s.id} ${b.name}`);
      return ok({ name: b.name, type: "secret_text" });
    },
    [`GET ${S}/:name/secrets/:secret`]: (req) => {
      const s = scripts(st).get(req.params.name);
      if (!s) return noScript();
      const name = decodeURIComponent(req.params.secret);
      return s.secrets.has(name) ? ok({ name, type: "secret_text" }) : fail(404, 10056, `Binding '${name}' not found.`);
    },
    [`DELETE ${S}/:name/secrets/:secret`]: (req) => {
      const s = scripts(st).get(req.params.name);
      if (!s) return noScript();
      const name = decodeURIComponent(req.params.secret);
      if (!s.secrets.has(name)) return fail(404, 10056, `Binding '${name}' not found.`);
      s.secrets.delete(name);
      st.changes.push(`DELETE secret ${s.id} ${name}`);
      return ok(null);
    },
    "GET /accounts/:account/workers/subdomain": () => ok({ subdomain: "test-account" }),
    "GET /accounts/:account/workers/durable_objects/namespaces": (req) => paged(req, [...namespaces(st).values()]),
    [`GET ${S}/:name/deployments`]: (req) => {
      const s = scripts(st).get(req.params.name);
      if (!s) return noScript();
      return ok({ deployments: (s.deployments ?? []).slice().reverse() });
    },

    "GET /zones/:zone/workers/routes": (req) => {
      if (!zoneOf(st, req.params.zone)) return fail(404, 7003, "Could not route to /zones");
      return ok([...workersRoutes(st).values()].filter((r) => r.zone_id === req.params.zone).map(routeView));
    },
    "POST /zones/:zone/workers/routes": (req) => {
      if (!zoneOf(st, req.params.zone)) return fail(404, 7003, "Could not route to /zones");
      const b = req.json() as { pattern: string; script: string };
      const clash = [...workersRoutes(st).values()].find((r) => r.zone_id === req.params.zone && r.pattern === b.pattern);
      if (clash) return fail(409, 10020, `A route with the same pattern already exists (used by Worker: ${clash.script}).`);
      const r = addWorkersRoute(st, req.params.zone, b.pattern, b.script);
      st.changes.push(`POST route ${r.pattern}`);
      return ok(routeView(r));
    },
    "GET /zones/:zone/workers/routes/:id": (req) => {
      const r = workersRoutes(st).get(req.params.id);
      return r && r.zone_id === req.params.zone ? ok(routeView(r)) : fail(404, 10009, "The route you are trying to access does not exist.");
    },
    "PUT /zones/:zone/workers/routes/:id": (req) => {
      const r = workersRoutes(st).get(req.params.id);
      if (!r || r.zone_id !== req.params.zone) return fail(404, 10009, "The route you are trying to access does not exist.");
      const b = req.json() as { pattern: string; script: string };
      r.pattern = b.pattern;
      r.script = b.script;
      st.changes.push(`PUT route ${r.pattern}`);
      return ok(routeView(r));
    },
    "DELETE /zones/:zone/workers/routes/:id": (req) => {
      const r = workersRoutes(st).get(req.params.id);
      if (!r || r.zone_id !== req.params.zone) return fail(404, 10009, "The route you are trying to access does not exist.");
      workersRoutes(st).delete(r.id);
      st.changes.push(`DELETE route ${r.pattern}`);
      return ok({ id: r.id });
    },

    "GET /accounts/:account/workers/domains": (req) => {
      const h = req.query?.hostname;
      return paged(req, [...domains(st).values()].filter((d) => !h || d.hostname === h));
    },
    "PUT /accounts/:account/workers/domains": (req) => {
      const b = req.json() as { hostname: string; service: string; environment?: string; zone_id?: string; zone_name?: string };
      const zone = b.zone_id ? zoneOf(st, b.zone_id) : [...st.zones.values()].find((z) => (b.zone_name ? z.name === b.zone_name : b.hostname.endsWith(z.name)));
      if (!zone) return fail(400, 100117, "Zone not found for hostname");
      if (!scripts(st).has(b.service)) return noScript();
      let d = [...domains(st).values()].find((x) => x.hostname === b.hostname);
      if (!d) d = addDomain(st, { hostname: b.hostname, service: b.service, environment: b.environment ?? "production", zone_id: zone.id, zone_name: zone.name });
      d.service = b.service;
      d.environment = b.environment ?? "production";
      st.changes.push(`PUT domain ${d.hostname} ${d.service}`);
      return ok(d);
    },
    "GET /accounts/:account/workers/domains/:id": (req) => {
      const d = domains(st).get(req.params.id);
      return d ? ok(d) : fail(404, 100114, `Origin '${req.params.id}' not found.`);
    },
    "DELETE /accounts/:account/workers/domains/:id": (req) => {
      const d = domains(st).get(req.params.id);
      if (!d) return fail(404, 100114, `Origin '${req.params.id}' not found.`);
      domains(st).delete(d.id);
      st.changes.push(`DELETE domain ${d.hostname}`);
      return text(204, "");
    },
  };
}

