// R2 in the fake Cloudflare API: /accounts/:account/r2/buckets, their CORS
// and lifecycle rules, r2.dev access, custom domains and usage. Buckets are
// kept per jurisdiction (the cf-r2-jurisdiction header). See ../fake-cloudflare.ts.
import { Request, Test, json, withJson } from "monk/test";
import { API, CFState, Route, store, newId, ok, fail } from "./core.ts";

export interface FakeBucket {
  name: string;
  jurisdiction: string;
  creation_date: string;
  location: string;
  storage_class: string;
  bucket_id: string;
  cors?: any[];
  lifecycle: any[];
  r2_dev: boolean;
  /** Objects the bucket holds (a count; R2 refuses to delete a bucket with any). */
  objects: number;
  bytes: number;
  domains: Map<string, { domain: string; zoneId: string; zoneName?: string; enabled: boolean; minTLS?: string; status: { ssl: string; ownership: string } }>;
}

export function buckets(st: CFState): Map<string, FakeBucket> {
  return store<FakeBucket>(st, "r2_buckets");
}

const DEFAULT_LIFECYCLE = [
  { id: "Default Multipart Abort Rule", enabled: true, conditions: {}, abortMultipartUploadsTransition: { condition: { type: "Age", maxAge: 604800 } } },
];

function key(name: string, jurisdiction = "default"): string {
  return `${jurisdiction}/${name}`;
}

/** Adds a bucket to the fake, as someone else made it. */
export function addBucket(st: CFState, name: string, opts: Partial<FakeBucket> = {}): FakeBucket {
  const b: FakeBucket = {
    name,
    jurisdiction: "default",
    creation_date: "2026-12-16T00:00:00.000Z",
    location: "WNAM",
    storage_class: "Standard",
    bucket_id: newId(st),
    lifecycle: DEFAULT_LIFECYCLE.map((r) => JSON.parse(JSON.stringify(r))),
    r2_dev: false,
    objects: 0,
    bytes: 0,
    domains: new Map(),
    ...opts,
  };
  buckets(st).set(key(name, b.jurisdiction), b);
  return b;
}

/** The bucket in the default jurisdiction (or the one given). */
export function bucket(st: CFState, name: string, jurisdiction = "default"): FakeBucket | undefined {
  return buckets(st).get(key(name, jurisdiction));
}

function view(b: FakeBucket) {
  return { name: b.name, creation_date: b.creation_date, location: b.location, storage_class: b.storage_class, jurisdiction: b.jurisdiction };
}

export function routes(st: CFState): Record<string, Route> {
  const noBucket = () => fail(404, 10006, "The specified bucket does not exist.");
  const find = (req: Request) => {
    const j = header(req, "cf-r2-jurisdiction") ?? "default";
    return buckets(st).get(key(req.params.bucket, j));
  };
  return {
    "GET /accounts/:account/r2/buckets": (req: Request) => {
      // R2 pages by cursor: the cursor is the index of the next bucket.
      const j = header(req, "cf-r2-jurisdiction") ?? "default";
      const all = [...buckets(st).values()].filter((b) => b.jurisdiction === j).sort((a, b) => a.name.localeCompare(b.name));
      const perPage = Number(req.query?.per_page ?? 20) || 20;
      const from = Number(req.query?.cursor ?? 0) || 0;
      const slice = all.slice(from, from + perPage);
      const info: any = { total_count: all.length, per_page: perPage };
      if (from + perPage < all.length) info.cursor = String(from + perPage);
      return json(200, { success: true, errors: [], messages: [], result: { buckets: slice.map(view) }, result_info: info });
    },
    "POST /accounts/:account/r2/buckets": (req: Request) => {
      const j = header(req, "cf-r2-jurisdiction") ?? "default";
      const body = req.json();
      const name = String(body?.name ?? "");
      if (buckets(st).get(key(name, j))) return fail(409, 10004, "The bucket you tried to create already exists, and you own it.");
      const b = addBucket(st, name, {
        jurisdiction: j,
        location: String(body?.locationHint ?? "wnam").toUpperCase(),
        storage_class: body?.storageClass ?? "Standard",
      });
      st.changes.push(`POST r2_buckets ${name}`);
      return ok(view(b));
    },
    "GET /accounts/:account/r2/buckets/:bucket": (req: Request) => {
      const b = find(req);
      return b ? ok(view(b)) : noBucket();
    },
    "PATCH /accounts/:account/r2/buckets/:bucket": (req: Request) => {
      const b = find(req);
      if (!b) return noBucket();
      const sc = header(req, "cf-r2-storage-class");
      if (sc) b.storage_class = sc;
      st.changes.push(`PATCH r2_buckets ${b.name}`);
      return ok(view(b));
    },
    "DELETE /accounts/:account/r2/buckets/:bucket": (req: Request) => {
      const b = find(req);
      if (!b) return noBucket();
      if (b.objects > 0) return fail(409, 10008, `The bucket you tried to delete (${b.name}) is not empty (account ${req.params.account}).`);
      buckets(st).delete(key(b.name, b.jurisdiction));
      st.changes.push(`DELETE r2_buckets ${b.name}`);
      return ok({});
    },
    "GET /accounts/:account/r2/buckets/:bucket/usage": (req: Request) => {
      const b = find(req);
      if (!b) return noBucket();
      return ok({ end: "2026-12-16T00:00:00.000Z", payloadSize: String(b.bytes), metadataSize: "0", objectCount: String(b.objects), uploadCount: "0" });
    },
    "GET /accounts/:account/r2/buckets/:bucket/cors": (req: Request) => {
      const b = find(req);
      if (!b) return noBucket();
      return b.cors ? ok({ rules: b.cors }) : fail(404, 10059, "The CORS configuration does not exist.");
    },
    "PUT /accounts/:account/r2/buckets/:bucket/cors": (req: Request) => {
      const b = find(req);
      if (!b) return noBucket();
      const rules = req.json()?.rules;
      // R2 refuses an empty list: no rules is DELETE .../cors.
      if (!Array.isArray(rules) || rules.length === 0) {
        return fail(400, 10001, "The XML you provided was not well formed or did not validate against our published schema.");
      }
      b.cors = rules;
      st.changes.push(`PUT r2_cors ${b.name}`);
      return ok({});
    },
    "DELETE /accounts/:account/r2/buckets/:bucket/cors": (req: Request) => {
      const b = find(req);
      if (!b) return noBucket();
      b.cors = undefined;
      st.changes.push(`DELETE r2_cors ${b.name}`);
      return ok({});
    },
    "GET /accounts/:account/r2/buckets/:bucket/lifecycle": (req: Request) => {
      const b = find(req);
      return b ? ok({ rules: b.lifecycle }) : noBucket();
    },
    "PUT /accounts/:account/r2/buckets/:bucket/lifecycle": (req: Request) => {
      const b = find(req);
      if (!b) return noBucket();
      b.lifecycle = req.json()?.rules ?? [];
      st.changes.push(`PUT r2_lifecycle ${b.name}`);
      return ok({});
    },
    "GET /accounts/:account/r2/buckets/:bucket/domains/managed": (req: Request) => {
      const b = find(req);
      return b ? ok({ enabled: b.r2_dev, bucketId: b.bucket_id, domain: `pub-${b.bucket_id}.r2.dev` }) : noBucket();
    },
    "PUT /accounts/:account/r2/buckets/:bucket/domains/managed": (req: Request) => {
      const b = find(req);
      if (!b) return noBucket();
      b.r2_dev = !!req.json()?.enabled;
      st.changes.push(`PUT r2_managed ${b.name} ${b.r2_dev}`);
      return ok({ enabled: b.r2_dev, bucketId: b.bucket_id, domain: `pub-${b.bucket_id}.r2.dev` });
    },
    "GET /accounts/:account/r2/buckets/:bucket/domains/custom": (req: Request) => {
      const b = find(req);
      return b ? ok({ domains: [...b.domains.values()] }) : noBucket();
    },
    "POST /accounts/:account/r2/buckets/:bucket/domains/custom": (req: Request) => {
      const b = find(req);
      if (!b) return noBucket();
      const body = req.json();
      const domain = String(body?.domain ?? "");
      const taken = [...buckets(st).values()].some((o) => o.domains.has(domain));
      if (taken) return fail(409, 10052, "Domain already in use.");
      const zone = st.zones.get(String(body?.zoneId ?? ""));
      if (!zone) return fail(400, 10054, "Zone not found.");
      const d = { domain, zoneId: zone.id, zoneName: zone.name, enabled: body?.enabled !== false, minTLS: body?.minTLS, status: { ssl: "active", ownership: "active" } };
      b.domains.set(domain, d);
      st.changes.push(`POST r2_custom_domain ${domain}`);
      return ok({ domain, enabled: d.enabled, zoneId: d.zoneId, ...(d.minTLS ? { minTLS: d.minTLS } : {}) });
    },
    "GET /accounts/:account/r2/buckets/:bucket/domains/custom/:domain": (req: Request) => {
      const d = find(req)?.domains.get(req.params.domain);
      return d ? ok(d) : fail(404, 10053, "Domain not found.");
    },
    "PUT /accounts/:account/r2/buckets/:bucket/domains/custom/:domain": (req: Request) => {
      const d = find(req)?.domains.get(req.params.domain);
      if (!d) return fail(404, 10053, "Domain not found.");
      const body = req.json();
      if (typeof body?.enabled === "boolean") d.enabled = body.enabled;
      if (body?.minTLS) d.minTLS = body.minTLS;
      st.changes.push(`PUT r2_custom_domain ${d.domain}`);
      return ok({ domain: d.domain, enabled: d.enabled, minTLS: d.minTLS });
    },
    "DELETE /accounts/:account/r2/buckets/:bucket/domains/custom/:domain": (req: Request) => {
      const b = find(req);
      if (!b) return noBucket();
      // R2 answers 200 for a domain that isn't there too.
      if (b.domains.delete(req.params.domain)) st.changes.push(`DELETE r2_custom_domain ${req.params.domain}`);
      return ok({ domain: req.params.domain });
    },
  };
}

/**
 * For tests replaying an R2 recording. A recording answers lookups by name
 * (a bucket, a custom domain) in the order they were made, not by what
 * exists: one made after a failed create would find what the recorded run
 * had made by then. This answers them from what this run did: not found
 * until a create went through (even one whose answer was lost), what it made
 * after that, and a storage class change shows in later bucket lookups.
 */
export function trackR2Lookups(t: Test): void {
  const env = (result: unknown) => json(200, { success: true, errors: [], messages: [], result });
  const missing = (code: number, message: string) => json(404, { success: false, errors: [{ code, message }], messages: [], result: null });
  const remember = (route: string, keep: (r: any) => void) =>
    t.http.use(route, (req, next) => {
      const resp = next();
      try {
        const r = JSON.parse(resp.body ?? "").result;
        if (r) keep(r);
      } catch (_e) {
        // not a create answer
      }
      return resp;
    });

  let bucketMade: any;
  let storageClass: string | undefined;
  remember(`POST ${API}/accounts/:account/r2/buckets`, (r) => {
    if (r.name) bucketMade = r;
  });
  t.http.use(`PATCH ${API}/accounts/:account/r2/buckets/:bucket`, (req, next) => {
    storageClass = header(req, "cf-r2-storage-class") ?? storageClass;
    return next();
  });
  t.http.use(`GET ${API}/accounts/:account/r2/buckets/:bucket`, (req, next) => {
    if (!bucketMade) return missing(10006, "The specified bucket does not exist.");
    const resp = next();
    return withJson(resp.status === 404 ? env(bucketMade) : resp, (b) => {
      if (storageClass && b?.result) b.result.storage_class = storageClass;
    });
  });

  let domainMade: any;
  remember(`POST ${API}/accounts/:account/r2/buckets/:bucket/domains/custom`, (r) => {
    if (r.domain) domainMade = r;
  });
  t.http.use(`DELETE ${API}/accounts/:account/r2/buckets/:bucket/domains/custom/:domain`, (req, next) => {
    domainMade = undefined;
    return next();
  });
  t.http.use(`GET ${API}/accounts/:account/r2/buckets/:bucket/domains/custom/:domain`, (req, next) => {
    if (!domainMade) return missing(10053, "Domain not found.");
    const resp = next();
    return resp.status === 404 ? env(domainMade) : resp;
  });
}

function header(req: Request, name: string): string | undefined {
  const h = req.headers ?? {};
  const k = Object.keys(h).find((k) => k.toLowerCase() === name);
  return k ? h[k] : undefined;
}
