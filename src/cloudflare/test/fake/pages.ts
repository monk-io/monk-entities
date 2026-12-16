// Pages in the fake Cloudflare API (see ../fake-cloudflare.ts):
// /accounts/:account/pages/projects and their custom domains.
import { Request, Response, Test } from "monk/test";
import { CFState, Route, store, newId, ok, fail, paged } from "./core.ts";

type EnvVars = Record<string, { type: string; value: string }>;

export interface FakeProject {
  id: string;
  name: string;
  subdomain: string;
  production_branch: string;
  created_on: string;
  domains: string[];
  latest_deployment: null;
  deployment_configs: { production: { env_vars: EnvVars }; preview: { env_vars: EnvVars } };
}

export interface FakeDomain {
  id: string;
  name: string;
  project: string;
  status: string;
  verification_data: { status: string; error_message?: string };
  validation_data: { status: string; method: string; error_message?: string };
  created_on: string;
}

export function projects(st: CFState): Map<string, FakeProject> {
  return store<FakeProject>(st, "pages_projects");
}

/** Domains by "<project>/<domain>". */
export function domains(st: CFState): Map<string, FakeDomain> {
  return store<FakeDomain>(st, "pages_domains");
}

/** Adds a project to the fake, as someone else made it. */
export function addProject(st: CFState, name: string, p: Partial<FakeProject> = {}): FakeProject {
  const proj: FakeProject = {
    id: newId(st),
    name,
    subdomain: `${name}.pages.dev`,
    production_branch: "main",
    created_on: "2026-01-01T00:00:00Z",
    domains: [],
    latest_deployment: null,
    deployment_configs: { production: { env_vars: {} }, preview: { env_vars: {} } },
    ...p,
  };
  projects(st).set(name, proj);
  return proj;
}

/** Attaches a domain to a fake project, as someone else did. */
export function addDomain(st: CFState, project: string, name: string, status = "active"): FakeDomain {
  const d: FakeDomain = {
    id: newId(st),
    name,
    project,
    status,
    verification_data: { status },
    validation_data: { status, method: "http" },
    created_on: "2026-01-01T00:00:00Z",
  };
  domains(st).set(`${project}/${name}`, d);
  projects(st).get(project)?.domains.push(name);
  return d;
}

function mergeEnv(into: EnvVars, from: Record<string, { type?: string; value?: string } | null> | undefined): void {
  for (const [k, v] of Object.entries(from ?? {})) {
    if (v === null) delete into[k];
    else into[k] = { type: v.type ?? "plain_text", value: v.value ?? "" };
  }
}

export const projectNotFound = () =>
  fail(404, 8000007, "Project not found. The specified project name does not match any of your existing projects.");
export const domainNotFound = () => fail(404, 8000018, "Domain not found.");

export function routes(st: CFState): Record<string, Route> {
  const noProject = projectNotFound;
  const noDomain = domainNotFound;
  const base = "/accounts/:account/pages/projects";
  return {
    [`GET ${base}`]: (req: Request) => paged(req, [...projects(st).values()]),
    [`POST ${base}`]: (req: Request) => {
      const b = req.json();
      if (projects(st).has(b.name)) return fail(409, 8000002, "A project with this name already exists. Choose a different project name.");
      const p = addProject(st, b.name, { production_branch: b.production_branch ?? "main" });
      mergeEnv(p.deployment_configs.production.env_vars, b.deployment_configs?.production?.env_vars);
      mergeEnv(p.deployment_configs.preview.env_vars, b.deployment_configs?.preview?.env_vars);
      st.changes.push(`POST pages_projects ${p.name}`);
      return ok(p);
    },
    [`GET ${base}/:name`]: (req: Request) => {
      const p = projects(st).get(req.params.name);
      return p ? ok(p) : noProject();
    },
    [`PATCH ${base}/:name`]: (req: Request) => {
      const p = projects(st).get(req.params.name);
      if (!p) return noProject();
      const b = req.json();
      if (b.production_branch) p.production_branch = b.production_branch;
      mergeEnv(p.deployment_configs.production.env_vars, b.deployment_configs?.production?.env_vars);
      mergeEnv(p.deployment_configs.preview.env_vars, b.deployment_configs?.preview?.env_vars);
      st.changes.push(`PATCH pages_projects ${p.name}`);
      return ok(p);
    },
    [`DELETE ${base}/:name`]: (req: Request) => {
      const p = projects(st).get(req.params.name);
      if (!p) return noProject();
      projects(st).delete(p.name);
      for (const k of [...domains(st).keys()]) if (k.startsWith(`${p.name}/`)) domains(st).delete(k);
      st.changes.push(`DELETE pages_projects ${p.name}`);
      return ok(null);
    },
    [`GET ${base}/:name/deployments`]: (req: Request) => (projects(st).has(req.params.name) ? paged(req, []) : noProject()),
    [`GET ${base}/:name/domains`]: (req: Request) => {
      if (!projects(st).has(req.params.name)) return noProject();
      return paged(req, [...domains(st).values()].filter((d) => d.project === req.params.name));
    },
    [`POST ${base}/:name/domains`]: (req: Request) => {
      const p = projects(st).get(req.params.name);
      if (!p) return noProject();
      const name = req.json().name;
      if ([...domains(st).values()].some((d) => d.name === name)) return fail(409, 8000018, "You have already added this custom domain.");
      const d = addDomain(st, p.name, name, "pending");
      st.changes.push(`POST pages_domains ${name}`);
      return ok(d);
    },
    [`GET ${base}/:name/domains/:domain`]: (req: Request) => {
      if (!projects(st).has(req.params.name)) return noProject();
      const d = domains(st).get(`${req.params.name}/${req.params.domain}`);
      return d ? ok(d) : noDomain();
    },
    [`PATCH ${base}/:name/domains/:domain`]: (req: Request) => {
      if (!projects(st).has(req.params.name)) return noProject();
      const d = domains(st).get(`${req.params.name}/${req.params.domain}`);
      if (!d) return noDomain();
      st.changes.push(`PATCH pages_domains ${d.name}`);
      return ok(d);
    },
    [`DELETE ${base}/:name/domains/:domain`]: (req: Request) => {
      const p = projects(st).get(req.params.name);
      if (!p) return noProject();
      const key = `${req.params.name}/${req.params.domain}`;
      if (!domains(st).has(key)) return noDomain();
      domains(st).delete(key);
      p.domains = p.domains.filter((x) => x !== req.params.domain);
      st.changes.push(`DELETE pages_domains ${req.params.domain}`);
      return ok(null);
    },
  };
}

/**
 * For recorded tests: a recording holds what Cloudflare answered, not what
 * it holds, so a GET by name after a create that never went through would
 * take the next recorded answer (the resource). This answers GETs on
 * getRoute with notFound until a create on createRoute went through (or
 * after a delete on deleteRoute did), and skips recorded not-found answers
 * once it has. Routes are "METHOD <full url pattern>".
 */
export function existsOnceCreated(t: Test, createRoute: string, getRoute: string, deleteRoute: string, notFound: () => Response): void {
  if (t.live) return; // the real API holds what it holds
  let made = false;
  t.http.use(createRoute, (_req, next) => {
    const r = next();
    if (r.status < 300) made = true;
    return r;
  });
  t.http.use(deleteRoute, (_req, next) => {
    const r = next();
    if (r.status < 300) made = false;
    return r;
  });
  t.http.use(getRoute, (_req, next) => {
    if (!made) return notFound();
    let r = next();
    for (let i = 0; i < 5 && r.status === 404; i++) r = next();
    return r;
  });
}
