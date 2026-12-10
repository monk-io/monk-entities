import cli from "cli";
import { action, Args, MonkEntity } from "monkec/base";
import { deleteIfExists, httpFailure } from "monkec/resilience";
import {
    request, field, listAll, createOnce, findPending, clearPending, madeSince, FindCreated, PendingCreate,
} from "monkec/digitalocean";

/** A task the router sends to its own models, named by you instead of a task preset. */
export interface RouterCustomTask {
    /** @description Task name, e.g. Custom Summarization */
    name: string;
    /** @description Short description of the task, which the router matches prompts against */
    description: string;
}

/** Which models serve one kind of task. */
export interface RouterPolicy {
    /** @description Task preset slug, e.g. summarization; `monk do <instance>/presets` lists them. Omit it for a custom_task */
    task_slug?: string;
    /** @description A task of your own instead of a task preset */
    custom_task?: RouterCustomTask;
    /** @description Models for the task (serverless inference model slugs, e.g. openai-gpt-5.4) */
    models: string[];
    /** @description How a model is picked among them: none, cheapest or fastest (default none) */
    prefer?: string;
}

export interface ModelRouterDefinition {
    /** @description Router name, unique in the team: lowercase a-z, 0-9 and hyphens, at most 255 characters */
    name: string;
    /** @description Router description */
    router_description?: string;
    /**
     * @description Router preset slug (general, writing, software-engineering, ...); its policies and
     * fallback models are used where policies or fallback_models are not set. `monk do <instance>/presets` lists them
     */
    preset?: string;
    /** @description Models to fall back on, in order; at least one (from the preset when not set) */
    fallback_models?: string[];
    /** @description Task routing policies (from the preset when not set) */
    policies?: RouterPolicy[];
}

export interface ModelRouterState extends PendingCreate {
    /** @description Router UUID */
    id?: string;
    /** @description Router name, the model name clients call it by */
    name?: string;
    /** @description Whether it existed before the entity; then it is not changed, and left in place on delete */
    existing?: boolean;
    /** @description When a create whose answer was lost was sent (ms), until the router is found */
    create_sent?: number;
    /** @description Unused here: a router is created and updated as defined (part of the shared lost-create state) */
    pending_digest?: string;
}

const ROUTERS = "/v2/gen-ai/models/routers";
const NAME = /^[a-z0-9-]{1,255}$/;
const PREFER = ["none", "cheapest", "fastest"];

/**
 * A model router of DigitalOcean's serverless inference
 * (`/v2/gen-ai/models/routers`): one model name that sends each prompt to a
 * model picked by the kind of task it is, with fallback models when the
 * picked one fails. Clients call it like a model, by its name, with a model
 * access key made in the control panel.
 *
 * The router is configured from a preset, from policies and fallback
 * models, or from a preset with some of them replaced. An update sends the
 * whole configuration again (PUT).
 *
 * A router with the same name that existed before, such as the
 * `inference-router` DigitalOcean manages itself, is used as it is: never
 * changed, and left in place on delete.
 *
 * ## Secrets
 * - Reads: none (authenticated via DigitalOcean provider)
 * - Writes: none
 *
 * ## State Fields for Composition
 * - `state.name` - the model name to call the router by
 * - `state.id` - Router UUID
 */
export class ModelRouter extends MonkEntity<ModelRouterDefinition, ModelRouterState> {

    /**
     * A create whose answer was lost waits for an update to send it again;
     * the runtime must not skip that update because the definition is the same.
     */
    protected override isIdempotentUpdateEnabled(): boolean {
        return this.state.create_sent == null;
    }

    /**
     * How createOnce and findPending find the router a create made: by its
     * name, made since the create was sent. The list shows routers without
     * their creation time, so each one with the name is read for it.
     */
    private lookup(name = this.definition.name): FindCreated<any> {
        return {
            find: () => listAll(ROUTERS, "model_routers")
                .filter((r: any) => r && r.name === name)
                .map((r: any) => (r.created_at || !r.uuid ? r : (this.read(r.uuid) ?? r))),
            owned: (r, sentAt) => madeSince(r.created_at, sentAt),
        };
    }

    /** The router, or nothing if DigitalOcean has none with that UUID. */
    private read(uuid: string): any {
        const path = `${ROUTERS}/${uuid}`;
        try {
            return field(request("GET", path), "model_router", "GET", path);
        } catch (e) {
            if (httpFailure(e)?.status === 404) return undefined;
            throw e;
        }
    }

    /** What the definition asks DigitalOcean for: name, description, fallback models and policies. */
    private body(): any {
        const d = this.definition;
        if (!NAME.test(d.name || "")) {
            throw new Error(`router name ${JSON.stringify(d.name)} is invalid: use lowercase a-z, 0-9 and hyphens, at most 255 characters`);
        }
        let fallback = d.fallback_models;
        let policies: any[] | undefined = d.policies === undefined ? undefined : d.policies.map((p, i: number) => policy(p as RouterPolicy, i));
        if (d.preset && (fallback === undefined || policies === undefined)) {
            const preset = presetConfig(d.preset);
            if (fallback === undefined) fallback = preset.fallback_models;
            if (policies === undefined) policies = preset.policies;
        }
        if (!Array.isArray(fallback) || fallback.length === 0) {
            throw new Error("a model router needs at least one fallback model: set fallback_models, or a preset");
        }
        const body: any = { name: d.name, fallback_models: fallback, policies: policies || [] };
        if (d.router_description !== undefined) body.description = d.router_description;
        return body;
    }

    /** Records the router in state. */
    private record(r: any, adopted: boolean): void {
        this.state.id = r.uuid;
        this.state.name = r.name;
        this.state.existing = adopted ? true : undefined;
    }

    override create(): void {
        const d = this.definition;
        const body = this.body();
        const { resource, adopted, pending } = createOnce(this.state, {
            what: `model router ${d.name}`,
            ...this.lookup(),
            post: () => field(request("POST", ROUTERS, body), "model_router", "POST", ROUTERS),
        });
        // Unknown yet whether a create whose answer was lost made it: the
        // readiness check looks for it.
        if (pending) return;
        this.record(resource, adopted);
        cli.output(adopted
            ? `Model router ${d.name} existed already; it is used as it is, and left in place on delete`
            : `Created model router ${d.name} (${this.state.id})`);
    }

    override update(): void {
        if (!this.state.id) {
            this.create();
            return;
        }
        const d = this.definition;
        if (this.state.existing) {
            // It is its owner's (or DigitalOcean's): its configuration is theirs.
            if (!this.read(this.state.id)) throw this.adoptedGone();
            cli.output(`Model router ${this.state.name} existed before; it is not changed`);
            return;
        }
        const body = { uuid: this.state.id, ...this.body() };
        const path = `${ROUTERS}/${this.state.id}`;
        let r: any;
        try {
            r = field(request("PUT", path, body), "model_router", "PUT", path);
        } catch (e) {
            if (httpFailure(e)?.status !== 404) throw e;
            this.recreate();
            return;
        }
        this.state.name = r.name || d.name;
        cli.output(`Updated model router ${this.state.name}`);
    }

    /** The entity's router was deleted outside Monk: it is made again. */
    private recreate(): void {
        cli.output(`Model router ${this.state.name ?? this.state.id} is gone; creating it again`);
        this.state.id = undefined;
        this.state.name = undefined;
        this.state.existing = undefined;
        clearPending(this.state);
        this.create();
    }

    /** A router that existed before is gone: it was someone else's, so it isn't made again. */
    private adoptedGone(): Error {
        return new Error(`model router ${this.state.name ?? this.state.id} existed before Monk and is gone; ` +
            "it isn't made again, since it wasn't the entity's: delete the entity, or make the router again outside Monk");
    }

    override delete(): void {
        // A router a create whose answer was lost made, looked for a while:
        // what isn't found now is left behind.
        const lost = findPending(this.state, this.lookup(), { looks: 9, delayMs: 10000 });
        clearPending(this.state);
        if (!this.state.id && lost.length > 0) this.record(lost[0], false);
        for (const other of lost) {
            if (other.uuid === this.state.id) continue;
            deleteIfExists(() => request("DELETE", `${ROUTERS}/${other.uuid}`));
            cli.output(`Deleted model router ${other.uuid}, which a create whose answer was lost made too`);
        }
        if (!this.state.id) {
            cli.output("No model router to delete");
            this.state.existing = undefined;
            return;
        }
        if (this.state.existing) {
            cli.output(`Leaving model router ${this.state.name} in place: it existed before`);
        } else {
            const gone = !deleteIfExists(() => request("DELETE", `${ROUTERS}/${this.state.id}`));
            cli.output(gone
                ? `Model router ${this.state.name} not found (already deleted)`
                : `Deleted model router ${this.state.name}`);
        }
        this.state.id = undefined;
        this.state.existing = undefined;
    }

    override checkReadiness(): boolean {
        if (this.state.create_sent != null) {
            // Only looks: a create is sent again only by an update.
            let found: any[];
            try {
                found = findPending(this.state, this.lookup());
            } catch (_e) {
                return false;
            }
            if (found.length === 0) {
                cli.output(`Model router ${this.definition.name} isn't listed yet; an update creates it again if it never is`);
                return false;
            }
            this.record(found[0], false);
            clearPending(this.state);
        }
        if (!this.state.id) return false;
        const r = this.read(this.state.id);
        if (!r) throw this.state.existing ? this.adoptedGone() : new Error(`model router ${this.state.id} not found`);
        if (r.name) this.state.name = r.name;
        return true;
    }

    /** Shows the router: its name, description, fallback models and policies */
    @action()
    get(_args?: Args): void {
        if (!this.state.id) throw new Error("No model router yet");
        const r = this.read(this.state.id);
        if (!r) throw new Error(`model router ${this.state.id} not found`);
        cli.output(`${r.uuid}\t${r.name}${r.description ? `\t${r.description}` : ""}`);
        const c = r.config || {};
        cli.output(`fallback models: ${(c.fallback_models || []).join(", ") || "-"}`);
        for (const p of c.policies || []) cli.output(policyLine(p));
    }

    /** Lists the router presets and the task presets a router can use */
    @action()
    presets(_args?: Args): void {
        cli.output("Router presets (preset):");
        for (const p of listAll(`${ROUTERS}/presets`, "presets")) {
            cli.output(`  ${p.slug}\t${p.display_name || ""}\t${p.short_description || ""}`);
        }
        cli.output("Task presets (policies[].task_slug):");
        for (const t of listAll(`${ROUTERS}/tasks/presets`, "tasks")) {
            cli.output(`  ${t.task_slug}\t${t.name || ""}\t${(t.models || []).join(", ")}`);
        }
    }
}

/** A policy of the definition as DigitalOcean takes it. */
function policy(p: RouterPolicy, i: number): any {
    if (!p || !Array.isArray(p.models) || p.models.length === 0) {
        throw new Error(`policies[${i}] needs at least one model`);
    }
    if (!p.task_slug === !p.custom_task) {
        throw new Error(`policies[${i}] needs either task_slug or custom_task`);
    }
    const prefer = p.prefer || "none";
    if (!PREFER.includes(prefer)) throw new Error(`policies[${i}].prefer must be none, cheapest or fastest`);
    const out: any = { models: p.models, selection_policy: { prefer } };
    if (p.task_slug) out.task_slug = p.task_slug;
    if (p.custom_task) out.custom_task = { name: p.custom_task.name, description: p.custom_task.description };
    return out;
}

/** The configuration of the router preset slug; an unknown slug fails with the known ones. */
function presetConfig(slug: string): any {
    const all = listAll(`${ROUTERS}/presets`, "presets");
    const p = all.find((x: any) => x && x.slug === slug);
    if (!p) {
        throw new Error(`no model router preset ${slug}; there are: ${all.map((x: any) => x.slug).join(", ")}`);
    }
    return p.config || {};
}

/** One policy as a line of output. */
function policyLine(p: any): string {
    const task = p.task_slug || p.custom_task?.name || "?";
    return `task ${task} (prefer ${p.selection_policy?.prefer || "none"}): ${(p.models || []).join(", ")}`;
}
