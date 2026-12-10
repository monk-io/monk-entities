// A fake of DigitalOcean's domains API for the digitalocean-domains tests:
// domains and their records, answered the way api.digitalocean.com answers.
// A new domain gets the SOA and NS records DigitalOcean adds, and an A
// record for the domain itself when the create names an ip_address.
import { fakeApi, json, Request, Response } from "monk/test";

export const DO = "https://api.digitalocean.com/v2";

export interface DNSState {
    domains: Map<string, any>;
    /** Records by domain name. */
    records: Map<string, any[]>;
    nextId: number;
}

function notFound(): Response {
    return json(404, { id: "not_found", message: "The resource you were accessing could not be found." });
}

function invalid(message: string): Response {
    return json(422, { id: "unprocessable_entity", message });
}

/** A record's name within domain, from the fully qualified name a query gives. */
function relative(domain: string, name: string): string {
    const n = name.toLowerCase().replace(/\.$/, "");
    if (n === domain) return "@";
    return n.endsWith(`.${domain}`) ? n.slice(0, -(domain.length + 1)) : n;
}

const TYPES = ["A", "AAAA", "CAA", "CNAME", "MX", "NS", "SRV", "TXT"];

function makeRecord(s: DNSState, body: any): any {
    return {
        id: s.nextId++,
        type: body.type,
        name: body.name,
        // DigitalOcean answers an AAAA record's address in lower case.
        data: body.type === "AAAA" && typeof body.data === "string" ? body.data.toLowerCase() : body.data,
        priority: body.priority ?? null,
        port: body.port ?? null,
        ttl: body.ttl ?? 1800,
        weight: body.weight ?? null,
        flags: body.flags ?? null,
        tag: body.tag ?? null,
    };
}

function findRecord(s: DNSState, req: Request): { list: any[]; index: number } | undefined {
    const list = s.records.get(req.params.domain);
    if (!list) return undefined;
    const index = list.findIndex((r) => String(r.id) === req.params.id);
    return index < 0 ? undefined : { list, index };
}

/** Adds a domain to the fake, as if made outside the entity. */
export function addDomain(s: DNSState, name: string): any {
    const d = { name, ttl: 1800, zone_file: `$ORIGIN ${name}.\n$TTL 1800\n` };
    s.domains.set(name, d);
    s.records.set(name, [
        makeRecord(s, { type: "SOA", name: "@", data: "1800", ttl: 1800 }),
        makeRecord(s, { type: "NS", name: "@", data: "ns1.digitalocean.com", ttl: 1800 }),
        makeRecord(s, { type: "NS", name: "@", data: "ns2.digitalocean.com", ttl: 1800 }),
        makeRecord(s, { type: "NS", name: "@", data: "ns3.digitalocean.com", ttl: 1800 }),
    ]);
    return d;
}

/** Adds a record to a domain in the fake, as if made outside the entity. */
export function addRecord(s: DNSState, domain: string, body: any): any {
    const r = makeRecord(s, body);
    s.records.get(domain)!.push(r);
    return r;
}

export const dns = fakeApi<DNSState>(DO, () => {
    const s: DNSState = { domains: new Map(), records: new Map(), nextId: 1000 };
    return { state: s, routes: {
        "GET /domains": (_req) => {
            return json(200, { domains: [...s.domains.values()], links: {}, meta: { total: s.domains.size } });
        },
        "POST /domains": (req) => {
            const b = req.json();
            if (!b.name) return invalid("Name can't be blank");
            if (s.domains.has(b.name)) return invalid("Name already in use");
            const d = addDomain(s, b.name);
            if (b.ip_address) addRecord(s, b.name, { type: "A", name: "@", data: b.ip_address, ttl: 1800 });
            return json(201, { domain: { name: d.name, ttl: d.ttl, zone_file: null } });
        },
        "GET /domains/:domain": (req) => {
            const d = s.domains.get(req.params.domain);
            return d ? json(200, { domain: d }) : notFound();
        },
        "DELETE /domains/:domain": (req) => {
            if (!s.domains.delete(req.params.domain)) return notFound();
            s.records.delete(req.params.domain);
            return { status: 204 };
        },
        "GET /domains/:domain/records": (req) => {
            const domain = req.params.domain;
            const list = s.records.get(domain);
            if (!list) return notFound();
            let out = list;
            if (req.query.type) out = out.filter((r) => r.type === req.query.type);
            if (req.query.name) out = out.filter((r) => r.name === relative(domain, req.query.name));
            return json(200, { domain_records: out, links: {}, meta: { total: out.length } });
        },
        "POST /domains/:domain/records": (req) => {
            const list = s.records.get(req.params.domain);
            if (!list) return notFound();
            const b = req.json();
            if (TYPES.indexOf(b.type) < 0) return invalid("Type is not included in the list");
            if (!b.name || !b.data) return invalid("Name and data can't be blank");
            if (b.type === "CNAME" && list.some((r) => r.name === b.name)) {
                return invalid("CNAME records cannot share a name with other records.");
            }
            return json(201, { domain_record: addRecord(s, req.params.domain, b) });
        },
        "GET /domains/:domain/records/:id": (req) => {
            const f = findRecord(s, req);
            return f ? json(200, { domain_record: f.list[f.index] }) : notFound();
        },
        "PUT /domains/:domain/records/:id": (req) => {
            const f = findRecord(s, req);
            if (!f) return notFound();
            const r = f.list[f.index];
            const b = req.json();
            if (b.type && b.type !== r.type) return invalid("Type can't be changed");
            for (const k of ["name", "data", "ttl", "priority", "port", "weight", "flags", "tag"]) {
                if (b[k] !== undefined) r[k] = k === "data" && r.type === "AAAA" ? String(b[k]).toLowerCase() : b[k];
            }
            return json(200, { domain_record: r });
        },
        "DELETE /domains/:domain/records/:id": (req) => {
            const f = findRecord(s, req);
            if (!f) return notFound();
            f.list.splice(f.index, 1);
            return { status: 204 };
        },
    } };
});
