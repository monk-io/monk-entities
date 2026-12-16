// Hyperdrive in the fake Cloudflare API (see ../fake-cloudflare.ts):
// /accounts/:account/hyperdrive/configs. It keeps the password it was sent
// (to check what the entity sends) but, like Cloudflare, never answers with it.
// Origins named in failingHosts() are refused, as Cloudflare refuses an
// origin it can't connect to.
import { Request } from "monk/test";
import { CFState, Route, store, newId, ok, fail, paged } from "./core.ts";

export interface FakeHyperdrive {
  id: string;
  name: string;
  origin: { host: string; port: number; database: string; user: string; scheme: string; password?: string };
  caching: { disabled: boolean; max_age?: number; stale_while_revalidate?: number };
  origin_connection_limit?: number;
  created_on: string;
  modified_on: string;
}

export function configs(st: CFState): Map<string, FakeHyperdrive> {
  return store<FakeHyperdrive>(st, "hyperdrive_configs");
}

/** Hosts the fake can't connect to. */
export function failingHosts(st: CFState): Map<string, boolean> {
  return store<boolean>(st, "hyperdrive_failing_hosts");
}

/** Adds a config to the fake, as someone else made it. */
export function addConfig(st: CFState, name: string, host = "db.example.com"): FakeHyperdrive {
  const c: FakeHyperdrive = {
    id: newId(st),
    name,
    origin: { host, port: 5432, database: "app", user: "app", scheme: "postgres", password: "theirs" },
    caching: { disabled: false, max_age: 60, stale_while_revalidate: 15 },
    created_on: "2026-01-01T00:00:00Z",
    modified_on: "2026-01-01T00:00:00Z",
  };
  configs(st).set(c.id, c);
  return c;
}

function view(c: FakeHyperdrive) {
  const { password: _p, ...origin } = c.origin;
  return { ...c, origin };
}

export function routes(st: CFState): Record<string, Route> {
  const base = "/accounts/:account/hyperdrive/configs";
  const missing = () => fail(404, 2006, "Hyperdrive config not found");
  const unreachable = (host: string) => fail(400, 2008, `Failed to connect to the provided database: could not reach ${host}`);
  return {
    [`GET ${base}`]: (req: Request) => paged(req, [...configs(st).values()].map(view)),
    [`POST ${base}`]: (req: Request) => {
      const b = req.json() ?? {};
      if ([...configs(st).values()].some((c) => c.name === b.name)) return fail(409, 2017, "A Hyperdrive config with that name already exists");
      const o = b.origin ?? {};
      if (!o.password) return fail(400, 2001, "origin.password is required");
      if (failingHosts(st).get(o.host)) return unreachable(o.host);
      const c: FakeHyperdrive = {
        id: newId(st),
        name: String(b.name),
        origin: { host: o.host, port: o.port, database: o.database, user: o.user, scheme: o.scheme ?? "postgres", password: o.password },
        caching: { disabled: false, max_age: 60, stale_while_revalidate: 15, ...(b.caching ?? {}) },
        origin_connection_limit: b.origin_connection_limit,
        created_on: "2026-01-01T00:00:00Z",
        modified_on: "2026-01-01T00:00:00Z",
      };
      configs(st).set(c.id, c);
      st.changes.push(`POST hyperdrive ${c.name}`);
      return ok(view(c));
    },
    [`GET ${base}/:id`]: (req: Request) => {
      const c = configs(st).get(req.params.id);
      return c ? ok(view(c)) : missing();
    },
    [`PATCH ${base}/:id`]: (req: Request) => {
      const c = configs(st).get(req.params.id);
      if (!c) return missing();
      const b = req.json() ?? {};
      if (b.origin) {
        if (!b.origin.password) return fail(400, 2001, "origin.password is required");
        if (failingHosts(st).get(b.origin.host)) return unreachable(b.origin.host);
        c.origin = { ...c.origin, ...b.origin };
      }
      if (b.name) c.name = b.name;
      if (b.caching) c.caching = { ...c.caching, ...b.caching };
      if (b.origin_connection_limit !== undefined) c.origin_connection_limit = b.origin_connection_limit;
      st.changes.push(`PATCH hyperdrive ${c.name} ${Object.keys(b).sort().join(",")}`);
      return ok(view(c));
    },
    [`DELETE ${base}/:id`]: (req: Request) => {
      const c = configs(st).get(req.params.id);
      if (!c) return missing();
      configs(st).delete(c.id);
      st.changes.push(`DELETE hyperdrive ${c.name}`);
      return ok(null);
    },
  };
}
