import cli from "cli";
import secret from "secret";
import { action, Args, MonkEntity } from "monkec/base";
import { ensureCreated, ensureOwned, leaveAdopted, deleteIfExists, httpFailure } from "monkec/resilience";
import { request, field, listAll, createOnce, findPending, clearPending, removeSecret, FindCreated, PendingCreate } from "monkec/digitalocean";
import { byMarker, defaultProject, markerTag, resolveModel, short } from "./gen-ai.ts";

export interface DOAgentDefinition {
    /** @description Agent display name */
    name: string;
    /** @description System instruction for the agent */
    instruction: string;
    /** @description Text description of the agent, not used in inference */
    agent_description?: string;
    /** @description Model UUID (or give model_id instead) */
    model_uuid?: string;
    /**
     * @description Model name, inference name or UUID, e.g. "OpenAI GPT-oss-120b"
     * or "openai-gpt-oss-120b"; `monk do <agent>/models` lists them
     */
    model_id?: string;
    /** @description Alias of model_id */
    inference_name?: string;
    /** @description DigitalOcean project ID (default: the account's default project) */
    project_id?: string;
    /** @description Workspace UUID */
    workspace_uuid?: string;
    /** @description Region slug where the agent lives (e.g. tor1) */
    region?: string;
    /** @description Tags */
    tags?: string[];
    /** @description Knowledge base UUIDs; the agent's knowledge bases are kept to exactly these */
    knowledge_base_uuids?: string[];
    /** @description Guardrail UUIDs; the agent's guardrails are kept to exactly these */
    guardrail_uuids?: string[];
    /** @description Whether to include citations in responses */
    provide_citations?: boolean;
    /** @description Retrieval method: rewrite, step_back, sub_queries or none */
    retrieval_method?: string;
    /** @description How many results to take from the knowledge bases */
    k?: number;
    /** @description Sampling temperature, 0 to 1 */
    temperature?: number;
    /** @description Nucleus sampling top_p, 0 to 1 */
    top_p?: number;
    /** @description Max tokens to generate */
    max_tokens?: number;
    /** @description Endpoint visibility: public or private (default: as DigitalOcean deploys it) */
    visibility?: "public" | "private";
    /** @description Ignored, kept so older definitions load; set visibility: public to make the endpoint public */
    public_endpoint?: boolean;
    /** @description Ignored, kept so older definitions load; set visibility: public to make the endpoint public */
    publish?: boolean;
    /** @description Whether to make an API key for the endpoint (default: true) */
    create_api_key?: boolean;
    /**
     * @description Secret the endpoint API key is written to (default: <name>-agent-api-key).
     * Without it the key is also kept in state as endpoint_api_key, as older versions did.
     */
    api_key_secret_ref?: string;
    /** @description Deprecated and ignored: readiness checks wait for the deployment */
    wait_ready?: boolean;
    /** @description Deprecated and ignored */
    wait_timeout_sec?: number;
    /** @description Deprecated and ignored */
    wait_interval_sec?: number;
    /**
     * @description Use an agent someone else made, as it is: the one agent
     * with this name, never changed or deleted, and no API key made for it
     */
    adopt?: boolean;
}

export interface DOAgentState extends PendingCreate {
    /** @description Agent UUID */
    id?: string;
    /** @description Agent name */
    name?: string;
    /** @description Deployment status, e.g. running, deploying */
    status?: string;
    /** @description Agent endpoint URL */
    endpoint?: string;
    /** @description Endpoint visibility: public or private */
    visibility?: string;
    /** @description UUID of the model the agent uses */
    model_uuid?: string;
    /** @description UUID of the endpoint API key the entity made */
    api_key_uuid?: string;
    /** @description Secret holding the endpoint API key */
    api_key_secret?: string;
    /** @description Random part of the tag that marks the agent as this instance's */
    marker?: string;
    /** @description When a create whose answer was lost was sent (ms); the readiness check looks for the agent by its tag */
    create_sent?: number;
    /** @description Unused here: the agent's settings are sent again by every update (part of the shared lost-create state) */
    pending_digest?: string;
    /** @description Whether the agent was adopted (adopt: true): someone else's, never changed or deleted */
    existing?: boolean;
    /** @description Whether create left settings, guardrails or the API key for the readiness check to finish */
    setup_pending?: boolean;
    /**
     * @description The endpoint API key, kept as older versions did only while
     * api_key_secret_ref isn't set; it is always in the api_key_secret secret too
     */
    endpoint_api_key?: string;
}

const AGENTS = "/v2/gen-ai/agents";

// Ownership: the agent's tags carry the marker tag monk:<path>:<random>
// (markerTag in gen-ai.ts), not OWNER_TAG: DigitalOcean's tags are plain
// strings of letters, numbers, colons, dashes and underscores. Agent names
// aren't unique on DigitalOcean, so another agent with the same name is no
// conflict: without adopt the entity makes its own, and finds only agents
// with its marker; with adopt: true it uses the one agent with the name.

function retrievalMethod(m: string): string {
    const v = m.trim().toUpperCase().replace(/-/g, "_");
    return v.startsWith("RETRIEVAL_METHOD_") ? v : `RETRIEVAL_METHOD_${v}`;
}

function sameSet(a: readonly string[], b: readonly string[]): boolean {
    return a.length === b.length && a.every((x) => b.includes(x));
}

/**
 * The value of secret name as the entity reads it, or nothing when it
 * can't: missing, or not readable (not in permitted-secrets), and then
 * secret.set writes the instance's own secret, not that one.
 */
function secretThere(name: string): string | undefined {
    try {
        return secret.get(name) || undefined;
    } catch (_e) {
        return undefined;
    }
}

/**
 * The UUID of the API key an older version of the entity made (and kept in
 * state as endpoint_api_key): the only one named default-key, its create's
 * name. Nothing when there is none, or more than one to tell apart.
 */
export function olderVersionKey(keys: readonly any[]): string | undefined {
    const named = keys.filter((k) => k && k.name === "default-key" && !k.deleted_at);
    return named.length === 1 ? named[0].uuid : undefined;
}

/**
 * The API keys listed at path, none when the agent is not found. Out of the
 * methods: goja reads a catch parameter wrong in a function where any arrow
 * function uses `this`.
 */
function keysAt(path: string): any[] {
    try {
        return listAll(path, "api_key_infos");
    } catch (e) {
        if (httpFailure(e)?.status === 404) return [];
        throw e;
    }
}

/** Keys whose string values are secrets, wherever they are in a response. */
const SECRET_KEYS = /(^|_)(secret|secret_key|api_key|key|token|password)$/i;

/**
 * The agent object without secrets: API keys of the agent, of its
 * functions and of its child and parent agents, at any depth.
 */
function redacted(v: any): any {
    if (Array.isArray(v)) return v.map(redacted);
    if (!v || typeof v !== "object") return v;
    const out: any = {};
    for (const [k, x] of Object.entries(v)) {
        out[k] = typeof x === "string" && x !== "" && SECRET_KEYS.test(k) ? "(hidden)" : redacted(x);
    }
    return out;
}

/** Whether model (as an agent carries it) is the one want names: its UUID, inference name, name or id. */
function isModel(model: any, want: string): boolean {
    if (!model || typeof model.uuid !== "string") return false;
    const w = want.trim().toLowerCase();
    return [model.uuid, model.inference_name, model.name, model.id].some((v) => typeof v === "string" && v.toLowerCase() === w);
}

/**
 * @description DigitalOcean Agent entity.
 * Creates and manages an agent on DigitalOcean's Agent Platform (GenAI):
 * its model, instruction and settings, knowledge bases, guardrails,
 * endpoint visibility, and an API key for its endpoint.
 *
 * The agent is tagged with a tag naming the Monk instance, so a create
 * whose response is lost is found again instead of made twice.
 *
 * ## Secrets
 * - Reads: none (authenticated via DigitalOcean provider)
 * - Writes: the endpoint API key, to `api_key_secret_ref` (default `<name>-agent-api-key`)
 *
 * ## State Fields for Composition
 * - `state.id` - Agent UUID
 * - `state.endpoint` - Agent endpoint URL
 * - `state.api_key_secret` - Secret holding the endpoint API key
 * - `state.endpoint_api_key` - The endpoint API key itself, only while `api_key_secret_ref`
 *   isn't set (as older versions kept it); set `api_key_secret_ref` to keep it out of state
 *
 * ## Composing with Other Entities
 * Works with:
 * - Runnables that call the agent: pass `state.endpoint` and the secret in `state.api_key_secret`
 */
export class Agent extends MonkEntity<DOAgentDefinition, DOAgentState> {

    /**
     * A create whose answer was lost waits for an update to send it again;
     * the runtime must not skip that update because the definition is the same.
     */
    protected override isIdempotentUpdateEnabled(): boolean {
        return this.state.create_sent == null;
    }
    static readonly readiness = { period: 10, initialDelay: 5, attempts: 60 };

    /** The tag that marks the agent as this instance's. */
    private marker(): string {
        return markerTag(this.state, this.path, "agent");
    }

    private secretName(): string {
        if (this.definition.api_key_secret_ref) return this.definition.api_key_secret_ref;
        const base = this.definition.name.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "");
        return `${base || "agent"}-agent-api-key`;
    }

    /**
     * Whether the key is also kept in state as endpoint_api_key: templates
     * written for older versions read it from there. A definition that names
     * its secret gets it only in the secret.
     */
    private keyInState(): boolean {
        return !this.definition.api_key_secret_ref;
    }

    /** Writes the endpoint API key to its secret, and to state when keyInState. */
    private writeKey(name: string, value: string): void {
        secret.set(name, value);
        this.state.endpoint_api_key = this.keyInState() ? value : undefined;
    }

    private wantsApiKey(): boolean {
        return this.definition.create_api_key !== false;
    }

    private desiredVisibility(): string | undefined {
        // publish and public_endpoint don't make an agent public: in older
        // versions they called an endpoint DigitalOcean doesn't have, so the
        // agents made with them are private, and an upgrade mustn't open them.
        const v = this.definition.visibility;
        if (!v) return undefined;
        const s = String(v).toLowerCase();
        if (s !== "public" && s !== "private") {
            throw new Error(`visibility must be public or private, not ${v}`);
        }
        return `VISIBILITY_${s.toUpperCase()}`;
    }

    private tags(): string[] {
        const tags = [...(this.definition.tags ?? [])];
        if (!tags.includes(this.marker())) tags.push(this.marker());
        return tags;
    }

    /** The agent, or nothing if DigitalOcean has no agent with this UUID. */
    private getAgent(id: string): any {
        const path = `${AGENTS}/${id}`;
        try {
            return field(request("GET", path), "agent", "GET", path);
        } catch (e) {
            if (httpFailure(e)?.status === 404) return undefined;
            throw e;
        }
    }

    /** How createOnce and findPending find this instance's agents: by its marker tag. */
    private lookup(): FindCreated<any> {
        return byMarker(AGENTS, "agents", this.marker());
    }

    /** The defined model: a UUID, or a name to look up. */
    private wantedModel(): string {
        const d = this.definition;
        const uuid = d.model_uuid?.trim();
        const want = uuid && /^[0-9a-fA-F-]{36}$/.test(uuid) ? uuid : (d.model_id || d.inference_name || uuid || "").trim();
        if (!want) throw new Error("model_id or model_uuid must be given");
        return want;
    }

    /** The UUID of the defined model. */
    private model(): string {
        return resolveModel(this.wantedModel(), "agent", "agent model");
    }

    /**
     * The UUID of the defined model for an update, or undefined to leave the
     * agent's model as it is. DigitalOcean stops offering models to new
     * agents while agents on them keep running, and refuses them in an
     * update: a model no longer listed that is the one the agent runs is
     * left out of the update (which changes only what it sends), so an update
     * doesn't fail on a model that didn't change. (No arrow function here
     * uses this: goja misreads the catch parameter then.)
     */
    private updateModel(): string | undefined {
        const want = this.wantedModel();
        try {
            return resolveModel(want, "agent", "agent model");
        } catch (e) {
            const agent = this.getAgent(this.state.id!);
            if (agent && isModel(agent.model, want)) {
                cli.output(`Model ${want} is no longer offered for agents; the agent keeps running on it`);
                return undefined;
            }
            throw e;
        }
    }

    /** The settings only an update takes, as the definition gives them. */
    private settings(): any {
        const d = this.definition;
        const body: any = {};
        if (d.provide_citations !== undefined) body.provide_citations = d.provide_citations;
        if (d.retrieval_method) body.retrieval_method = retrievalMethod(d.retrieval_method);
        if (d.k !== undefined) body.k = d.k;
        if (d.temperature !== undefined) body.temperature = d.temperature;
        if (d.top_p !== undefined) body.top_p = d.top_p;
        if (d.max_tokens !== undefined) body.max_tokens = d.max_tokens;
        return body;
    }

    private remember(agent: any): void {
        this.state.id = agent.uuid;
        this.state.name = agent.name;
        if (agent.model?.uuid) this.state.model_uuid = agent.model.uuid;
        if (agent.deployment) {
            this.state.status = short(agent.deployment.status, "STATUS_") ?? this.state.status;
            this.state.endpoint = agent.deployment.url || this.state.endpoint;
            this.state.visibility = short(agent.deployment.visibility, "VISIBILITY_") ?? this.state.visibility;
        }
    }

    /** What a create sends. */
    private createBody(): any {
        const d = this.definition;
        const body: any = {
            name: d.name,
            instruction: d.instruction,
            model_uuid: this.model(),
            tags: this.tags(),
        };
        if (d.agent_description) body.description = d.agent_description;
        const project = d.project_id && String(d.project_id).trim() ? d.project_id : defaultProject();
        if (project) body.project_id = project;
        if (d.workspace_uuid) body.workspace_uuid = d.workspace_uuid;
        if (d.region) body.region = d.region;
        if (d.knowledge_base_uuids?.length) body.knowledge_base_uuid = d.knowledge_base_uuids;
        return body;
    }

    /**
     * The agent adopt: true names: the one agent with the definition's name.
     * Nothing without adopt (another agent with the same name is no
     * conflict), or while a create whose answer was lost is unresolved
     * (createOnce looks for that one by its marker).
     */
    private adoptable(): any {
        if (!this.definition.adopt || this.state.create_sent != null) return undefined;
        const name = this.definition.name;
        const named = listAll(AGENTS, "agents").filter((a: any) => a.name === name);
        if (named.length > 1) {
            throw new Error(`${named.length} agents are named ${name}; adopt: true can't tell which one to use`);
        }
        return named[0];
    }

    override create(): void {
        const what = `agent ${this.definition.name}`;
        let pending = false;
        const { resource, existing } = ensureOwned<any>({
            what,
            find: () => this.adoptable(),
            create: () => {
                const body = this.createBody();
                // Found by the marker tag, an agent is this instance's own.
                const made = createOnce(this.state, {
                    what,
                    ...this.lookup(),
                    adopt: false,
                    post: () => field(request("POST", AGENTS, body), "agent", "POST", AGENTS),
                });
                pending = made.pending;
                return made.resource ?? {};
            },
            owner: this.marker(),
            ownerOf: (a) => (Array.isArray(a.tags) ? a.tags : []).find((g: string) => g === this.marker()),
            adopt: this.definition.adopt,
            ownedBefore: !!this.state.id && !this.state.existing,
        });
        // Unknown yet whether a create whose answer was lost made the
        // agent: the readiness check looks for it.
        if (pending) return;
        if (existing) {
            this.state.existing = existing;
            this.state.marker = undefined; // its tags are its owner's
            this.remember(resource);
            cli.output(`Adopted agent ${this.definition.name} (${this.state.id}); Monk won't change or delete it`);
            return;
        }
        this.state.existing = undefined;
        this.created(resource);
    }

    /** What follows once the agent exists. It doesn't throw: the state must be kept. */
    private created(resource: any): void {
        const d = this.definition;
        // An agent found by the marker is this instance's own; it is never
        // someone else's.
        this.remember(resource);
        cli.output(`Created agent ${d.name} (${this.state.id})`);
        // The agent exists now. A failing create would lose the state that
        // finds it again, so what is left is finished by the readiness check.
        this.state.setup_pending = true;
        try {
            this.finishSetup(resource);
        } catch (e) {
            cli.output(`Setting up agent ${d.name} failed for now (${(e as Error).message}); the readiness check finishes it`);
        }
    }

    /** What create does after the agent exists: settings, guardrails, API key. */
    private finishSetup(agent: any): void {
        const settings = this.settings();
        if (Object.keys(settings).length > 0) {
            const path = `${AGENTS}/${this.state.id}`;
            this.remember(field(request("PUT", path, { uuid: this.state.id, ...settings }), "agent", "PUT", path));
        }
        this.syncGuardrails(agent);
        this.ensureApiKey();
        this.state.setup_pending = undefined;
    }

    override update(): void {
        if (leaveAdopted(this.state.existing, `agent ${this.definition.name}`, "update")) return;
        if (!this.state.id) {
            this.create();
            return;
        }
        this.migrate();
        const d = this.definition;
        const path = `${AGENTS}/${this.state.id}`;
        const body: any = {
            uuid: this.state.id,
            name: d.name,
            instruction: d.instruction,
            tags: this.tags(),
            ...this.settings(),
        };
        const modelUuid = this.updateModel();
        if (modelUuid) body.model_uuid = modelUuid;
        if (d.agent_description !== undefined) body.description = d.agent_description;
        if (d.project_id && String(d.project_id).trim()) body.project_id = d.project_id;
        let agent: any;
        try {
            agent = field(request("PUT", path, body), "agent", "PUT", path);
        } catch (e) {
            if (httpFailure(e)?.status !== 404) throw e;
            this.recreate();
            return;
        }
        this.remember(agent);
        if (this.definition.knowledge_base_uuids || this.definition.guardrail_uuids) {
            // An update's answer has no knowledge bases or guardrails (seen
            // live): what is attached is read from the agent.
            agent = this.getAgent(this.state.id!);
            if (!agent) throw new Error(`agent ${this.state.id} not found`);
        }
        this.syncKnowledgeBases(agent);
        this.syncGuardrails(agent);
        this.ensureApiKey();
        this.state.setup_pending = undefined;
        cli.output(`Updated agent ${d.name} (${this.state.id})`);
    }

    /** Creates the agent again after it was deleted outside Monk. */
    private recreate(): void {
        cli.output(`Agent ${this.state.id} is gone; creating it again`);
        this.state.id = undefined;
        this.state.status = undefined;
        this.state.endpoint = undefined;
        this.state.api_key_uuid = undefined; // the key went with the agent
        this.state.setup_pending = undefined;
        this.state.marker = undefined; // the new agent gets its own tag
        clearPending(this.state);
        this.create();
    }

    /** Attaches and detaches knowledge bases so the agent has exactly the defined ones. */
    private syncKnowledgeBases(agent: any): void {
        const want = this.definition.knowledge_base_uuids;
        if (!want) return;
        const have = (agent.knowledge_bases ?? []).map((kb: any) => kb.uuid);
        if (sameSet(want, have)) return;
        for (const kb of want.filter((x) => !have.includes(x))) {
            request("POST", `${AGENTS}/${this.state.id}/knowledge_bases/${kb}`, {});
            cli.output(`Attached knowledge base ${kb}`);
        }
        for (const kb of have.filter((x: string) => !want.includes(x))) {
            deleteIfExists(() => request("DELETE", `${AGENTS}/${this.state.id}/knowledge_bases/${kb}`));
            cli.output(`Detached knowledge base ${kb}`);
        }
    }

    /** Attaches and detaches guardrails so the agent has exactly the defined ones. */
    private syncGuardrails(agent: any): void {
        const want = this.definition.guardrail_uuids;
        if (!want) return;
        const have = (agent.guardrails ?? [])
            .filter((g: any) => g.is_attached !== false)
            .map((g: any) => g.guardrail_uuid || g.uuid);
        const add = want.filter((x) => !have.includes(x));
        if (add.length > 0) {
            request("POST", `${AGENTS}/${this.state.id}/guardrails`, {
                agent_uuid: this.state.id,
                guardrails: add.map((g, i) => ({ guardrail_uuid: g, priority: i + 1 })),
            });
            cli.output(`Attached guardrails ${add.join(", ")}`);
        }
        for (const g of have.filter((x: string) => !want.includes(x))) {
            deleteIfExists(() => request("DELETE", `${AGENTS}/${this.state.id}/guardrails/${g}`));
            cli.output(`Detached guardrail ${g}`);
        }
    }

    /** Makes the endpoint API key and writes it to its secret, unless there is one. */
    private ensureApiKey(): void {
        if (!this.wantsApiKey()) return;
        if (this.state.api_key_uuid && this.state.api_key_secret === this.secretName()) {
            this.keyStateFollowsDefinition();
            return;
        }
        if (this.state.api_key_uuid) {
            this.moveApiKey();
            return;
        }
        const name = this.secretName();
        const keys = `${AGENTS}/${this.state.id}/api_keys`;
        const { resource, adopted } = ensureCreated({ // adoption: ok, a key on the entity's own agent, named for its secret
            find: () => listAll(keys, "api_key_infos").find((k: any) => k.name === name && !k.deleted_at),
            create: () => {
                // Checked only when no key has the secret's name: one on this
                // instance's own agent was made by an earlier try of this
                // step, which wrote the secret too.
                if (this.state.api_key_secret !== name) this.refuseForeignSecret(name);
                return field(request("POST", keys, { agent_uuid: this.state.id, name }), "api_key_info", "POST", keys);
            },
            what: `API key ${name}`,
        });
        // A key found by name has no secret in it; a new secret is the only way to have one.
        const key = adopted || !resource.secret_key ? this.regenerate(resource.uuid) : resource;
        const old = this.state.api_key_secret;
        this.writeKey(name, key.secret_key);
        this.state.api_key_uuid = key.uuid;
        this.state.api_key_secret = name;
        if (old && old !== name) removeSecret(old);
        cli.output(`API key ${name} written to secret ${name}`);
    }

    /**
     * Refuses to write the API key to a secret that is there already and
     * that the entity didn't write: it would overwrite it, and delete would
     * remove it.
     */
    private refuseForeignSecret(name: string): void {
        if (secretThere(name) === undefined) return;
        throw new Error(`Secret ${name} exists already, and the entity didn't write it; it is not overwritten. ` +
            "Set api_key_secret_ref to a secret that doesn't exist yet (or remove this one)");
    }

    /** Gives the agent's API key keyUuid a new secret; the key, with it. */
    private regenerate(keyUuid: string): any {
        const path = `${AGENTS}/${this.state.id}/api_keys/${keyUuid}/regenerate`;
        const key = field(request("PUT", path, {}), "api_key_info", "PUT", path);
        if (!key.secret_key) throw new Error(`DigitalOcean regenerated API key ${keyUuid} but sent no secret for it`);
        return key;
    }

    /**
     * Writes the entity's key to a renamed secret. Its secret can't be read
     * back from DigitalOcean, so the key gets a new one.
     */
    private moveApiKey(): void {
        const old = this.state.api_key_secret;
        const name = this.secretName();
        this.refuseForeignSecret(name);
        let key: any;
        try {
            key = this.regenerate(this.state.api_key_uuid!);
        } catch (e) {
            if (httpFailure(e)?.status !== 404) throw e;
            // The key is gone; make a new one (which removes the old secret).
            this.state.api_key_uuid = undefined;
            this.ensureApiKey();
            return;
        }
        this.writeKey(name, key.secret_key);
        this.state.api_key_secret = name;
        cli.output(`API key moved to secret ${name}`);
        // Not thrown: a failing step would lose the state that says the
        // entity wrote the new secret, and the next try would refuse it.
        try {
            if (old && old !== name) removeSecret(old);
        } catch (e) {
            cli.output(`${(e as Error).message}; remove secret ${old} by hand (its key is no longer valid)`);
        }
    }

    /**
     * Keeps endpoint_api_key as the definition says: set, from the secret,
     * while api_key_secret_ref isn't set; cleared once it is.
     */
    private keyStateFollowsDefinition(): void {
        if (!this.keyInState()) {
            this.state.endpoint_api_key = undefined;
            return;
        }
        if (this.state.endpoint_api_key || !this.state.api_key_secret) return;
        const value = secretThere(this.state.api_key_secret);
        if (value !== undefined) this.state.endpoint_api_key = value;
    }

    /**
     * Writes an API key that an older version kept only in state to its
     * secret. Without api_key_secret_ref it stays in state too.
     */
    private migrate(): void {
        if (this.state.endpoint_api_key && !this.state.api_key_secret) {
            // One holding this key was written by an earlier try of this step.
            const there = secretThere(this.secretName());
            if (there !== undefined && there !== this.state.endpoint_api_key) this.refuseForeignSecret(this.secretName());
            this.writeKey(this.secretName(), this.state.endpoint_api_key);
            this.state.api_key_secret = this.secretName();
            // The key is the entity's: without its UUID, ensureApiKey would
            // make another and write it over the secret, leaving this one behind.
            // An agent deleted outside Monk has no keys: the update makes it
            // again, with a new key written to the same secret.
            this.state.api_key_uuid = olderVersionKey(keysAt(`${AGENTS}/${this.state.id}/api_keys`));
            cli.output(this.keyInState()
                ? `Wrote the endpoint API key to secret ${this.secretName()}; it stays in state as endpoint_api_key until api_key_secret_ref is set`
                : `Moved the endpoint API key from state to secret ${this.secretName()}`);
        }
    }

    /**
     * Every agent with this instance's marker tag: a create whose answer was
     * lost, sent again, may have made more than one. While such a create is
     * pending they are looked for a while (what isn't found now is left
     * behind).
     */
    private ownAgents(): any[] {
        if (this.state.create_sent != null) return findPending(this.state, this.lookup(), { looks: 9, delayMs: 10000 });
        if (!this.state.marker) return [];
        return this.lookup().find() as any[];
    }

    override delete(): void {
        if (leaveAdopted(this.state.existing, `agent ${this.state.name ?? this.definition.name}`, "delete")) {
            // Forgotten, not deleted, so checkDeleted is done.
            this.state.id = undefined;
            this.state.status = undefined;
            this.state.endpoint = undefined;
            this.state.existing = undefined;
            return;
        }
        const all = this.ownAgents();
        clearPending(this.state);
        if (!this.state.id && all.length > 0) {
            this.state.id = all[0].uuid;
            this.state.name = all[0].name;
        }
        if (!this.state.id) {
            cli.output("No agent in state; nothing to delete");
            return;
        }
        if (deleteIfExists(() => request("DELETE", `${AGENTS}/${this.state.id}`))) {
            cli.output(`Deleting agent ${this.state.name ?? this.state.id}`);
        } else {
            cli.output(`Agent ${this.state.id} not found (already deleted)`);
        }
        for (const other of all) {
            if (other.uuid === this.state.id) continue;
            deleteIfExists(() => request("DELETE", `${AGENTS}/${other.uuid}`));
            cli.output(`Deleting agent ${other.uuid}, which a create whose answer was lost made too`);
        }
        if (this.state.api_key_secret) {
            removeSecret(this.state.api_key_secret);
            this.state.api_key_secret = undefined;
        }
        this.state.api_key_uuid = undefined;
        this.state.endpoint_api_key = undefined;
    }

    checkDeleted(): boolean {
        if (!this.state.id) return true;
        const agent = this.getAgent(this.state.id);
        if (!agent) {
            this.state.id = undefined;
            this.state.status = undefined;
            this.state.endpoint = undefined;
            return true;
        }
        cli.output(`Agent ${this.state.id} is ${short(agent.deployment?.status, "STATUS_") ?? "still there"}`);
        return false;
    }

    override checkReadiness(): boolean {
        if (this.state.create_sent != null) {
            // A create whose answer was lost: only looks for the agent by its
            // tag; a create is sent again only by an update. What a check
            // that isn't ready changes isn't kept, so until one is, each
            // check finds it again.
            let found: any[];
            try {
                found = findPending(this.state, this.lookup());
            } catch (_e) {
                return false;
            }
            if (found.length === 0) {
                cli.output(`Agent ${this.definition.name} isn't listed yet; an update creates it again if it never is`);
                return false;
            }
            this.remember(found[0]);
            this.state.setup_pending = true;
            clearPending(this.state);
        }
        if (!this.state.id) return false;
        if (!this.state.existing) this.migrate();
        let agent = this.getAgent(this.state.id);
        if (!agent) throw new Error(`agent ${this.state.id} not found`);
        this.remember(agent);
        const status = agent.deployment?.status;
        if (status === "STATUS_FAILED" || status === "STATUS_UNDEPLOYMENT_FAILED") {
            throw new Error(`agent ${this.state.id}: deployment ${short(status, "STATUS_")}`);
        }
        if (status !== "STATUS_RUNNING") {
            cli.output(`Agent ${this.state.id} is ${short(status, "STATUS_") ?? "not deployed yet"}`);
            return false;
        }
        // An adopted agent is only read: its visibility, settings and keys are its owner's.
        if (this.state.existing) return !!this.state.endpoint;
        const want = this.desiredVisibility();
        if (want && agent.deployment.visibility !== want) {
            const path = `${AGENTS}/${this.state.id}/deployment_visibility`;
            agent = field(request("PUT", path, { uuid: this.state.id, visibility: want }), "agent", "PUT", path);
            this.remember(agent);
            cli.output(`Agent ${this.state.id} is now ${short(want, "VISIBILITY_")}`);
        }
        // Only on a check that is otherwise ready: what a check that isn't
        // ready does isn't kept, so the API key made (or given a new
        // secret) there would be made again by every check.
        if (this.state.setup_pending) {
            try {
                this.finishSetup(agent);
            } catch (e) {
                cli.output(`Setting up agent ${this.state.id} failed for now: ${(e as Error).message}`);
                return false;
            }
        }
        return !!this.state.endpoint;
    }

    private requireId(): string {
        if (!this.state.id) throw new Error("No agent in state");
        return this.state.id;
    }

    /** The agent's UUID, for an action that changes it: never an adopted one. */
    private requireOwn(verb: string): string {
        const id = this.requireId();
        if (this.state.existing) throw new Error(`Agent ${this.state.name ?? id} was adopted (adopt: true); Monk doesn't ${verb}`);
        return id;
    }

    /** Shows the agent, without its API keys */
    @action()
    get(_args?: Args): void {
        const id = this.requireId();
        const agent = this.getAgent(id);
        if (!agent) throw new Error(`agent ${id} not found`);
        cli.output(JSON.stringify(redacted(agent), null, 2));
    }

    /** Lists the models an agent can use */
    @action()
    models(_args?: Args): void {
        const models = listAll("/v2/gen-ai/models?usecases=MODEL_USECASE_AGENT", "models");
        cli.output("Agent models (name, inference name, uuid):");
        for (const m of models) {
            cli.output(`  ${m.name} | ${m.inference_name ?? ""} | ${m.uuid}`);
        }
    }

    /** Lists the agent's API keys, without their secrets */
    @action()
    listApiKeys(_args?: Args): void {
        const id = this.requireId();
        const keys = listAll(`${AGENTS}/${id}/api_keys`, "api_key_infos");
        if (keys.length === 0) cli.output("No API keys");
        for (const k of keys) {
            cli.output(`  ${k.uuid} ${k.name ?? ""} (created ${k.created_at ?? "?"})`);
        }
    }

    /** Makes an API key and writes it to a secret: --name=<key name> --secret=<secret name> */
    @action()
    createApiKey(args?: Args): void {
        const id = this.requireOwn("make API keys for it");
        const name = (args?.name as string) || (args?._?.[0] as string);
        const target = args?.secret as string;
        if (!name || !target) {
            throw new Error("Usage: monk do <agent>/create-api-key --name=<key name> --secret=<secret to write the key to>");
        }
        const keys = `${AGENTS}/${id}/api_keys`;
        const key = field(request("POST", keys, { agent_uuid: id, name }), "api_key_info", "POST", keys);
        if (!key.secret_key) throw new Error(`DigitalOcean made API key ${name} but sent no secret for it`);
        secret.set(target, key.secret_key);
        cli.output(`Created API key ${name} (${key.uuid}), written to secret ${target}`);
    }

    /** Makes a new secret for the entity's API key and writes it to its secret */
    @action()
    regenerateApiKey(_args?: Args): void {
        this.requireId();
        if (!this.state.api_key_uuid || !this.state.api_key_secret) {
            throw new Error("The entity made no API key; set create_api_key and update, or use create-api-key");
        }
        const key = this.regenerate(this.state.api_key_uuid);
        this.writeKey(this.state.api_key_secret, key.secret_key);
        cli.output(`Regenerated API key ${key.uuid}, written to secret ${this.state.api_key_secret}`);
    }

    /** Deletes an API key: --api_key_uuid=<uuid> */
    @action()
    deleteApiKey(args?: Args): void {
        const id = this.requireOwn("delete its API keys");
        const keyUuid = (args?.api_key_uuid as string) || (args?._?.[0] as string);
        if (!keyUuid) throw new Error("Usage: monk do <agent>/delete-api-key --api_key_uuid=<uuid>");
        if (deleteIfExists(() => request("DELETE", `${AGENTS}/${id}/api_keys/${keyUuid}`))) {
            cli.output(`Deleted API key ${keyUuid}`);
        } else {
            cli.output(`API key ${keyUuid} not found (already deleted)`);
        }
        if (keyUuid === this.state.api_key_uuid) {
            this.state.api_key_uuid = undefined;
        }
    }

    /** Deprecated alias of delete-api-key */
    @action()
    revokeApiKey(args?: Args): void {
        this.deleteApiKey(args);
    }
}
