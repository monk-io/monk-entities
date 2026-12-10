// A fake of DigitalOcean's Agent Platform knowledge bases (with data
// sources and indexing jobs) and workspaces, answered the way
// api.digitalocean.com answers. A new knowledge base's database comes
// online over a few reads.
import { fakeApi, json, Request, Response } from "monk/test";

export const DO = "https://api.digitalocean.com/v2";

export const EMBEDDINGS = [
    { uuid: "33333333-3333-3333-3333-333333333333", name: "GTE Large EN v1.5", inference_name: "gte-large-en-v1.5" },
    { uuid: "44444444-4444-4444-4444-444444444444", name: "All MiniLM L6 v2", inference_name: "all-mini-lm-l6-v2" },
];

export interface KbState {
    kbs: Map<string, any>;
    sources: Map<string, any[]>;
    /** Reads of each knowledge base so far, which bring its database online. */
    reads: Map<string, number>;
    onlineReads: number;
    /** How many listings miss a new knowledge base, as DigitalOcean's do for a while. */
    listLag: number;
    /** New knowledge bases the listings still miss: how many more listings. */
    unlisted: Map<string, number>;
    jobs: any[];
    workspaces: Map<string, any>;
    /** Agents by workspace. */
    members: Map<string, string[]>;
    /** OpenSearch databases, by ID. */
    databases: Set<string>;
    next: number;
}

function notFound(): Response {
    return json(404, { id: "not_found", message: "The resource you were accessing could not be found." });
}

function invalid(message: string): Response {
    return json(400, { id: "invalid_argument", message });
}

function id(s: KbState): string {
    return `kkkkkkkk-0000-4000-8000-${String(s.next++).padStart(12, "0")}`;
}

function page(items: any[], key: string): Response {
    return json(200, { [key]: items, links: {}, meta: { total: items.length } });
}

function source(s: KbState, b: any): any | string {
    if (!b.spaces_data_source && !b.web_crawler_data_source) return "a data source needs spaces_data_source or web_crawler_data_source";
    if (b.web_crawler_data_source && !["SCOPED", "PATH", "DOMAIN", "SUBDOMAINS", "SITEMAP"].includes(b.web_crawler_data_source.crawling_option)) {
        return "invalid crawling_option";
    }
    return {
        uuid: id(s),
        spaces_data_source: b.spaces_data_source,
        web_crawler_data_source: b.web_crawler_data_source,
        chunking_algorithm: b.chunking_algorithm,
        created_at: "2026-12-01T00:00:00Z",
    };
}

/** Adds a knowledge base to the fake, as if made outside the entity. */
export function addKb(s: KbState, fields: any): any {
    const kb = {
        uuid: id(s),
        name: fields.name,
        region: fields.region ?? "tor1",
        tags: fields.tags ?? [],
        embedding_model_uuid: fields.embedding_model_uuid ?? EMBEDDINGS[0].uuid,
        project_id: fields.project_id ?? "proj-default",
        database_id: fields.database_id ?? `db-${s.next++}`,
        created_at: "2026-12-01T00:00:00Z",
    };
    s.kbs.set(kb.uuid, kb);
    s.databases.add(kb.database_id);
    s.sources.set(kb.uuid, []);
    s.reads.set(kb.uuid, 0);
    return kb;
}

function kbOf(s: KbState, req: Request, key = "uuid"): any {
    return s.kbs.get(req.params[key]);
}

export const kb = fakeApi<KbState>(DO, () => {
    const s: KbState = {
        kbs: new Map(), sources: new Map(), reads: new Map(), onlineReads: 2, jobs: [], listLag: 0, unlisted: new Map(),
        workspaces: new Map(), members: new Map(), databases: new Set(), next: 1,
    };
    /** An indexing job takes in every data source the knowledge base has. */
    const index = (kbId: string, only?: string[]) => {
        for (const src of s.sources.get(kbId) || []) {
            if (only && only.length && !only.includes(src.uuid)) continue;
            src.last_datasource_indexing_job = { status: "DATA_SOURCE_STATUS_IN_PROGRESS" };
        }
    };
    return { state: s, routes: {
        "GET /projects/default": () => json(200, { project: { id: "proj-default", name: "default", is_default: true } }),
        "GET /gen-ai/models": (req) => {
            if (req.query.usecases !== "MODEL_USECASE_KNOWLEDGEBASE") return page([], "models");
            return page(EMBEDDINGS, "models");
        },
        "GET /gen-ai/knowledge_bases": () => page([...s.kbs.values()].filter((k) => {
            const left = s.unlisted.get(k.uuid) ?? 0;
            if (left > 0) s.unlisted.set(k.uuid, left - 1);
            return left <= 0;
        }), "knowledge_bases"),
        "POST /gen-ai/knowledge_bases": (req) => {
            const b = req.json();
            if (!b.name || !b.region) return invalid("name and region are required");
            if (!EMBEDDINGS.some((m) => m.uuid === b.embedding_model_uuid)) return invalid("embedding model not found");
            if (b.size && !/^OPEN_SEARCH_PLAN_SIZE_/.test(b.size)) return invalid("invalid size");
            const made = addKb(s, b);
            if (s.listLag > 0) s.unlisted.set(made.uuid, s.listLag);
            for (const d of b.datasources || []) {
                const src = source(s, d);
                if (typeof src === "string") return invalid(src);
                s.sources.get(made.uuid)!.push(src);
            }
            if ((b.datasources || []).length > 0) {
                made.last_indexing_job = { uuid: id(s), status: "INDEX_JOB_STATUS_IN_PROGRESS" };
                index(made.uuid);
            }
            return json(200, { knowledge_base: made });
        },
        "GET /gen-ai/knowledge_bases/:uuid": (req) => {
            const k = kbOf(s, req);
            if (!k) return notFound();
            const n = (s.reads.get(k.uuid) ?? 0) + 1;
            s.reads.set(k.uuid, n);
            if (n >= s.onlineReads && k.last_indexing_job?.status === "INDEX_JOB_STATUS_IN_PROGRESS") {
                k.last_indexing_job.status = "INDEX_JOB_STATUS_COMPLETED";
            }
            // CREATING is the field's default, which DigitalOcean leaves out.
            return json(200, n >= s.onlineReads ? { knowledge_base: k, database_status: "ONLINE" } : { knowledge_base: k });
        },
        "PUT /gen-ai/knowledge_bases/:uuid": (req) => {
            const k = kbOf(s, req);
            if (!k) return notFound();
            const b = req.json();
            for (const f of ["name", "tags", "project_id"]) if (b[f] !== undefined) k[f] = b[f];
            return json(200, { knowledge_base: k });
        },
        "DELETE /gen-ai/knowledge_bases/:uuid": (req) => {
            const k = kbOf(s, req);
            if (!k) return notFound();
            s.kbs.delete(k.uuid);
            return json(200, { uuid: k.uuid });
        },
        "GET /gen-ai/knowledge_bases/:kb/data_sources": (req) => {
            const k = kbOf(s, req, "kb");
            if (!k) return notFound();
            return page(s.sources.get(k.uuid)!, "knowledge_base_data_sources");
        },
        "POST /gen-ai/knowledge_bases/:kb/data_sources": (req) => {
            const k = kbOf(s, req, "kb");
            if (!k) return notFound();
            const src = source(s, req.json());
            if (typeof src === "string") return invalid(src);
            s.sources.get(k.uuid)!.push(src);
            return json(200, { knowledge_base_data_source: src });
        },
        "DELETE /gen-ai/knowledge_bases/:kb/data_sources/:ds": (req) => {
            const k = kbOf(s, req, "kb");
            if (!k) return notFound();
            const list = s.sources.get(k.uuid)!;
            const i = list.findIndex((x) => x.uuid === req.params.ds);
            if (i < 0) return notFound();
            list.splice(i, 1);
            return json(200, { knowledge_base_uuid: k.uuid, data_source_uuid: req.params.ds });
        },
        "POST /gen-ai/indexing_jobs": (req) => {
            const b = req.json();
            const k = s.kbs.get(b.knowledge_base_uuid);
            if (!k) return notFound();
            const job = { uuid: id(s), knowledge_base_uuid: k.uuid, status: "INDEX_JOB_STATUS_PENDING", data_source_uuids: b.data_source_uuids || [] };
            s.jobs.push(job);
            k.last_indexing_job = job;
            index(k.uuid, b.data_source_uuids);
            return json(200, { job });
        },
        "DELETE /databases/:db": (req) => {
            if (!s.databases.has(req.params.db)) return notFound();
            s.databases.delete(req.params.db);
            return { status: 204 };
        },
        "GET /gen-ai/workspaces": () => page([...s.workspaces.values()], "workspaces"),
        "POST /gen-ai/workspaces": (req) => {
            const b = req.json();
            if (!b.name) return invalid("name is required");
            const w = { uuid: id(s), name: b.name, description: b.description ?? "", created_at: new Date().toISOString() };
            s.workspaces.set(w.uuid, w);
            s.members.set(w.uuid, [...(b.agent_uuids || [])]);
            return json(200, { workspace: w });
        },
        "GET /gen-ai/workspaces/:w": (req) => {
            const w = s.workspaces.get(req.params.w);
            return w ? json(200, { workspace: w }) : notFound();
        },
        "PUT /gen-ai/workspaces/:w": (req) => {
            const w = s.workspaces.get(req.params.w);
            if (!w) return notFound();
            const b = req.json();
            if (b.name !== undefined) w.name = b.name;
            if (b.description !== undefined) w.description = b.description;
            return json(200, { workspace: w });
        },
        "DELETE /gen-ai/workspaces/:w": (req) => {
            const w = s.workspaces.get(req.params.w);
            if (!w) return notFound();
            if (s.members.get(w.uuid)!.length > 0) return json(412, { id: "failed_precondition", message: "workspace has agents" });
            s.workspaces.delete(w.uuid);
            return json(200, { workspace_uuid: w.uuid });
        },
        "GET /gen-ai/workspaces/:w/agents": (req) => {
            const w = s.workspaces.get(req.params.w);
            if (!w) return notFound();
            return page(s.members.get(w.uuid)!.map((u) => ({ uuid: u, name: `agent-${u}` })), "agents");
        },
        "PUT /gen-ai/workspaces/:w/agents": (req) => {
            const w = s.workspaces.get(req.params.w);
            if (!w) return notFound();
            const b = req.json();
            for (const [k, list] of s.members) s.members.set(k, list.filter((u) => !(b.agent_uuids || []).includes(u)));
            s.members.get(w.uuid)!.push(...(b.agent_uuids || []));
            return json(200, { workspace: w });
        },
    } };
});
