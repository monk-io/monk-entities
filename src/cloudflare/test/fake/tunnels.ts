// Cloudflare Tunnels in the fake Cloudflare API (see ../fake-cloudflare.ts):
// /accounts/:account/cfd_tunnel, their connections, tokens and remote
// configuration. Deleted tunnels are kept with deleted_at, as Cloudflare does.
import { Request } from "monk/test";
import { CFState, Route, store, ok, fail, paged } from "./core.ts";

export interface IngressRule {
  hostname?: string;
  path?: string;
  service: string;
  originRequest?: Record<string, unknown>;
}

export interface FakeTunnel {
  id: string;
  name: string;
  status: string;
  config_src: string;
  created_at: string;
  deleted_at: string | null;
  metadata: Record<string, unknown>;
  connections: Array<{ id: string }>;
  /** The remote configuration, null until one is PUT. */
  config: { ingress?: IngressRule[]; [k: string]: unknown } | null;
  version: number;
}

export function tunnels(st: CFState): Map<string, FakeTunnel> {
  return store<FakeTunnel>(st, "cfd_tunnels");
}

function uuid(st: CFState): string {
  st.seq++;
  const h = st.seq.toString(16).padStart(12, "0");
  return `00000000-0000-4000-8000-${h}`;
}

/** Adds a tunnel to the fake, as someone else made it. */
export function addTunnel(st: CFState, name: string, t: Partial<FakeTunnel> = {}): FakeTunnel {
  const tun: FakeTunnel = {
    id: uuid(st),
    name,
    status: "inactive",
    config_src: "cloudflare",
    created_at: "2026-01-01T00:00:00Z",
    deleted_at: null,
    metadata: {},
    connections: [],
    config: null,
    version: 0,
    ...t,
  };
  tunnels(st).set(tun.id, tun);
  return tun;
}

/** The token the fake hands out for a tunnel. */
export function tokenOf(id: string): string {
  return `fake-tunnel-token-${id}`;
}

/** What the API answers for a tunnel (without its configuration). */
function view(t: FakeTunnel): Record<string, unknown> {
  const { config: _c, version: _v, ...rest } = t;
  return { ...rest, tun_type: "cfd_tunnel", remote_config: t.config_src === "cloudflare" };
}

export function routes(st: CFState): Record<string, Route> {
  const missing = () => fail(404, 1002, "Tunnel not found");
  const base = "/accounts/:account/cfd_tunnel";
  const get = (id: string) => tunnels(st).get(id);
  return {
    [`GET ${base}`]: (req: Request) => {
      const q = req.query ?? {};
      const all = [...tunnels(st).values()].filter(
        (t) => (!q.name || t.name === q.name) && (q.is_deleted === undefined || (q.is_deleted === "true") === !!t.deleted_at)
      );
      return paged(req, all.map(view));
    },
    [`POST ${base}`]: (req: Request) => {
      const b = req.json();
      if ([...tunnels(st).values()].some((t) => t.name === b.name && !t.deleted_at)) {
        return fail(409, 1013, "You already have a tunnel with this name.");
      }
      const t = addTunnel(st, b.name, { config_src: b.config_src ?? "local", metadata: b.metadata ?? {} });
      st.changes.push(`POST cfd_tunnel ${t.name}`);
      return ok({ ...view(t), token: tokenOf(t.id), credentials_file: { TunnelSecret: "fake" } });
    },
    [`GET ${base}/:id`]: (req: Request) => {
      const t = get(req.params.id);
      return t ? ok(view(t)) : missing();
    },
    [`PATCH ${base}/:id`]: (req: Request) => {
      const t = get(req.params.id);
      if (!t) return missing();
      if (t.deleted_at) return missing();
      const b = req.json();
      if (b.name) t.name = b.name;
      if (b.metadata) t.metadata = b.metadata;
      st.changes.push(`PATCH cfd_tunnel ${t.name}`);
      return ok(view(t));
    },
    [`DELETE ${base}/:id`]: (req: Request) => {
      const t = get(req.params.id);
      if (!t) return missing();
      if (t.connections.length) return fail(400, 1022, "Cannot delete tunnel because it has active connections.");
      if (!t.deleted_at) {
        t.deleted_at = "2026-01-02T00:00:00Z";
        st.changes.push(`DELETE cfd_tunnel ${t.name}`);
      }
      return ok(view(t));
    },
    [`DELETE ${base}/:id/connections`]: (req: Request) => {
      const t = get(req.params.id);
      if (!t) return missing();
      t.connections = [];
      return ok({});
    },
    [`GET ${base}/:id/token`]: (req: Request) => {
      const t = get(req.params.id);
      if (!t) return missing();
      return t.deleted_at ? missing() : ok(tokenOf(t.id));
    },
    [`GET ${base}/:id/configurations`]: (req: Request) => {
      const t = get(req.params.id);
      if (!t) return missing();
      return ok({ tunnel_id: t.id, version: t.version, config: t.config, source: "cloudflare" });
    },
    [`PUT ${base}/:id/configurations`]: (req: Request) => {
      const t = get(req.params.id);
      if (!t) return missing();
      const ingress: IngressRule[] = req.json()?.config?.ingress ?? [];
      const last = ingress[ingress.length - 1];
      if (ingress.length && (last.hostname || last.path)) {
        return fail(400, 1056, "Bad Configuration: The last ingress rule must match all URLs (i.e. it should not have a hostname or path filter)");
      }
      // As Cloudflare: the version goes up only when the configuration changes.
      // There is no precondition: a PUT replaces whatever is there.
      const config = req.json().config;
      if (JSON.stringify(config) !== JSON.stringify(t.config)) {
        t.config = config;
        t.version++;
        st.changes.push(`PUT cfd_tunnel_config ${t.name}`);
      }
      return ok({ tunnel_id: t.id, version: t.version, config: t.config, source: "cloudflare" });
    },
  };
}
