// A fake of DigitalOcean's Dedicated Inference API (/v2/dedicated-inferences)
// and the VPC list, answered the way api.digitalocean.com answers: create,
// update and delete return 202, and the instance moves through its states
// over a few reads (new, provisioning, active; deleting, then gone).
import { fakeApi, json, Request, Response } from "monk/test";

export const DO = "https://api.digitalocean.com/v2";

export const VPCS = [
    { id: "vpc-atl1-default", name: "default-atl1", region: "atl1", default: true },
    { id: "vpc-atl1-other", name: "other", region: "atl1", default: false },
    { id: "vpc-tor1-default", name: "default-tor1", region: "tor1", default: true },
];

export interface InferenceState {
    instances: Map<string, any>;
    tokens: Map<string, any[]>;
    /** Reads of each instance so far, which move it on. */
    reads: Map<string, number>;
    /** Reads before a new or updated instance is active. */
    readyReads: number;
    /** Instances being deleted: how many more reads find them. */
    deleting: Map<string, number>;
    /** Whether the list shows instances being deleted (as deleting), as a list read during the delete may. */
    listDeleting: boolean;
    /** The requests' bodies, by "METHOD path". */
    bodies: Array<{ route: string; body: any }>;
    next: number;
}

function notFound(): Response {
    return json(404, { id: "not_found", message: "The resource you were accessing could not be found." });
}

function invalid(message: string): Response {
    return json(422, { id: "unprocessable_entity", message });
}

function id(s: InferenceState): string {
    return `dddddddd-0000-4000-8000-${String(s.next++).padStart(12, "0")}`;
}

function makeToken(s: InferenceState, instance: string, name: string, managed = false): any {
    const t = { id: id(s), name, value: `di_fake_${s.next++}_secret`, created_at: "2026-12-01T00:00:00Z", is_managed: managed };
    s.tokens.get(instance)!.push(t);
    return t;
}

function shown(t: any, withValue: boolean): any {
    const out: any = { id: t.id, name: t.name, created_at: t.created_at, is_managed: t.is_managed };
    if (withValue) out.value = t.value;
    return out;
}

/** Adds an instance to the fake, as if made outside the entity. */
export function addInstance(s: InferenceState, spec: any): any {
    const i = {
        id: id(s),
        status: "new",
        region: spec.region,
        vpc_uuid: spec.vpc?.uuid,
        spec: { ...spec, model_deployments: spec.model_deployments.map((m: any) => ({ ...m, model_id: m.model_id || id(s) })) },
        endpoints: {},
        created_at: "2026-12-01T00:00:00Z",
        updated_at: "2026-12-01T00:00:00Z",
    };
    s.instances.set(i.id, i);
    s.tokens.set(i.id, []);
    s.reads.set(i.id, 0);
    return i;
}

function advance(s: InferenceState, i: any): void {
    if (i.status === "active" || i.status === "error") return;
    const n = (s.reads.get(i.id) ?? 0) + 1;
    s.reads.set(i.id, n);
    if (n >= s.readyReads) {
        i.status = "active";
        const host = i.id.slice(-8);
        i.endpoints = {
            private_endpoint_fqdn: `https://${host}-private-dedicated-inference.do-infra.ai`,
            ...(i.spec.enable_public_endpoint ? { public_endpoint_fqdn: `https://${host}-public-dedicated-inference.do-infra.ai` } : {}),
        };
    } else {
        i.status = i.status === "updating" ? "updating" : "provisioning";
    }
}

function checkSpec(spec: any): string | undefined {
    if (!spec) return "spec is required";
    for (const k of ["version", "name", "region", "vpc", "enable_public_endpoint", "model_deployments"]) {
        if (spec[k] === undefined) return `spec.${k} is required`;
    }
    if (!/^[a-zA-Z0-9_-]+$/.test(spec.name)) return "spec.name is invalid";
    if (!["atl1", "nyc2", "tor1"].includes(spec.region)) return "spec.region is invalid";
    if (!spec.vpc.uuid) return "spec.vpc.uuid is required";
    if (!Array.isArray(spec.model_deployments) || spec.model_deployments.length === 0) return "spec.model_deployments needs one";
    for (const m of spec.model_deployments) {
        for (const a of m.accelerators || []) {
            if (!a.accelerator_slug || !a.type || !(a.scale >= 1)) return "accelerator needs scale, type and accelerator_slug";
        }
    }
    return undefined;
}

function live(s: InferenceState, req: Request): any {
    const i = s.instances.get(req.params.id);
    if (!i || s.deleting.has(i.id)) return undefined;
    return i;
}

/**
 * An instance as the list shows it: DigitalOcean's list documents the
 * instance's attributes without its spec, and so without its name.
 */
function listed(i: any): any {
    const { spec: _spec, pending_deployment_spec: _pending, ...rest } = i;
    return rest;
}

/**
 * A spec as DigitalOcean answers it (seen live, see the lifecycle
 * recording): without the name (the instance carries it), and with the VPC
 * as vpc_config.vpc_uuid rather than vpc.uuid as it is sent.
 */
function answeredSpec(spec: any): any {
    if (!spec) return spec;
    const { name: _name, vpc, ...rest } = spec;
    return { ...rest, vpc_config: { vpc_uuid: vpc?.uuid } };
}

/** An instance as a read, create or update answers it: its name on the instance, its spec as answered. */
function answered(i: any): any {
    return { ...i, name: i.spec?.name, spec: answeredSpec(i.spec) };
}

function page(items: any[], key: string): Response {
    return json(200, { [key]: items, links: {}, meta: { total: items.length } });
}

export const inference = fakeApi<InferenceState>(DO, () => {
    const s: InferenceState = {
        instances: new Map(), tokens: new Map(), reads: new Map(), readyReads: 3, deleting: new Map(), listDeleting: false, bodies: [], next: 1,
    };
    return { state: s, routes: {
        "GET /vpcs": () => page(VPCS, "vpcs"),
        "GET /dedicated-inferences": (req) => {
            const region = req.query.region;
            const found = [...s.instances.values()].filter((i) => (s.listDeleting || !s.deleting.has(i.id)) && (!region || i.region === region));
            return page(found.map((i) => (s.deleting.has(i.id) ? { ...listed(i), status: "deleting" } : listed(i))), "dedicated_inferences");
        },
        "POST /dedicated-inferences": (req) => {
            const b = req.json();
            s.bodies.push({ route: "POST /dedicated-inferences", body: b });
            const bad = checkSpec(b.spec);
            if (bad) return invalid(bad);
            if ([...s.instances.values()].some((i) => i.spec.name === b.spec.name && !s.deleting.has(i.id))) {
                return invalid("a dedicated inference with this name already exists");
            }
            const i = addInstance(s, b.spec);
            i.created_at = new Date().toISOString();
            const t = makeToken(s, i.id, "default", true);
            return json(202, { dedicated_inference: answered(i), token: shown(t, true) });
        },
        "GET /dedicated-inferences/:id": (req) => {
            if (req.params.id === "sizes") {
                return json(200, {
                    enabled_regions: ["atl1", "nyc2", "tor1"],
                    sizes: [{ gpu_slug: "gpu-mi300x1-192gb", price_per_hour: "2", region: "atl1", currency: "USD" }],
                });
            }
            const left = s.deleting.get(req.params.id);
            if (left !== undefined) {
                if (left <= 0) {
                    s.instances.delete(req.params.id);
                    s.deleting.delete(req.params.id);
                    return notFound();
                }
                s.deleting.set(req.params.id, left - 1);
                return json(200, { dedicated_inference: { ...answered(s.instances.get(req.params.id)), status: "deleting" } });
            }
            const i = s.instances.get(req.params.id);
            if (!i) return notFound();
            advance(s, i);
            return json(200, { dedicated_inference: answered(i) });
        },
        "PATCH /dedicated-inferences/:id": (req) => {
            const i = live(s, req);
            if (!i) return notFound();
            const b = req.json();
            s.bodies.push({ route: "PATCH /dedicated-inferences/:id", body: b });
            if (b.spec) {
                const bad = checkSpec(b.spec);
                if (bad) return invalid(bad);
                i.spec = { ...b.spec, model_deployments: b.spec.model_deployments.map((m: any) => ({ ...m, model_id: m.model_id || id(s) })) };
            }
            i.status = "updating";
            s.reads.set(i.id, 0);
            return json(202, { dedicated_inference: answered(i) });
        },
        "DELETE /dedicated-inferences/:id": (req) => {
            // Seen live: a delete sent again while one is going is refused.
            if (s.deleting.has(req.params.id)) return json(403, { id: "forbidden", message: "Dedicated Inference existing operation in progress" });
            const i = live(s, req);
            if (!i) return notFound();
            s.deleting.set(i.id, 1);
            return json(202, {});
        },
        "GET /dedicated-inferences/:id/tokens": (req) => {
            const i = live(s, req);
            if (!i) return notFound();
            return page(s.tokens.get(i.id)!.map((t) => shown(t, false)), "tokens");
        },
        "POST /dedicated-inferences/:id/tokens": (req) => {
            const i = live(s, req);
            if (!i) return notFound();
            const name = req.json().name;
            if (!name || !/^[a-zA-Z0-9_-]+$/.test(name)) return invalid("name is invalid");
            return json(202, { token: shown(makeToken(s, i.id, name), true) });
        },
        "DELETE /dedicated-inferences/:id/tokens/:token": (req) => {
            const i = live(s, req);
            if (!i) return notFound();
            const list = s.tokens.get(i.id)!;
            const n = list.findIndex((t) => t.id === req.params.token);
            if (n < 0) return notFound();
            list.splice(n, 1);
            return { status: 204 };
        },
    } };
});
