// Cloudflare Containers in the fake Cloudflare API (wrangler deploy makes
// applications; tests add them with addApplication, and entities delete them):
// /accounts/:account/containers/applications[/:id[/rollouts|/instances]].
// Shapes follow what the real API answered for a lite nginx application.
import { Request } from "monk/test";
import { CFState, Route, store, ok, fail, ACCOUNT } from "./core.ts";

export interface FakeApplication {
  id: string;
  name: string;
  account_id: string;
  version: number;
  scheduling_policy: string;
  instances: number;
  max_instances: number;
  active_rollout_id?: string | null;
  configuration: {
    image: string;
    vcpu: number;
    memory: string;
    memory_mib: number;
    disk: { size_mb: number; size: string };
  };
  durable_objects: { namespace_id: string };
  health: {
    errors: unknown[];
    instances: { active: number; assigned: number; healthy: number; stopped: number; failed: number; scheduling: number; starting: number };
  };
}

export interface FakeRollout {
  id: string;
  created_at: string;
  last_updated_at: string;
  description: string;
  status: string;
  kind: string;
  strategy: string;
  current_version: number;
  target_version: number;
  progress: { total_steps: number; current_step: number; updated_instances: number; total_instances: number };
}

export interface FakeInstance {
  id: string;
  application_id: string;
  started_at: string;
  status: { state: string; updated_at: string };
  location: { name: string; region: string };
  image: string;
  name: string;
}

export function applications(st: CFState): Map<string, FakeApplication> {
  return store<FakeApplication>(st, "container_applications");
}

export function rollouts(st: CFState): Map<string, FakeRollout[]> {
  return store<FakeRollout[]>(st, "container_rollouts");
}

export function instances(st: CFState): Map<string, FakeInstance[]> {
  return store<FakeInstance[]>(st, "container_instances");
}

function uuid(st: CFState): string {
  st.seq++;
  const h = st.seq.toString(16).padStart(12, "0");
  return `00000000-0000-4000-8000-${h}`;
}

/** Adds an application, as a wrangler deploy makes it (lite, healthy, no rollout yet). */
export function addApplication(st: CFState, name: string, over: Partial<FakeApplication> = {}): FakeApplication {
  const app: FakeApplication = {
    id: uuid(st),
    name,
    account_id: ACCOUNT,
    version: 1,
    scheduling_policy: "default",
    instances: 1,
    max_instances: 1,
    configuration: { image: "docker.io/library/nginx:alpine", vcpu: 0.0625, memory: "256MiB", memory_mib: 256, disk: { size_mb: 2000, size: "2GB" } },
    durable_objects: { namespace_id: "aa9aef5b9afc47aebf2d5163edb0d9f2" },
    health: { errors: [], instances: { active: 0, assigned: 0, healthy: 1, stopped: 0, failed: 0, scheduling: 0, starting: 0 } },
    ...over,
  };
  applications(st).set(app.id, app);
  return app;
}

/** Starts a rollout of an application to a new image; finish it with finishRollout. */
export function startRollout(st: CFState, app: FakeApplication, image: string): FakeRollout {
  const r: FakeRollout = {
    id: uuid(st),
    created_at: new Date(Date.UTC(2026, 0, 1, 0, 0, st.seq)).toISOString(),
    last_updated_at: new Date(Date.UTC(2026, 0, 1, 0, 0, st.seq)).toISOString(),
    description: "Progressive update",
    status: "progressing",
    kind: "full_auto",
    strategy: "rolling",
    current_version: app.version,
    target_version: app.version + 1,
    progress: { total_steps: 1, current_step: 1, updated_instances: 0, total_instances: app.instances },
  };
  const list = rollouts(st).get(app.id) ?? [];
  list.push(r);
  rollouts(st).set(app.id, list);
  app.active_rollout_id = r.id;
  (app as any).pending_image = image;
  return r;
}

export function finishRollout(st: CFState, app: FakeApplication, status = "completed"): void {
  const list = rollouts(st).get(app.id) ?? [];
  const r = list[list.length - 1];
  if (!r) return;
  r.status = status;
  r.progress.updated_instances = r.progress.total_instances;
  app.active_rollout_id = null;
  if (status === "completed") {
    app.version = r.target_version;
    app.configuration.image = (app as any).pending_image ?? app.configuration.image;
  }
  delete (app as any).pending_image;
}

/** Adds a running instance (a Durable Object started the container). */
export function addInstance(st: CFState, app: FakeApplication, name: string): FakeInstance {
  const i: FakeInstance = {
    id: uuid(st).replace(/-/g, "").padEnd(64, "0"),
    application_id: app.id,
    started_at: "2026-01-01T00:00:00Z",
    status: { state: "running", updated_at: "2026-01-01T00:00:10Z" },
    location: { name: "iad19", region: "ENAM" },
    image: app.configuration.image,
    name,
  };
  const list = instances(st).get(app.id) ?? [];
  list.push(i);
  instances(st).set(app.id, list);
  app.health.instances.active++;
  return i;
}

export function routes(st: CFState): Record<string, Route> {
  const missingAccount = (id: string) => fail(404, 7003, `Could not route to /accounts/${id}/containers, perhaps your object identifier is invalid?`);
  const missingApp = () => fail(404, 1000, "application not found");
  const known = (req: Request) => st.accounts.some((a) => a.id === req.params.account);
  const app = (req: Request) => {
    const a = applications(st).get(req.params.id);
    return a && a.account_id === req.params.account ? a : undefined;
  };
  return {
    "GET /accounts/:account/containers/applications": (req: Request) => {
      if (!known(req)) return missingAccount(req.params.account);
      const name = req.query?.name;
      const all = [...applications(st).values()].filter((a) => a.account_id === req.params.account && (!name || a.name === name));
      return ok(all);
    },
    "GET /accounts/:account/containers/applications/:id": (req: Request) => {
      const a = app(req);
      return a ? ok(a) : missingApp();
    },
    "DELETE /accounts/:account/containers/applications/:id": (req: Request) => {
      const a = app(req);
      // As the real API answers an unknown application: 404 with code 1609.
      if (!a) return fail(404, 1609, '{"error":"APPLICATION_NOT_FOUND"}');
      applications(st).delete(a.id);
      st.changes.push(`DELETE container application ${a.name}`);
      return ok({ message: `Application ${a.id} has been deleted. It might take a while for all the app instances to completely shutdown.` });
    },
    "GET /accounts/:account/containers/applications/:id/rollouts": (req: Request) => {
      const a = app(req);
      return a ? ok(rollouts(st).get(a.id) ?? []) : missingApp();
    },
    "GET /accounts/:account/containers/applications/:id/instances": (req: Request) => {
      const a = app(req);
      return a ? ok({ instances: instances(st).get(a.id) ?? [] }) : missingApp();
    },
  };
}
