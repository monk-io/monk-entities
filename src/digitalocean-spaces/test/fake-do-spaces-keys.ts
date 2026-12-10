// A fake of DigitalOcean's Spaces keys API (/v2/spaces/keys), answered the
// way api.digitalocean.com answers: a key's secret is shown only when the
// key is made.
import { fakeApi, json, Response } from "monk/test";

export const DO = "https://api.digitalocean.com/v2";

export interface KeysState {
    keys: Map<string, any>;
    next: number;
}

function notFound(): Response {
    return json(404, { id: "not_found", message: "The resource you were accessing could not be found." });
}

function shown(k: any): any {
    // An all-buckets grant (bucket "") comes back without its bucket, as
    // DigitalOcean answers it: [{ permission: "fullaccess" }].
    const grants = k.grants.map((g: any) => (g.bucket ? { bucket: g.bucket, permission: g.permission } : { permission: g.permission }));
    return { name: k.name, access_key: k.access_key, grants, created_at: k.created_at };
}

export const spacesKeys = fakeApi<KeysState>(DO, () => {
    const s: KeysState = { keys: new Map(), next: 1 };
    return { state: s, routes: {
        "GET /spaces/keys": (req) => {
            const all = [...s.keys.values()].filter((k) => !req.query.name || k.name === req.query.name);
            return json(200, { keys: all.map(shown), links: {}, meta: { total: all.length } });
        },
        "POST /spaces/keys": (req) => {
            const b = req.json();
            if (typeof b.name !== "string" || b.name.length < 3 || b.name.length > 128) {
                return json(400, { id: "bad_request", message: "key name must be 3-128 characters long" });
            }
            for (const g of b.grants || []) {
                if (!["read", "readwrite", "fullaccess", ""].includes(g.permission)) return json(400, { id: "bad_request", message: "invalid permission" });
            }
            const n = s.next++;
            // A key with full access to all buckets has only that grant:
            // DigitalOcean drops the others ([{ permission: "fullaccess" }]).
            const all = (b.grants || []).find((g: any) => !g.bucket && g.permission === "fullaccess");
            const k = { name: b.name, grants: all ? [all] : (b.grants || []), access_key: `DOFAKEACCESS${n}`, secret_key: `fake-spaces-secret-${n}`, created_at: new Date().toISOString() };
            s.keys.set(k.access_key, k);
            return json(201, { key: { ...shown(k), secret_key: k.secret_key } });
        },
        "GET /spaces/keys/:key": (req) => {
            const k = s.keys.get(req.params.key);
            return k ? json(200, { key: shown(k) }) : notFound();
        },
        "PUT /spaces/keys/:key": (req) => {
            const k = s.keys.get(req.params.key);
            if (!k) return notFound();
            const b = req.json();
            if (b.name !== undefined && (b.name.length < 3 || b.name.length > 128)) {
                return json(400, { id: "bad_request", message: "key name must be 3-128 characters long" });
            }
            // DigitalOcean renames a key, but won't change its grants.
            k.name = b.name ?? k.name;
            return json(200, { key: shown(k) });
        },
        "DELETE /spaces/keys/:key": (req) => {
            if (!s.keys.delete(req.params.key)) return notFound();
            return { status: 204 };
        },
    } };
});
