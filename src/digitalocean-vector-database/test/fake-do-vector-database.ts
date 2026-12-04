// A fake of DigitalOcean's Vector Databases API (/v2/vector-databases) and
// the default project, answered the way api.digitalocean.com answered on
// 2026-12-03 (seen live, where it differs from the spec): an empty list (of
// databases or backups) is `{}`; create answers 200 with status pending and
// no endpoints, and the database moves through creating to active over a few
// reads; DELETE answers 200 `{}` (not 204), and the database is deleting for
// a read, then 404 "vector database not found".
import { fakeApi, json, Request, Response } from "monk/test";

export const DO = "https://api.digitalocean.com/v2";
export const PROJECT = "11111111-0000-4000-8000-000000000001";
export const SIZES = ["small", "medium", "large"];
export const REGIONS = ["tor1", "ams3", "atl1", "ric1"];

export interface VectorState {
    dbs: Map<string, any>;
    /** Admin API tokens, by database ID. */
    tokens: Map<string, string>;
    backups: Map<string, any[]>;
    restores: Map<string, any>;
    /** Reads of each database so far, which move it on. */
    reads: Map<string, number>;
    /** Reads before a new or resized database is active. */
    readyReads: number;
    /**
     * Whether a resize leaves the database active at its old size for
     * readyReads reads before the new size shows (default: the new size
     * shows at once, with status resizing).
     */
    resizeLag: boolean;
    /** Databases being deleted: how many more reads find them. */
    deleting: Map<string, number>;
    /** The requests' bodies, by "METHOD route". */
    bodies: Array<{ route: string; body: any }>;
    next: number;
}

function notFound(): Response {
    return json(404, { code: 5, error: "vector database not found", message: "vector database not found" });
}

function invalid(message: string): Response {
    return json(422, { id: "unprocessable_entity", message });
}

function newId(s: VectorState): string {
    return `vvvvvvvv-0000-4000-8000-${String(s.next++).padStart(12, "0")}`;
}

/** Adds a database to the fake, as if made outside the entity. */
export function addDb(s: VectorState, b: any): any {
    const id = newId(s);
    const host = `${b.name}-${b.region}-${id.slice(-8)}`;
    const v = {
        id,
        name: b.name,
        region: b.region,
        size: b.size,
        project_id: b.project_id || PROJECT,
        owner_uuid: "00000000-0000-0000-0000-000000000000",
        status: "pending",
        tags: b.tags || [],
        config: { default_quantization: "rq", enable_auto_schema: true, weaviate_version: "1.39.2" },
        endpoints: {},
        host,
        created_at: "2026-12-01T00:00:00Z",
        updated_at: "2026-12-01T00:00:00Z",
    };
    s.dbs.set(id, v);
    s.tokens.set(id, `wv_fake_${s.next++}_admin_token`);
    s.backups.set(id, [{ backup_id: `vectordb-${id}-20261201-120000`, status: "SUCCESS", started_at: "2026-12-01T12:00:00Z", completed_at: "2026-12-01T12:01:00Z" }]);
    s.reads.set(id, 0);
    return v;
}

/** A database as the API shows it (without the fake's own fields). */
function shown(v: any): any {
    const { host: _host, resizing_to: _to, ...rest } = v;
    return rest;
}

function advance(s: VectorState, v: any): void {
    if (v.resizing_to) {
        const n = (s.reads.get(v.id) ?? 0) + 1;
        s.reads.set(v.id, n);
        if (n >= s.readyReads) {
            v.size = v.resizing_to;
            delete v.resizing_to;
        }
        return;
    }
    if (v.status === "active" || v.status === "errored") return;
    const n = (s.reads.get(v.id) ?? 0) + 1;
    s.reads.set(v.id, n);
    if (n >= s.readyReads) {
        v.status = "active";
        v.endpoints = { http: `https://${v.host}.weaviate.ondigitalocean.com`, grpc: `${v.host}-grpc.weaviate.ondigitalocean.com:443` };
    } else if (v.status === "pending") {
        v.status = "creating";
    }
}

function live(s: VectorState, req: Request): any {
    const v = s.dbs.get(req.params.id);
    if (!v || s.deleting.has(v.id)) return undefined;
    return v;
}

function check(b: any): string | undefined {
    for (const k of ["name", "project_id", "region", "size"]) if (!b?.[k]) return `${k} is required`;
    if (!REGIONS.includes(b.region)) return `region ${b.region} is not supported`;
    if (!SIZES.includes(b.size)) return `size ${b.size} is not supported`;
    return undefined;
}

export const vectorDbs = fakeApi<VectorState>(DO, () => {
    const s: VectorState = {
        dbs: new Map(), tokens: new Map(), backups: new Map(), restores: new Map(), reads: new Map(),
        readyReads: 3, resizeLag: false, deleting: new Map(), bodies: [], next: 1,
    };
    return { state: s, routes: {
        "GET /projects/default": () => json(200, { project: { id: PROJECT, name: "Default", is_default: true } }),
        "GET /vector-databases": () => {
            const found = [...s.dbs.values()].filter((v) => !s.deleting.has(v.id));
            // Seen live: no databases answers {}.
            if (found.length === 0) return json(200, {});
            return json(200, { vector_dbs: found.map(shown), total: found.length });
        },
        "POST /vector-databases": (req) => {
            const b = req.json();
            s.bodies.push({ route: "POST /vector-databases", body: b });
            const bad = check(b);
            if (bad) return invalid(bad);
            if ([...s.dbs.values()].some((v) => v.name === b.name && !s.deleting.has(v.id))) {
                return invalid("a vector database with this name already exists");
            }
            const v = addDb(s, b);
            v.created_at = new Date().toISOString();
            return json(200, { vector_db: shown(v) });
        },
        "GET /vector-databases/:id": (req) => {
            if (req.params.id === "plans") {
                return json(200, { plans: [
                    { size: "small", vcpu: 1, disk_mib: 3072, usable_memory_mib: 2048, monthly_price: "20", hourly_price: "0.027397", enabled_regions: REGIONS },
                    { size: "medium", vcpu: 2, disk_mib: 11264, usable_memory_mib: 4096, monthly_price: "120", hourly_price: "0.164384", enabled_regions: REGIONS },
                ] });
            }
            const left = s.deleting.get(req.params.id);
            if (left !== undefined) {
                if (left <= 0) {
                    s.dbs.delete(req.params.id);
                    s.deleting.delete(req.params.id);
                    return notFound();
                }
                s.deleting.set(req.params.id, left - 1);
                return json(200, { vector_db: { ...shown(s.dbs.get(req.params.id)), status: "deleting" } });
            }
            const v = s.dbs.get(req.params.id);
            if (!v) return notFound();
            advance(s, v);
            return json(200, { vector_db: shown(v) });
        },
        "PUT /vector-databases/:id": (req) => {
            const v = live(s, req);
            if (!v) return notFound();
            const b = req.json();
            s.bodies.push({ route: "PUT /vector-databases/:id", body: b });
            if (b.project_id) v.project_id = b.project_id;
            if (b.config) v.config = { ...v.config, ...b.config };
            return json(200, { vector_db: shown(v) });
        },
        "DELETE /vector-databases/:id": (req) => {
            const v = live(s, req);
            if (!v) return notFound();
            s.deleting.set(v.id, 1);
            return json(200, {});
        },
        "PUT /vector-databases/:id/tags": (req) => {
            const v = live(s, req);
            if (!v) return notFound();
            const b = req.json();
            s.bodies.push({ route: "PUT /vector-databases/:id/tags", body: b });
            v.tags = b.tags || [];
            return json(200, { vector_db: shown(v) });
        },
        "POST /vector-databases/:id/resize": (req) => {
            const v = live(s, req);
            if (!v) return notFound();
            const b = req.json();
            s.bodies.push({ route: "POST /vector-databases/:id/resize", body: b });
            if (!SIZES.includes(b.size)) return invalid(`size ${b.size} is not supported`);
            s.reads.set(v.id, 0);
            if (s.resizeLag) {
                v.resizing_to = b.size;
                return json(200, { vector_db: shown(v) });
            }
            v.size = b.size;
            v.status = "resizing";
            return json(200, { vector_db: shown(v) });
        },
        "GET /vector-databases/:id/credentials": (req) => {
            const v = live(s, req);
            if (!v) return notFound();
            return json(200, { user_id: "do-admin", api_token: s.tokens.get(v.id) });
        },
        "GET /vector-databases/:id/backups": (req) => {
            const v = live(s, req);
            if (!v) return notFound();
            const list = s.backups.get(v.id)!;
            return json(200, list.length === 0 ? {} : { backups: list });
        },
        "POST /vector-databases/:id/backups/:backup/restore": (req) => {
            const v = live(s, req);
            if (!v) return notFound();
            if (!s.backups.get(v.id)!.some((b) => b.backup_id === req.params.backup)) return notFound();
            s.bodies.push({ route: "POST /vector-databases/:id/backups/:backup/restore", body: req.json() });
            s.restores.set(`${v.id}/${req.params.backup}`, { backup_id: req.params.backup, status: "STARTED" });
            v.last_restore_id = req.params.backup;
            return json(200, { backup_id: req.params.backup, status: "STARTED" });
        },
        "GET /vector-databases/:id/backups/:backup/restore": (req) => {
            const v = live(s, req);
            if (!v) return notFound();
            const r = s.restores.get(`${v.id}/${req.params.backup}`);
            if (!r) return notFound();
            // Running for one read, then done.
            r.reads = (r.reads ?? 0) + 1;
            if (r.reads > 1) r.status = "SUCCESS";
            return json(200, { backup_id: r.backup_id, status: r.status });
        },
    } };
});
