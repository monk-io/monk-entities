// A fake of DigitalOcean's container registries API (/v2/registries),
// answered the way api.digitalocean.com answers: several registries per
// account, one subscription tier for all of them, names unique across
// DigitalOcean.
import { fakeApi, json, Request, Response } from "monk/test";

export const DO = "https://api.digitalocean.com/v2";

/** The registries each tier includes (starter seen live; the others assumed). */
const INCLUDED: Record<string, number> = { starter: 1, basic: 1, professional: 10 };

export interface RegistryState {
    registries: Map<string, any>;
    /** The account's tier slug, if it has a subscription. */
    tier?: string;
    /** Names taken by other accounts. */
    taken: Set<string>;
    gcs: any[];
    /** Repositories by registry name; a registry without an entry has one, "web". */
    repositories: Map<string, any[]>;
    next: number;
}

function notFound(): Response {
    return json(404, { id: "not_found", message: "The resource you were accessing could not be found." });
}

/** Adds a registry, as if made outside the entity. */
export function addRegistry(s: RegistryState, name: string, region = "fra1", createdAt = "2026-12-01T00:00:00Z"): any {
    const r = { name, region, created_at: createdAt, storage_usage_bytes: 1048576, storage_usage_bytes_updated_at: "2026-12-01T00:00:00Z" };
    s.registries.set(name, r);
    return r;
}

/**
 * One page of items, as DigitalOcean pages lists: page and per_page (at
 * most 200, default 20), and links.pages.next while there are more.
 */
function paged(req: Request, path: string, key: string, items: any[]): Response {
    const page = Math.max(1, parseInt(String(req.query.page || "1"), 10) || 1);
    const per = Math.min(200, Math.max(1, parseInt(String(req.query.per_page || "20"), 10) || 20));
    const slice = items.slice((page - 1) * per, page * per);
    const pages: any = {};
    if (page * per < items.length) pages.next = `${DO}${path}?page=${page + 1}&per_page=${per}`;
    if (page > 1) pages.prev = `${DO}${path}?page=${page - 1}&per_page=${per}`;
    return json(200, { [key]: slice, links: { pages }, meta: { total: items.length } });
}

export const registries = fakeApi<RegistryState>(DO, () => {
    const s: RegistryState = { registries: new Map(), taken: new Set(), gcs: [], repositories: new Map(), next: 1 };
    return { state: s, routes: {
        "GET /registries": (req) => paged(req, "/registries", "registries", [...s.registries.values()]),
        "POST /registries": (req) => {
            const b = req.json();
            if (!b.name || !/^[a-z0-9-]{1,63}$/.test(b.name)) return json(422, { id: "unprocessable_entity", message: "invalid name" });
            if (b.region && !["nyc3", "sfo3", "sfo2", "ams3", "sgp1", "fra1", "blr1", "syd1"].includes(b.region)) {
                return json(422, { id: "unprocessable_entity", message: "invalid region" });
            }
            if (s.registries.has(b.name) || s.taken.has(b.name)) return json(409, { id: "conflict", message: "registry name is not available" });
            // DigitalOcean wants a tier slug with every create (seen live,
            // though its reference says only name is required), and keeps
            // to the registries the account's tier includes.
            if (!["starter", "basic", "professional"].includes(b.subscription_tier_slug)) {
                return json(422, { id: "unprocessable_entity", message: "invalid subscription tier slug" });
            }
            if (!s.tier) s.tier = b.subscription_tier_slug;
            if (s.registries.size >= (INCLUDED[s.tier] ?? 1)) return json(422, { id: "unprocessable_entity", message: "user already has a registry" });
            return json(201, { registry: addRegistry(s, b.name, b.region || "fra1", new Date().toISOString()) });
        },
        "GET /registries/:name": (req) => {
            // A :name route also matches /registries/subscription.
            if (req.params.name === "subscription") {
                return s.tier ? json(200, { subscription: { tier: { slug: s.tier, name: s.tier } } }) : notFound();
            }
            const r = s.registries.get(req.params.name);
            return r ? json(200, { registry: r }) : notFound();
        },
        "DELETE /registries/:name": (req) => {
            if (!s.registries.delete(req.params.name)) return notFound();
            return { status: 204 };
        },
        "GET /registries/:name/repositoriesV2": (req) => {
            if (!s.registries.has(req.params.name)) return notFound();
            const repos = s.repositories.get(req.params.name) ?? [{ registry_name: req.params.name, name: "web", tag_count: 2, manifest_count: 3 }];
            return paged(req, `/registries/${req.params.name}/repositoriesV2`, "repositories", repos);
        },
        "GET /registries/:name/docker-credentials": (req) => {
            if (!s.registries.has(req.params.name)) return notFound();
            const rw = req.query.read_write === "true";
            return json(200, { auths: { "registry.digitalocean.com": { auth: rw ? "cmVnLXJ3LXRva2VuOnJlZy1ydy10b2tlbg==" : "cmVnLXRva2VuOnJlZy10b2tlbg==" } } });
        },
        "POST /registries/:name/garbage-collection": (req) => {
            if (!s.registries.has(req.params.name)) return notFound();
            const type = req.json().type;
            if (!["untagged manifests only", "unreferenced blobs only", "untagged manifests and unreferenced blobs"].includes(type)) {
                return json(422, { id: "unprocessable_entity", message: "invalid type" });
            }
            const gc = { uuid: `gc-${s.next++}`, registry_name: req.params.name, status: "requested", type };
            s.gcs.push(gc);
            return json(201, { garbage_collection: gc });
        },
    } };
});
