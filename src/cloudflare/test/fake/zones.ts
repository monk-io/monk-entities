// Zones and Cloudflare for SaaS in the fake Cloudflare API (see
// ../fake-cloudflare.ts): creating, changing and deleting zones (listing and
// reading them are in fake-cloudflare.ts), /zones/:zone/custom_hostnames and
// the zone's fallback origin.
import { Request } from "monk/test";
import { CFState, Route, ACCOUNT, store, newId, ok, fail, paged, zoneOf, FakeZone } from "./core.ts";

export interface FakeCustomHostname {
  id: string;
  zone_id: string;
  hostname: string;
  status: string;
  ssl: { id: string; type: string; method: string; status: string; settings?: Record<string, string> };
  custom_origin_server?: string;
  custom_origin_sni?: string;
  verification_errors?: string[];
}

export interface FakeFallbackOrigin {
  origin: string;
  status: string;
  errors?: string[];
}

export function customHostnames(st: CFState): Map<string, FakeCustomHostname> {
  return store<FakeCustomHostname>(st, "custom_hostnames");
}

/** Fallback origins, by zone ID. */
export function fallbackOrigins(st: CFState): Map<string, FakeFallbackOrigin> {
  return store<FakeFallbackOrigin>(st, "fallback_origins");
}

/** Adds a custom hostname to the fake, as someone else made it. */
export function addCustomHostname(st: CFState, zoneId: string, hostname: string, extra: Partial<FakeCustomHostname> = {}): FakeCustomHostname {
  const h: FakeCustomHostname = {
    id: newId(st),
    zone_id: zoneId,
    hostname,
    status: "pending",
    ssl: { id: newId(st), type: "dv", method: "http", status: "pending_validation" },
    ...extra,
  };
  customHostnames(st).set(h.id, h);
  return h;
}

/** Sets a zone's fallback origin in the fake, as someone else set it. */
export function setFallbackOrigin(st: CFState, zoneId: string, origin: string, status = "active"): FakeFallbackOrigin {
  const fo = { origin, status };
  fallbackOrigins(st).set(zoneId, fo);
  return fo;
}

/** Sets a zone's plan in the fake (price per frequency, as Cloudflare reports it). */
export function setPlan(z: FakeZone, name: string, price: number, frequency = "monthly"): void {
  (z as any).plan = { name, price, currency: "USD", frequency };
}

function applyHostname(h: FakeCustomHostname, b: any): void {
  if (b.ssl) {
    h.ssl.method = b.ssl.method ?? h.ssl.method;
    h.ssl.type = b.ssl.type ?? h.ssl.type;
    if (b.ssl.settings) h.ssl.settings = { ...(h.ssl.settings ?? {}), ...b.ssl.settings };
  }
  if (b.custom_origin_server !== undefined) h.custom_origin_server = b.custom_origin_server;
  if (b.custom_origin_sni !== undefined) h.custom_origin_sni = b.custom_origin_sni;
}

export function routes(st: CFState): Record<string, Route> {
  const missingZone = (id: string) => fail(404, 7003, `Could not route to /zones/${id}, perhaps your object identifier is invalid?`);
  const missingHostname = () => fail(404, 1436, "The custom hostname was not found.");
  const noFallback = () => fail(404, 1551, "Resource not found.");

  const fallback = {
    GET: (zoneId: string) => {
      const fo = fallbackOrigins(st).get(zoneId);
      return fo ? ok(fo) : noFallback();
    },
    PUT: (zoneId: string, req: Request) => {
      const fo: FakeFallbackOrigin = { origin: String(req.json().origin), status: "initializing" };
      fallbackOrigins(st).set(zoneId, fo);
      st.changes.push(`PUT fallback_origin ${fo.origin}`);
      return ok(fo);
    },
    DELETE: (zoneId: string) => {
      const fo = fallbackOrigins(st).get(zoneId);
      if (!fo) return noFallback();
      // Cloudflare clears it shortly after: the fake at once, answering as Cloudflare does.
      fallbackOrigins(st).delete(zoneId);
      st.changes.push(`DELETE fallback_origin ${fo.origin}`);
      return ok({ ...fo, status: "pending_deletion" });
    },
  };

  return {
    "POST /zones": (req: Request) => {
      const b = req.json();
      const name = String(b.name ?? "");
      if (b.account?.id !== ACCOUNT) return fail(403, 1068, "Permission denied");
      if ([...st.zones.values()].some((z) => z.name === name)) return fail(400, 1061, `${name} already exists`);
      const z: any = {
        id: newId(st),
        name,
        status: "pending",
        type: b.type ?? "full",
        name_servers: ["ada.ns.cloudflare.com", "bob.ns.cloudflare.com"],
        account: { id: ACCOUNT, name: st.accounts[0].name },
        plan: { name: "Free Website", price: 0, currency: "USD", frequency: "" },
      };
      st.zones.set(z.id, z);
      st.changes.push(`POST zones ${name}`);
      return ok(z);
    },
    "PATCH /zones/:zone": (req: Request) => {
      const z: any = zoneOf(st, req.params.zone);
      if (!z) return missingZone(req.params.zone);
      const b = req.json();
      if (b.type) z.type = b.type;
      st.changes.push(`PATCH zones ${z.name}`);
      return ok(z);
    },
    "DELETE /zones/:zone": (req: Request) => {
      const z = zoneOf(st, req.params.zone);
      if (!z) return missingZone(req.params.zone);
      st.zones.delete(z.id);
      st.changes.push(`DELETE zones ${z.name}`);
      return ok({ id: z.id });
    },

    "GET /zones/:zone/custom_hostnames": (req: Request) => {
      if (!zoneOf(st, req.params.zone)) return missingZone(req.params.zone);
      const q = req.query ?? {};
      const all = [...customHostnames(st).values()].filter((h) => h.zone_id === req.params.zone && (!q.hostname || h.hostname === q.hostname));
      return paged(req, all);
    },
    "POST /zones/:zone/custom_hostnames": (req: Request) => {
      const z = zoneOf(st, req.params.zone);
      if (!z) return missingZone(req.params.zone);
      const b = req.json();
      if (b.custom_metadata) return fail(400, 1413, "No custom metadata access has been allocated for this zone or account.");
      const hostname = String(b.hostname ?? "");
      if ([...customHostnames(st).values()].some((h) => h.hostname === hostname)) {
        return fail(409, 1406, "Duplicate custom hostname found.");
      }
      const h: FakeCustomHostname = {
        id: newId(st),
        zone_id: z.id,
        hostname,
        status: "pending",
        ssl: { id: newId(st), type: "dv", method: "http", status: "initializing" },
      };
      applyHostname(h, b);
      customHostnames(st).set(h.id, h);
      st.changes.push(`POST custom_hostnames ${hostname}`);
      return ok(h);
    },
    // :id also matches fallback_origin, which is the zone's setting.
    "GET /zones/:zone/custom_hostnames/:id": (req: Request) => {
      if (req.params.id === "fallback_origin") return fallback.GET(req.params.zone);
      const h = customHostnames(st).get(req.params.id);
      return h && h.zone_id === req.params.zone ? ok(h) : missingHostname();
    },
    "PUT /zones/:zone/custom_hostnames/:id": (req: Request) => {
      if (req.params.id !== "fallback_origin") return fail(405, 10405, "Method not allowed");
      if (!zoneOf(st, req.params.zone)) return missingZone(req.params.zone);
      return fallback.PUT(req.params.zone, req);
    },
    "PATCH /zones/:zone/custom_hostnames/:id": (req: Request) => {
      const h = customHostnames(st).get(req.params.id);
      if (!h || h.zone_id !== req.params.zone) return missingHostname();
      const b = req.json();
      if (b.hostname && b.hostname !== h.hostname) return fail(400, 1409, "The hostname can't be changed.");
      applyHostname(h, b);
      st.changes.push(`PATCH custom_hostnames ${h.hostname}`);
      return ok(h);
    },
    "DELETE /zones/:zone/custom_hostnames/:id": (req: Request) => {
      if (req.params.id === "fallback_origin") return fallback.DELETE(req.params.zone);
      const h = customHostnames(st).get(req.params.id);
      if (!h || h.zone_id !== req.params.zone) return missingHostname();
      customHostnames(st).delete(h.id);
      st.changes.push(`DELETE custom_hostnames ${h.hostname}`);
      return ok({ id: h.id, ssl: null });
    },
  };
}
