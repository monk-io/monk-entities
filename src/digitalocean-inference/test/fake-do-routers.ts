// A fake of DigitalOcean's model router API (/v2/gen-ai/models/routers),
// answered the way api.digitalocean.com answered on 2026-12-03: create,
// update and delete answer 200 at once (a router has no status), the list
// shows each router's uuid, name and description only, and a read shows
// its config, regions ["all"] and times. The router DigitalOcean manages
// itself (inference-router) is read without config or times.
import { fakeApi, json, Response } from "monk/test";

export const DO = "https://api.digitalocean.com/v2";

export const PRESETS = [
    {
        slug: "general",
        display_name: "General",
        short_description: "Best for broad everyday language tasks",
        config: {
            policies: [
                { task_slug: "summarization", models: ["glm-5.3-flash", "openai-gpt-5.6-luna"], selection_policy: { prefer: "none" } },
                { task_slug: "translation", models: ["openai-gpt-5.6-luna"], selection_policy: { prefer: "none" } },
            ],
            fallback_models: ["deepseek-v4-flash-0731", "glm-5.3-flash"],
        },
    },
    {
        slug: "writing",
        display_name: "Writing",
        short_description: "Best for content creation and editing",
        config: {
            policies: [{ task_slug: "creative-writing", models: ["qwen3.8-max"], selection_policy: { prefer: "none" } }],
            fallback_models: ["glm-5.3-flash"],
        },
    },
];

export const TASKS = [
    { task_slug: "summarization", name: "Summarization", models: ["glm-5.3-flash"], selection_policy: { prefer: "none" }, category: "general" },
    { task_slug: "translation", name: "Translation", models: ["openai-gpt-5.6-luna"], selection_policy: { prefer: "none" }, category: "general" },
];

export interface RoutersState {
    routers: Map<string, any>;
    /** The requests' bodies, by "METHOD path". */
    bodies: Array<{ route: string; body: any }>;
    next: number;
}

function notFound(): Response {
    return json(404, { id: "not_found", message: "The resource you were accessing could not be found." });
}

function invalid(message: string): Response {
    return json(400, { id: "invalid_argument", message });
}

function page(items: any[], key: string): Response {
    return json(200, { [key]: items, links: {}, meta: { total: items.length, page: 1, pages: 1 } });
}

/** What the list shows of a router (seen live: no config, no times). */
function listed(r: any): any {
    return { uuid: r.uuid, name: r.name, description: r.description };
}

/** What a create or an update may set; a problem with it, or nothing. */
function check(b: any): string | undefined {
    if (!b || typeof b.name !== "string" || !/^[a-z0-9-]{1,255}$/.test(b.name)) return "invalid name";
    if (!Array.isArray(b.fallback_models) || b.fallback_models.length === 0) return "at least one fallback model is required";
    for (const p of b.policies || []) {
        if (!Array.isArray(p.models) || p.models.length === 0) return "a policy needs models";
        if (!p.task_slug && !p.custom_task) return "a policy needs a task";
        if (p.task_slug && !TASKS.some((t) => t.task_slug === p.task_slug)) return `unknown task ${p.task_slug}`;
    }
    return undefined;
}

/** Adds a router to the fake, as if made outside the entity; managed ones read without config or times. */
export function addRouter(s: RoutersState, spec: { name: string; description?: string; managed?: boolean }): any {
    const uuid = `11f1aaaa-0000-4000-8000-${String(s.next++).padStart(12, "0")}`;
    const r: any = spec.managed
        ? { uuid, name: spec.name, description: spec.description }
        : {
            uuid, name: spec.name, description: spec.description ?? "",
            config: { fallback_models: ["glm-5.3-flash"], policies: [] },
            regions: ["all"], created_at: "2026-11-01T00:00:00Z", updated_at: "2026-11-01T00:00:00Z",
        };
    s.routers.set(uuid, r);
    return r;
}

export const routers = fakeApi<RoutersState>(DO, () => {
    const s: RoutersState = { routers: new Map(), bodies: [], next: 1 };
    // Every team has the router DigitalOcean manages.
    addRouter(s, { name: "inference-router", description: "DigitalOcean managed Inference Router", managed: true });
    return { state: s, routes: {
        "GET /gen-ai/models/routers": () => page([...s.routers.values()].map(listed), "model_routers"),
        "GET /gen-ai/models/routers/tasks/presets": () => page(TASKS, "tasks"),
        "POST /gen-ai/models/routers": (req) => {
            const b = req.json();
            s.bodies.push({ route: "POST", body: b });
            const bad = check(b);
            if (bad) return invalid(bad);
            const r = addRouter(s, { name: b.name, description: b.description });
            r.config = { fallback_models: b.fallback_models, policies: b.policies || [] };
            r.created_at = r.updated_at = new Date().toISOString().replace(/\.\d+Z$/, "Z");
            return json(200, { model_router: r });
        },
        "GET /gen-ai/models/routers/:uuid": (req) => {
            if (req.params.uuid === "presets") return page(PRESETS, "presets");
            const r = s.routers.get(req.params.uuid);
            return r ? json(200, { model_router: r }) : notFound();
        },
        "PUT /gen-ai/models/routers/:uuid": (req) => {
            const r = s.routers.get(req.params.uuid);
            if (!r) return notFound();
            const b = req.json();
            s.bodies.push({ route: "PUT", body: b });
            const bad = check(b);
            if (bad) return invalid(bad);
            r.name = b.name;
            if (b.description !== undefined) r.description = b.description;
            r.config = { fallback_models: b.fallback_models, policies: b.policies || [] };
            r.updated_at = new Date().toISOString().replace(/\.\d+Z$/, "Z");
            return json(200, { model_router: r });
        },
        "DELETE /gen-ai/models/routers/:uuid": (req) => {
            if (!s.routers.delete(req.params.uuid)) return notFound();
            return json(200, { uuid: req.params.uuid });
        },
    } };
});
