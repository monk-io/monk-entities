// DNS records in the fake Cloudflare API: /zones/:zone/dns_records.
import { Request } from "monk/test";
import { CFState, Route, store, newId, ok, fail, paged, zoneOf } from "./core.ts";

export interface FakeRecord {
  id: string;
  zone_id: string;
  zone_name: string;
  type: string;
  name: string;
  content?: string;
  ttl: number;
  proxied: boolean;
  priority?: number;
  data?: Record<string, unknown>;
  comment?: string | null;
}

export function records(st: CFState): Map<string, FakeRecord> {
  return store<FakeRecord>(st, "dns_records");
}

/** Adds a record to the fake, as someone else made it. */
export function addRecord(st: CFState, zoneId: string, rec: Partial<FakeRecord> & { type: string; name: string }): FakeRecord {
  const z = zoneOf(st, zoneId);
  const r: FakeRecord = { id: newId(st), zone_id: zoneId, zone_name: z?.name ?? "", ttl: 1, proxied: false, comment: null, ...rec };
  records(st).set(r.id, r);
  return r;
}

function fullName(raw: string, zone: string): string {
  if (raw === "@") return zone;
  return raw.endsWith(zone) ? raw : `${raw}.${zone}`;
}

function apply(r: FakeRecord, b: any, zone: string): void {
  r.type = String(b.type ?? r.type).toUpperCase();
  r.name = fullName(String(b.name ?? r.name), zone);
  r.content = b.content ?? r.content;
  r.ttl = b.ttl ?? 1;
  r.proxied = b.proxied ?? false;
  r.priority = b.priority;
  r.data = b.data;
  r.comment = b.comment ?? null;
}

export function routes(st: CFState): Record<string, Route> {
  const missingZone = (id: string) => fail(404, 7003, `Could not route to /zones/${id}/dns_records, perhaps your object identifier is invalid?`);
  const missing = () => fail(404, 81044, "Record does not exist.");
  return {
    "GET /zones/:zone/dns_records": (req: Request) => {
      if (!zoneOf(st, req.params.zone)) return missingZone(req.params.zone);
      const q = req.query ?? {};
      const all = [...records(st).values()].filter(
        (r) => r.zone_id === req.params.zone && (!q.type || r.type === q.type) && (!q.name || r.name === q.name)
      );
      return paged(req, all);
    },
    "POST /zones/:zone/dns_records": (req: Request) => {
      const z = zoneOf(st, req.params.zone);
      if (!z) return missingZone(req.params.zone);
      const b = req.json();
      const r: FakeRecord = { id: newId(st), zone_id: z.id, zone_name: z.name, type: "", name: "", ttl: 1, proxied: false };
      apply(r, b, z.name);
      const clash = [...records(st).values()].find(
        (o) => o.zone_id === z.id && o.name === r.name && (o.type === "CNAME" || r.type === "CNAME" || (o.type === r.type && o.content === r.content))
      );
      if (clash) return fail(400, 81053, "An A, AAAA, or CNAME record with that host already exists.");
      records(st).set(r.id, r);
      st.changes.push(`POST dns_records ${r.type} ${r.name}`);
      return ok(r);
    },
    "GET /zones/:zone/dns_records/:id": (req: Request) => {
      const r = records(st).get(req.params.id);
      return r && r.zone_id === req.params.zone ? ok(r) : missing();
    },
    "PUT /zones/:zone/dns_records/:id": (req: Request) => {
      const r = records(st).get(req.params.id);
      if (!r || r.zone_id !== req.params.zone) return missing();
      apply(r, req.json(), r.zone_name);
      st.changes.push(`PUT dns_records ${r.type} ${r.name}`);
      return ok(r);
    },
    "DELETE /zones/:zone/dns_records/:id": (req: Request) => {
      const r = records(st).get(req.params.id);
      if (!r || r.zone_id !== req.params.zone) return missing();
      records(st).delete(r.id);
      st.changes.push(`DELETE dns_records ${r.type} ${r.name}`);
      return ok({ id: r.id });
    },
  };
}
