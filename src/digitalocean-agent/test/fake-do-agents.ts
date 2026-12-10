// A fake of DigitalOcean's Agent Platform API (/v2/gen-ai) for the
// digitalocean-agent tests: models, agents, their API keys, knowledge
// bases and guardrails, answered the way api.digitalocean.com answers.
// A new agent deploys over a few reads (waiting, deploying, running), and
// a deleted one undeploys for a read before it is gone.
import { fakeApi, json, Request, Response } from "monk/test";

export const DO = "https://api.digitalocean.com/v2";

export const MODELS = [
    { uuid: "11111111-1111-1111-1111-111111111111", name: "OpenAI GPT-oss-120b", inference_name: "openai-gpt-oss-120b" },
    { uuid: "22222222-2222-2222-2222-222222222222", name: "Llama 3.3 Instruct (70B)", inference_name: "llama3.3-70b-instruct" },
];

export interface AgentsState {
    agents: Map<string, any>;
    /** API keys by agent UUID. */
    keys: Map<string, any[]>;
    /** Agents being deleted: how many more reads find them. */
    deleting: Map<string, number>;
    /** Reads of each agent so far, which move its deployment on. */
    reads: Map<string, number>;
    /** Reads of an agent before it runs. */
    deployReads: number;
    /** How many listings miss a new agent, as DigitalOcean's do for a while. */
    listLag: number;
    /** New agents the listings still miss: how many more listings. */
    unlisted: Map<string, number>;
    /** Models DigitalOcean no longer offers for agents (UUIDs): not listed, and refused in a create or update; agents on them keep running. */
    retired: Set<string>;
    next: number;
}

function notFound(): Response {
    return json(404, { id: "not_found", message: "The resource you were accessing could not be found." });
}

function invalid(message: string): Response {
    return json(400, { id: "invalid_argument", message });
}

function uuid(s: AgentsState): string {
    const n = String(s.next++).padStart(12, "0");
    return `aaaaaaaa-0000-4000-8000-${n}`;
}

/** Adds an agent to the fake, as if made outside the entity. */
export function addAgent(s: AgentsState, fields: any): any {
    const id = uuid(s);
    const a = {
        uuid: id,
        name: fields.name ?? "agent",
        instruction: fields.instruction ?? "",
        description: fields.description ?? "",
        model: MODELS.find((m) => m.uuid === fields.model_uuid) ?? MODELS[0],
        project_id: fields.project_id ?? "proj-default",
        region: fields.region ?? "tor1",
        tags: fields.tags ?? [],
        k: 10,
        temperature: 0.7,
        top_p: 0.9,
        max_tokens: 512,
        provide_citations: false,
        retrieval_method: "RETRIEVAL_METHOD_NONE",
        knowledge_bases: (fields.knowledge_base_uuid ?? []).map((u: string) => ({ uuid: u, name: `kb-${u}` })),
        guardrails: [],
        deployment: { uuid: `dep-${id}`, status: "STATUS_WAITING_FOR_DEPLOYMENT", visibility: "VISIBILITY_PRIVATE", url: "" },
        created_at: "2026-12-01T00:00:00Z",
    };
    s.agents.set(id, a);
    s.keys.set(id, []);
    s.reads.set(id, 0);
    return a;
}

/** Moves the agent's deployment on by one read. */
function advance(s: AgentsState, a: any): void {
    const n = (s.reads.get(a.uuid) ?? 0) + 1;
    s.reads.set(a.uuid, n);
    if (a.deployment.status === "STATUS_RUNNING" || a.deployment.status === "STATUS_FAILED") return;
    if (n >= s.deployReads) {
        a.deployment.status = "STATUS_RUNNING";
        a.deployment.url = `https://${a.uuid.slice(-8)}.agents.do-ai.run`;
    } else if (n >= 1) {
        a.deployment.status = "STATUS_DEPLOYING";
    }
}

function page(items: any[], key: string): Response {
    return json(200, { [key]: items, links: {}, meta: { total: items.length, page: 1, pages: 1 } });
}

function keyInfo(k: any, withSecret: boolean): any {
    const out: any = { uuid: k.uuid, name: k.name, created_at: k.created_at };
    if (withSecret) out.secret_key = k.secret_key;
    return out;
}

function agentOf(s: AgentsState, req: Request): any {
    const id = req.params.uuid;
    if (!s.agents.has(id) || s.deleting.has(id)) return undefined;
    return s.agents.get(id);
}

export const agents = fakeApi<AgentsState>(DO, () => {
    const s: AgentsState = {
        agents: new Map(), keys: new Map(), deleting: new Map(), reads: new Map(), deployReads: 3, next: 1,
        listLag: 0, unlisted: new Map(), retired: new Set(),
    };
    return { state: s, routes: {
        "GET /projects/default": () => json(200, { project: { id: "proj-default", name: "default", is_default: true } }),
        "GET /gen-ai/models": () => page(MODELS.filter((m) => !s.retired.has(m.uuid)), "models"),
        "GET /gen-ai/agents": () => {
            const listed = [...s.agents.values()].filter((a) => {
                const left = s.unlisted.get(a.uuid) ?? 0;
                if (left > 0) s.unlisted.set(a.uuid, left - 1);
                return left <= 0 && !s.deleting.has(a.uuid);
            });
            return page(listed, "agents");
        },
        "POST /gen-ai/agents": (req) => {
            const b = req.json();
            if (!b.name) return invalid("name is required");
            if (!b.instruction) return invalid("instruction is required");
            if (!MODELS.some((m) => m.uuid === b.model_uuid) || s.retired.has(b.model_uuid)) return invalid("model not found");
            for (const k of ["k", "temperature", "top_p", "max_tokens", "provide_citations", "retrieval_method", "guardrail_uuids"]) {
                if (b[k] !== undefined) return invalid(`unknown field "${k}"`);
            }
            const a = addAgent(s, b);
            if (s.listLag > 0) s.unlisted.set(a.uuid, s.listLag);
            return json(200, { agent: a });
        },
        "GET /gen-ai/agents/:uuid": (req) => {
            const id = req.params.uuid;
            const left = s.deleting.get(id);
            if (left !== undefined) {
                if (left <= 0) {
                    s.agents.delete(id);
                    s.deleting.delete(id);
                    return notFound();
                }
                s.deleting.set(id, left - 1);
                const a = s.agents.get(id);
                a.deployment.status = "STATUS_UNDEPLOYING";
                return json(200, { agent: a });
            }
            const a = s.agents.get(id);
            if (!a) return notFound();
            advance(s, a);
            // DigitalOcean's agent carries its API keys, secrets and all.
            return json(200, { agent: { ...a, api_key_infos: s.keys.get(id)!.map((k) => keyInfo(k, true)) } });
        },
        "PUT /gen-ai/agents/:uuid": (req) => {
            const a = agentOf(s, req);
            if (!a) return notFound();
            const b = req.json();
            if (b.uuid && b.uuid !== a.uuid) return invalid("uuid does not match");
            if (b.model_uuid !== undefined) {
                const m = MODELS.find((x) => x.uuid === b.model_uuid);
                if (!m || s.retired.has(m.uuid)) return invalid("model not found");
                a.model = m;
            }
            for (const k of ["name", "instruction", "description", "project_id", "tags", "k", "temperature", "top_p", "max_tokens", "provide_citations", "retrieval_method"]) {
                if (b[k] !== undefined) a[k] = b[k];
            }
            // DigitalOcean answers an update with the agent's own fields
            // only: no model, API keys, knowledge bases or guardrails (seen
            // live, and in recordings/lifecycle).
            const { model: _m, knowledge_bases: _kb, guardrails: _g, ...own } = a;
            return json(200, { agent: own });
        },
        "DELETE /gen-ai/agents/:uuid": (req) => {
            const a = agentOf(s, req);
            if (!a) return notFound();
            s.deleting.set(a.uuid, 1);
            return json(200, { agent: a });
        },
        "PUT /gen-ai/agents/:uuid/deployment_visibility": (req) => {
            const a = agentOf(s, req);
            if (!a) return notFound();
            if (a.deployment.status !== "STATUS_RUNNING") {
                return json(412, { id: "failed_precondition", message: "agent is not deployed" });
            }
            const b = req.json();
            if (!["VISIBILITY_PUBLIC", "VISIBILITY_PRIVATE"].includes(b.visibility)) return invalid("invalid visibility");
            a.deployment.visibility = b.visibility;
            return json(200, { agent: a });
        },
        "POST /gen-ai/agents/:uuid/knowledge_bases/:kb": (req) => {
            const a = agentOf(s, req);
            if (!a) return notFound();
            if (!a.knowledge_bases.some((x: any) => x.uuid === req.params.kb)) {
                a.knowledge_bases.push({ uuid: req.params.kb, name: `kb-${req.params.kb}` });
            }
            return json(200, { agent: a });
        },
        "DELETE /gen-ai/agents/:uuid/knowledge_bases/:kb": (req) => {
            const a = agentOf(s, req);
            if (!a) return notFound();
            const i = a.knowledge_bases.findIndex((x: any) => x.uuid === req.params.kb);
            if (i < 0) return notFound();
            a.knowledge_bases.splice(i, 1);
            return json(200, { agent: a });
        },
        "POST /gen-ai/agents/:uuid/guardrails": (req) => {
            const a = agentOf(s, req);
            if (!a) return notFound();
            for (const g of req.json().guardrails ?? []) {
                if (!a.guardrails.some((x: any) => x.guardrail_uuid === g.guardrail_uuid)) {
                    a.guardrails.push({ guardrail_uuid: g.guardrail_uuid, uuid: g.guardrail_uuid, priority: g.priority, is_attached: true });
                }
            }
            return json(200, { agent: a });
        },
        "DELETE /gen-ai/agents/:uuid/guardrails/:g": (req) => {
            const a = agentOf(s, req);
            if (!a) return notFound();
            const i = a.guardrails.findIndex((x: any) => x.guardrail_uuid === req.params.g);
            if (i < 0) return notFound();
            a.guardrails.splice(i, 1);
            return json(200, { agent: a });
        },
        "GET /gen-ai/agents/:uuid/api_keys": (req) => {
            const a = agentOf(s, req);
            if (!a) return notFound();
            return page(s.keys.get(a.uuid)!.map((k) => keyInfo(k, false)), "api_key_infos");
        },
        "POST /gen-ai/agents/:uuid/api_keys": (req) => {
            const a = agentOf(s, req);
            if (!a) return notFound();
            const k = { uuid: uuid(s), name: req.json().name ?? "key", secret_key: `sk-do-fake-${s.next++}-secret`, created_at: "2026-12-01T00:00:00Z" };
            s.keys.get(a.uuid)!.push(k);
            return json(200, { api_key_info: keyInfo(k, true) });
        },
        "PUT /gen-ai/agents/:uuid/api_keys/:key/regenerate": (req) => {
            const a = agentOf(s, req);
            if (!a) return notFound();
            const k = s.keys.get(a.uuid)!.find((x) => x.uuid === req.params.key);
            if (!k) return notFound();
            k.secret_key = `sk-do-fake-${s.next++}-secret`;
            return json(200, { api_key_info: keyInfo(k, true) });
        },
        "DELETE /gen-ai/agents/:uuid/api_keys/:key": (req) => {
            const a = agentOf(s, req);
            if (!a) return notFound();
            const list = s.keys.get(a.uuid)!;
            const i = list.findIndex((x) => x.uuid === req.params.key);
            if (i < 0) return notFound();
            list.splice(i, 1);
            return json(200, { api_key_info: { uuid: req.params.key } });
        },
    } };
});
