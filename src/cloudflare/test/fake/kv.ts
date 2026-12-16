// Workers KV in the fake Cloudflare API (see ../fake-cloudflare.ts):
// /accounts/:account/storage/kv/namespaces and their keys. Also the GraphQL
// analytics endpoint the cost actions read (KV and D1 share it): it answers
// with what setAnalytics() planted, nothing used by default.
import { Request, json, text } from "monk/test";
import { CFState, Route, store, newId, ok, fail, paged } from "./core.ts";

export interface FakeNamespace {
  id: string;
  title: string;
  supports_url_encoding: boolean;
  /** Keys and their values. */
  keys: Map<string, { value: string; expiration?: number }>;
}

export function namespaces(st: CFState): Map<string, FakeNamespace> {
  return store<FakeNamespace>(st, "kv_namespaces");
}

/** Adds a namespace to the fake, as someone else made it. */
export function addNamespace(st: CFState, title: string): FakeNamespace {
  const ns: FakeNamespace = { id: newId(st), title, supports_url_encoding: true, keys: new Map() };
  namespaces(st).set(ns.id, ns);
  return ns;
}

/** What the GraphQL analytics API answers for the account (its viewer.accounts[0]). */
export function setAnalytics(st: CFState, account: Record<string, unknown>): void {
  store(st, "graphql").set("account", account);
}

/** The key a values/<key> request names: the rest of the path, URL-encoded (it may hold "/"). */
function keyOf(req: Request): string {
  return decodeURIComponent(req.path.slice(req.path.indexOf("/values/") + "/values/".length));
}

function view(ns: FakeNamespace) {
  return { id: ns.id, title: ns.title, supports_url_encoding: ns.supports_url_encoding };
}

export function routes(st: CFState): Record<string, Route> {
  const base = "/accounts/:account/storage/kv/namespaces";
  const missing = () => fail(404, 10013, "get namespace: 'namespace not found'");
  const get = (req: Request) => namespaces(st).get(req.params.id);
  return {
    [`GET ${base}`]: (req: Request) => paged(req, [...namespaces(st).values()].map(view)),
    [`POST ${base}`]: (req: Request) => {
      const title = String(req.json()?.title ?? "");
      if (!title) return fail(400, 10019, "title is required");
      if ([...namespaces(st).values()].some((n) => n.title === title)) {
        return fail(400, 10014, "a namespace with this account ID and title already exists");
      }
      const ns = addNamespace(st, title);
      st.changes.push(`POST kv_namespaces ${title}`);
      return ok(view(ns));
    },
    [`GET ${base}/:id`]: (req: Request) => {
      const ns = get(req);
      return ns ? ok(view(ns)) : missing();
    },
    [`PUT ${base}/:id`]: (req: Request) => {
      const ns = get(req);
      if (!ns) return missing();
      ns.title = String(req.json()?.title ?? ns.title);
      st.changes.push(`PUT kv_namespaces ${ns.title}`);
      return ok(null);
    },
    [`DELETE ${base}/:id`]: (req: Request) => {
      const ns = get(req);
      if (!ns) return missing();
      namespaces(st).delete(ns.id);
      st.changes.push(`DELETE kv_namespaces ${ns.title}`);
      return ok(null);
    },
    [`GET ${base}/:id/keys`]: (req: Request) => {
      const ns = get(req);
      if (!ns) return missing();
      const prefix = req.query?.prefix ?? "";
      const keys = [...ns.keys.entries()]
        .filter(([k]) => k.startsWith(prefix))
        .map(([name, v]) => (v.expiration ? { name, expiration: v.expiration } : { name }));
      return json(200, { success: true, errors: [], messages: [], result: keys, result_info: { count: keys.length, cursor: "" } });
    },
    [`GET ${base}/:id/values/*`]: (req: Request) => {
      const ns = get(req);
      if (!ns) return missing();
      const v = ns.keys.get(keyOf(req));
      // The value itself, not the JSON envelope.
      return v ? text(200, v.value) : fail(404, 10009, "get: 'key not found'");
    },
    [`PUT ${base}/:id/bulk`]: (req: Request) => {
      const ns = get(req);
      if (!ns) return missing();
      const pairs = req.json() ?? [];
      for (const p of pairs) {
        const expiration = p.expiration_ttl ? 1700000000 + Number(p.expiration_ttl) : undefined;
        ns.keys.set(String(p.key), { value: String(p.value ?? ""), expiration });
      }
      st.changes.push(`PUT kv_bulk ${ns.title} ${pairs.length}`);
      return ok({ successful_key_count: pairs.length, unsuccessful_keys: [] });
    },
    [`DELETE ${base}/:id/values/*`]: (req: Request) => {
      const ns = get(req);
      if (!ns) return missing();
      // Cloudflare answers success for a key that isn't there.
      ns.keys.delete(keyOf(req));
      st.changes.push(`DELETE kv_value ${ns.title}`);
      return ok(null);
    },
    "POST /graphql": (_req: Request) => {
      const account = store(st, "graphql").get("account") ?? {};
      return json(200, { data: { viewer: { accounts: [account] } }, errors: null });
    },
  };
}
