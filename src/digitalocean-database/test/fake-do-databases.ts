// A fake of DigitalOcean's managed databases API (/v2/databases), answered
// the way api.digitalocean.com answers: a new cluster comes online over a
// few reads, and its connection carries the admin password.
import { fakeApi, json, Response } from "monk/test";

export const DO = "https://api.digitalocean.com/v2";

export interface DbState {
    /** Leave the password out of answers, as without the database:view_credentials scope. */
    hidePassword?: boolean;
    clusters: Map<string, any>;
    reads: Map<string, number>;
    onlineReads: number;
    next: number;
}

function notFound(): Response {
    return json(404, { id: "not_found", message: "The resource you were accessing could not be found." });
}

/** Adds a cluster, as if made outside the entity. */
export function addCluster(s: DbState, b: any, status = "creating"): any {
    const n = s.next++;
    const id = `dddddddd-db00-4000-8000-${String(n).padStart(12, "0")}`;
    const password = `fake-db-password-${n}`;
    const host = `${b.name}-do-user-1-0.db.ondigitalocean.com`;
    const c = {
        id, name: b.name, engine: b.engine, version: b.version ?? "16", status,
        num_nodes: b.num_nodes, region: b.region, size: b.size, tags: b.tags ?? [],
        created_at: new Date().toISOString(),
        connection: {
            uri: `postgresql://doadmin:${password}@${host}:25060/defaultdb?sslmode=require`,
            database: "defaultdb", host, port: 25060, user: "doadmin", password, ssl: true,
        },
        private_connection: {
            uri: `postgresql://doadmin:${password}@private-${host}:25060/defaultdb?sslmode=require`,
            database: "defaultdb", host: `private-${host}`, port: 25060, user: "doadmin", password, ssl: true,
        },
    };
    s.clusters.set(id, c);
    s.reads.set(id, 0);
    return c;
}

/** A cluster as DigitalOcean answers it: without the password when hidePassword is set. */
function shown(s: DbState, c: any): any {
    if (!s.hidePassword) return c;
    const strip = (x: any) => ({ ...x, password: undefined, uri: x.uri.replace(/:[^:@]*@/, ":@") });
    return { ...c, connection: strip(c.connection), private_connection: strip(c.private_connection) };
}

export const databases = fakeApi<DbState>(DO, () => {
    const s: DbState = { clusters: new Map(), reads: new Map(), onlineReads: 2, next: 1 };
    return { state: s, routes: {
        "GET /databases": () => json(200, { databases: [...s.clusters.values()].map((c) => shown(s, c)) }),
        "POST /databases": (req) => {
            const b = req.json();
            if ([...s.clusters.values()].some((c) => c.name === b.name)) {
                return json(422, { id: "unprocessable_entity", message: "name is already in use" });
            }
            return json(201, { database: shown(s, addCluster(s, b)) });
        },
        "GET /databases/:id": (req) => {
            const c = s.clusters.get(req.params.id);
            if (!c) return notFound();
            const n = (s.reads.get(c.id) ?? 0) + 1;
            s.reads.set(c.id, n);
            if (n >= s.onlineReads && (c.status === "creating" || c.status === "resizing")) c.status = "online";
            return json(200, { database: shown(s, c) });
        },
        "PUT /databases/:id/resize": (req) => {
            const c = s.clusters.get(req.params.id);
            if (!c) return notFound();
            const b = req.json();
            c.size = b.size ?? c.size;
            c.num_nodes = b.num_nodes ?? c.num_nodes;
            if (b.storage_size_mib !== undefined) c.storage_size_mib = b.storage_size_mib;
            c.status = "resizing";
            s.reads.set(c.id, 0);
            return { status: 204 };
        },
        "DELETE /databases/:id": (req) => {
            if (!s.clusters.delete(req.params.id)) return notFound();
            return { status: 204 };
        },
    } };
});
