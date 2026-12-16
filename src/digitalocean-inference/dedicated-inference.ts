import cli from "cli";
import secret from "secret";
import { action, Args, MonkEntity } from "monkec/base";
import { deleteIfExists, httpFailure, ensureOwned, leaveAdopted } from "monkec/resilience";
import {
    request, field, listAll, getOrNone, createOnce, findPending, clearPending, madeSince, secretValue, storedSecret, removeSecret,
    Created, FindCreated, PendingCreate,
} from "monkec/digitalocean";

// ownership: state-only, a Dedicated Inference has no tags, labels or
// free-text field to carry a marker (its spec is a name, a region, a VPC and
// the models); one found by name before the create is someone else's.

/** One GPU pool serving a model. */
export interface Accelerator {
    /** @description GPU size slug, e.g. gpu-mi300x1-192gb; `monk do <instance>/sizes` lists them */
    accelerator_slug: string;
    /** @description How many GPUs (default 1) */
    scale?: number;
    /** @description Accelerator type (default prefill_decode) */
    type?: string;
}

/** One model the Dedicated Inference serves. */
export interface ModelDeployment {
    /** @description Model slug, e.g. a Hugging Face slug like mistralai/Mistral-7B-Instruct-v0.3 */
    model_slug: string;
    /** @description Model provider (default hugging_face) */
    model_provider?: string;
    /** @description GPUs serving the model */
    accelerators: Accelerator[];
}

export interface DedicatedInferenceDefinition {
    /** @description Name, unique in the team: letters, digits, _ and - */
    name: string;
    /** @description Region: atl1, nyc2 or tor1 */
    region: string;
    /** @description VPC UUID (default: the region's default VPC) */
    vpc_uuid?: string;
    /** @description Whether to expose a public endpoint (default true) */
    enable_public_endpoint?: boolean;
    /** @description The models to serve, at least one */
    model_deployments?: ModelDeployment[];
    /** @description Secret holding a Hugging Face token, for gated models; list it in permitted-secrets */
    hugging_face_token_secret_ref?: string;
    /** @description Whether to keep an access token for the endpoint in a secret (default true) */
    create_token?: boolean;
    /** @description Secret the endpoint access token is written to (default <name>-dedicated-inference-token); list it in permitted-secrets */
    token_secret_ref?: string;
    /**
     * @description Use a Dedicated Inference of this name that someone else
     * made, as it is: Monk never redeploys, changes or deletes it, nor makes
     * a token on it. Without it, such a Dedicated Inference is refused
     */
    adopt?: boolean;
}

export interface DedicatedInferenceState extends PendingCreate {
    /** @description Dedicated Inference ID */
    id?: string;
    /** @description Name */
    name?: string;
    /** @description Status: new, provisioning, updating, active, deleting or error */
    status?: string;
    /** @description Region */
    region?: string;
    /** @description VPC UUID */
    vpc_uuid?: string;
    /** @description Public endpoint URL */
    public_endpoint?: string;
    /** @description Private (VPC) endpoint URL */
    private_endpoint?: string;
    /** @description ID of the access token the entity keeps */
    token_id?: string;
    /** @description Secret holding the access token */
    token_secret?: string;
    /** @description Whether keeping the access token is left for the readiness check */
    token_pending?: boolean;
    /** @description Whether it is adopted (someone else's, adopt: true); then it is not changed, and left in place on delete */
    existing?: boolean;
    /** @description Random part of the access token's name, so instances don't take each other's tokens */
    token_marker?: string;
    /** @description When a create whose answer was lost was sent (ms), until the Dedicated Inference is found */
    create_sent?: number;
    /** @description Unused here: the spec sent is compared on update (part of the shared lost-create state) */
    pending_digest?: string;
}

const BASE = "/v2/dedicated-inferences";

/**
 * What of a spec an update can change, in a form that compares. DigitalOcean
 * answers a spec without its name (the instance carries it: name) and with
 * the VPC as vpc_config.vpc_uuid, not vpc.uuid as it is sent (seen live).
 */
function specKey(s: any, name?: string): string {
    return JSON.stringify({
        name: s.name ?? name,
        vpc: s.vpc?.uuid ?? s.vpc_config?.vpc_uuid,
        // Unset is the API's default, true, as create sends it.
        public: s.enable_public_endpoint !== false,
        models: (s.model_deployments || []).map((m: any) => ({
            slug: m.model_slug,
            provider: m.model_provider || "hugging_face",
            accelerators: (m.accelerators || []).map((a: any) => ({
                slug: a.accelerator_slug,
                scale: a.scale ?? 1,
                type: a.type || "prefill_decode",
            })),
        })),
    });
}

/** Whether spec have (as answered for the instance named name) is spec want. */
function sameSpec(have: any, want: any, name?: string): boolean {
    return specKey(have, name) === specKey(want);
}

/** The name of a Dedicated Inference: the instance's (as DigitalOcean answers it), else from whichever spec carries it. */
function nameOf(d: any): string | undefined {
    return d?.name ?? d?.spec?.name ?? d?.pending_deployment_spec?.name;
}

/**
 * An endpoint as a URL. DigitalOcean documents the *_fqdn fields as URLs
 * (https://...); a bare host name is made one, so `<endpoint>/v1/...` works.
 */
function endpointUrl(v: unknown): string | undefined {
    if (typeof v !== "string" || v === "") return undefined;
    return /^[a-z][a-z0-9+.-]*:\/\//i.test(v) ? v : `https://${v}`;
}

/**
 * A DigitalOcean Dedicated Inference: models served on dedicated GPUs,
 * with an OpenAI-compatible endpoint and an access token for it.
 *
 * Creating one returns at once; the readiness check waits until it is
 * active, which takes a while for GPUs. A Dedicated Inference with the
 * same name that this entity didn't make is refused, unless `adopt: true`:
 * then it is used as it is (never redeployed, no token is made on it), and
 * left in place on delete.
 *
 * ## Secrets
 * - Reads: `hugging_face_token_secret_ref`, if set
 * - Writes: the endpoint access token, to `token_secret_ref` (default `<name>-dedicated-inference-token`)
 *
 * ## State Fields for Composition
 * - `state.public_endpoint` / `state.private_endpoint` - endpoint URLs (https://...)
 * - `state.token_secret` - Secret holding the access token
 *
 * ## Composing with Other Entities
 * - Runnables that call the models: pass an endpoint and the secret in `state.token_secret`
 */
export class DedicatedInference extends MonkEntity<DedicatedInferenceDefinition, DedicatedInferenceState> {

    /**
     * A create whose answer was lost waits for an update to send it again;
     * the runtime must not skip that update because the definition is the same.
     */
    protected override isIdempotentUpdateEnabled(): boolean {
        return this.state.create_sent == null;
    }
    // DigitalOcean keeps trying for 1-2 hours when GPUs are short, so the
    // readiness check waits up to 2.5 hours (300 checks, 30 seconds apart).
    static readonly readiness = { period: 30, initialDelay: 30, attempts: 300 };

    private secretName(): string {
        if (this.definition.token_secret_ref) return this.definition.token_secret_ref;
        const base = this.definition.name.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "");
        return `${base || "dedicated-inference"}-dedicated-inference-token`;
    }

    /** The name of the access token the entity makes itself. */
    private tokenName(): string {
        // Another instance may use the same Dedicated Inference (one adopts
        // it): the marker keeps each from revoking the other's token.
        if (!this.state.token_marker) this.state.token_marker = Math.random().toString(36).slice(2, 10);
        return `monk-${this.definition.name}-${this.state.token_marker}`.replace(/[^a-zA-Z0-9_-]/g, "-").slice(0, 255);
    }

    /** Makes an access token; its value is shown only in this answer. */
    private newToken(name: string): any {
        const path = `${BASE}/${this.state.id}/tokens`;
        const token = field(request("POST", path, { name }), "token", "POST", path);
        if (!token.value) throw new Error(`DigitalOcean POST ${path} answered without the token's value`);
        return token;
    }

    private wantsToken(): boolean {
        return this.definition.create_token !== false;
    }

    private accessTokens(): Record<string, string> | undefined {
        const ref = this.definition.hugging_face_token_secret_ref;
        if (!ref) return undefined;
        return { hugging_face_token: secretValue(ref, "hugging_face_token_secret_ref") };
    }

    /** The definition's model deployments, as the API takes them. */
    private deployments(current?: any[]): any[] {
        const list = this.definition.model_deployments || [];
        if (list.length === 0) throw new Error("model_deployments needs at least one model");
        return list.map((m) => {
            if (!m.model_slug) throw new Error("each model deployment needs model_slug");
            if (!m.accelerators || m.accelerators.length === 0) {
                throw new Error(`model ${m.model_slug} needs at least one accelerator`);
            }
            const out: any = {
                model_slug: m.model_slug,
                model_provider: m.model_provider || "hugging_face",
                accelerators: m.accelerators.map((a) => ({
                    accelerator_slug: a.accelerator_slug,
                    scale: a.scale ?? 1,
                    type: a.type || "prefill_decode",
                })),
            };
            // An update names the deployments it keeps; one without an ID is new.
            const same = (current || []).find((c: any) => c.model_slug === m.model_slug && c.model_id);
            if (same) out.model_id = same.model_id;
            return out;
        });
    }

    private vpcUuid(): string {
        if (this.definition.vpc_uuid) return this.definition.vpc_uuid;
        const vpcs = listAll("/v2/vpcs", "vpcs");
        const vpc = vpcs.find((v: any) => v.default && v.region === this.definition.region);
        if (!vpc) throw new Error(`no default VPC in ${this.definition.region}; set vpc_uuid`);
        return vpc.id;
    }

    private spec(vpc: string, version: number, current?: any[]): any {
        return {
            version,
            name: this.definition.name,
            region: this.definition.region,
            vpc: { uuid: vpc },
            enable_public_endpoint: this.definition.enable_public_endpoint !== false,
            model_deployments: this.deployments(current),
        };
    }

    /**
     * The Dedicated Inferences with the definition's name. List items may
     * come without a spec (and so without a name), so those are read one by
     * one.
     */
    private findByName(): any[] {
        const name = this.definition.name;
        const all = listAll(`${BASE}?region=${encodeURIComponent(this.definition.region)}`, "dedicated_inferences");
        const out = all.filter((d: any) => nameOf(d) === name);
        for (const d of all) {
            if (nameOf(d) !== undefined || !d.id) continue;
            const path = `${BASE}/${d.id}`;
            let full: any;
            try {
                full = field(request("GET", path), "dedicated_inference", "GET", path);
            } catch (e) {
                if (httpFailure(e)?.status === 404) continue;
                throw e;
            }
            if (nameOf(full) === name) out.push(full);
        }
        return out;
    }

    /**
     * How createOnce and findPending find the Dedicated Inference a create
     * made: by its name, made since the create was sent (it carries no
     * marker of the instance).
     */
    private lookup(): FindCreated<any> {
        return { find: () => this.findByName(), owned: (d, sentAt) => madeSince(d.created_at, sentAt) };
    }

    private fetch(): any {
        const path = `${BASE}/${this.state.id}`;
        return field(request("GET", path), "dedicated_inference", "GET", path);
    }

    private record(d: any): void {
        this.state.id = d.id;
        this.state.name = nameOf(d) ?? this.definition.name;
        this.state.status = d.status;
        this.state.region = d.region ?? this.definition.region;
        this.state.vpc_uuid = d.vpc_uuid ?? d.spec?.vpc?.uuid;
        this.state.public_endpoint = endpointUrl(d.endpoints?.public_endpoint_fqdn);
        this.state.private_endpoint = endpointUrl(d.endpoints?.private_endpoint_fqdn);
    }

    /** Says which models DigitalOcean serves on the GPUs asked for, after it refused one. */
    private unsupported(e: unknown): Error {
        const wanted = (this.definition.model_deployments || []).map((m) => `${m.model_slug} on ${m.accelerators.map((a) => a.accelerator_slug).join(", ")}`);
        let served = "";
        try {
            const configs: any[] = request("GET", `${BASE}/gpu-model-config`)?.gpu_model_configs ?? [];
            const gpus = new Set((this.definition.model_deployments || []).flatMap((m) => m.accelerators.map((a) => a.accelerator_slug)));
            const fit = configs.filter((c) => (c.gpu_slugs || []).some((g: string) => gpus.has(g))).map((c) => c.model_slug);
            if (fit.length > 0) served = `; models served on those GPUs: ${fit.join(", ")}`;
        } catch (_e) { /* the refusal says enough */ }
        return new Error(`DigitalOcean doesn't serve ${wanted.join("; ")} (${(e as Error).message})${served}`);
    }

    override create(): void {
        // self, not this, in arrow functions here: on the Goja in Monk 4.0.3 a
        // method like this one hands its catch this instead of the error.
        const self = this;
        const spec = this.spec(this.vpcUuid(), 1);
        const accessTokens = this.accessTokens();
        // The token's name is the instance's from the start.
        this.tokenName();
        let made: any;
        const what = `Dedicated Inference ${this.definition.name}`;
        // One by this name that isn't this entity's is refused, or used as it
        // is with adopt: true. A create whose answer is lost is looked for
        // (createOnce), and left pending for the readiness check while it
        // can't be told; it is never sent again while one with this name is
        // there (DigitalOcean refuses a second name), so no second fleet of
        // GPUs is made.
        const sent: { ensured?: Created<any> } = {};
        const send = (): any => {
            sent.ensured = createOnce(self.state, {
                what,
                ...self.lookup(),
                adopt: false,
                post: () => {
                    const body: any = { spec };
                    if (accessTokens) body.access_tokens = accessTokens;
                    let resp: any;
                    try {
                        resp = request("POST", BASE, body, { hide: accessTokens ? [accessTokens.hugging_face_token] : [] });
                    } catch (e) {
                        if (httpFailure(e)?.status === 422 && /model not supported/i.test(String((e as Error).message))) throw self.unsupported(e);
                        throw e;
                    }
                    const di = field(resp, "dedicated_inference", "POST", BASE);
                    made = resp.token;
                    return di;
                },
            });
            return sent.ensured.resource ?? {};
        };
        let found: any;
        let existing = false;
        if (this.state.create_sent != null) {
            send();
        } else {
            ({ resource: found, existing } = ensureOwned<any>({
                find: () => self.findByName()[0],
                create: send,
                owner: this.path,
                adopt: this.definition.adopt,
                ownedBefore: !!this.state.id && !this.state.existing,
                what,
            }));
        }
        if (sent.ensured?.pending) {
            // Unknown yet whether a create whose answer was lost made it (and
            // the token that create answers with is lost): the readiness
            // check looks for it, and keeps a token once it is active.
            this.state.token_pending = this.wantsToken() || undefined;
            return;
        }
        this.record(sent.ensured?.resource ?? found);
        this.state.existing = existing || undefined;
        if (existing) {
            // It is someone else's: making a token on it would change it.
            cli.output(`Dedicated Inference ${this.definition.name} is adopted: it is not changed (no access token is made for it), ` +
                "and it will be left in place on delete");
            return;
        }
        cli.output(`Creating Dedicated Inference ${this.definition.name} (${this.state.id})`);
        // It exists now, and bills by the hour. A failing create would lose
        // the state that deletes it, so a token that can't be kept yet is
        // left for the readiness check.
        this.finishToken(made);
    }

    private finishToken(fromCreate: any): void {
        this.state.token_pending = true;
        try {
            this.ensureToken(fromCreate);
            this.state.token_pending = undefined;
        } catch (e) {
            cli.output(`Keeping the access token failed for now (${(e as Error).message}); the readiness check tries again`);
        }
    }

    override update(): void {
        if (!this.state.id) {
            this.create();
            return;
        }
        // Someone else's: an update would redeploy their models, and a token
        // made on it would change it too.
        if (leaveAdopted(this.state.existing, `Dedicated Inference ${this.state.name ?? this.definition.name}`, "update")) return;
        const current = this.fetch();
        if (current.region && current.region !== this.definition.region) {
            throw new Error(`region can't change (it is ${current.region}); delete and create the Dedicated Inference again`);
        }
        const spec = this.spec(
            this.definition.vpc_uuid || current.spec?.vpc?.uuid || this.state.vpc_uuid || this.vpcUuid(),
            current.spec?.version ?? 1,
            current.spec?.model_deployments,
        );
        // An update that changes nothing would still redeploy; and a PATCH
        // whose response was lost has made the change already.
        const have = current.pending_deployment_spec ?? current.spec;
        if (have && sameSpec(have, spec, nameOf(current))) {
            this.record(current);
            cli.output(`Dedicated Inference ${this.definition.name} is up to date`);
        } else {
            const body: any = { spec };
            const accessTokens = this.accessTokens();
            if (accessTokens) body.access_tokens = accessTokens;
            const path = `${BASE}/${this.state.id}`;
            const hide = accessTokens ? [accessTokens.hugging_face_token] : [];
            this.record(field(request("PATCH", path, body, { hide }), "dedicated_inference", "PATCH", path));
            cli.output(`Updating Dedicated Inference ${this.definition.name}`);
        }
        this.ensureToken(undefined);
    }

    /**
     * Keeps one access token in the secret: the one create returned, or
     * one the entity makes. A token's value is shown only when it is made,
     * so a token whose value was lost is replaced.
     */
    private ensureToken(fromCreate: any): void {
        if (!this.wantsToken() || !this.state.id || this.state.existing) return;
        const name = this.secretName();
        if (fromCreate?.value && fromCreate?.id) {
            secret.set(name, fromCreate.value);
            this.state.token_id = fromCreate.id;
            this.state.token_secret = name;
            return;
        }
        if (this.state.token_id && this.state.token_secret === name && this.hasSecret(name)) {
            const tokens = this.tokens();
            if (tokens.some((t: any) => t.id === this.state.token_id)) return;
        }
        // Tokens left from an attempt whose value was lost can't be used.
        for (const t of this.tokens().filter((x: any) => x.name === this.tokenName() && x.id !== this.state.token_id)) {
            this.revoke(t.id);
        }
        const token = this.newToken(this.tokenName());
        if (this.state.token_id && this.state.token_id !== token.id) this.revoke(this.state.token_id);
        secret.set(name, token.value);
        this.state.token_id = token.id;
        this.state.token_secret = name;
    }

    /** Whether the secret holds a value; a store that can't tell throws. */
    private hasSecret(name: string): boolean {
        return storedSecret(name) !== undefined;
    }

    private tokens(): any[] {
        return listAll(`${BASE}/${this.state.id}/tokens`, "tokens");
    }

    private revoke(tokenId: string): void {
        deleteIfExists(() => request("DELETE", `${BASE}/${this.state.id}/tokens/${tokenId}`));
    }

    override delete(): void {
        // Adopted: no token was made on it (create, update and the token
        // actions make none), so nothing of the entity's is on it.
        if (leaveAdopted(this.state.existing, `Dedicated Inference ${this.state.name ?? this.definition.name}`, "delete")) {
            this.clear();
            return;
        }
        const name = this.state.token_secret;
        // Every Dedicated Inference a create whose answer was lost made,
        // looked for a while: what isn't found now is left behind (and bills).
        let lostDeleted = 0;
        for (const lost of findPending(this.state, this.lookup(), { looks: 9, delayMs: 10000 })) {
            if (lost.id === this.state.id) continue;
            // As the main delete: one a delete before already started is refused with 403.
            deleteIfExists(() => this.sendDelete(lost.id, nameOf(lost) ?? lost.id));
            lostDeleted++;
            cli.output(`Deleting Dedicated Inference ${nameOf(lost) ?? lost.id}, which a create whose answer was lost made`);
        }
        clearPending(this.state);
        if (!this.state.id) {
            if (lostDeleted === 0) cli.output("No Dedicated Inference to delete");
            removeSecret(name);
            this.clear();
            return;
        }
        const gone = !deleteIfExists(() => this.sendDelete(this.state.id!, this.state.name));
        cli.output(gone
            ? `Dedicated Inference ${this.state.name} not found (already deleted)`
            : `Deleting Dedicated Inference ${this.state.name}`);
        removeSecret(name);
        this.state.token_id = undefined;
        this.state.token_secret = undefined;
        this.state.token_pending = undefined;
        this.state.token_marker = undefined;
        this.state.existing = undefined;
    }

    /**
     * Asks DigitalOcean to delete the Dedicated Inference. A delete sent
     * again while it is being deleted is refused with 403 "existing operation
     * in progress" (seen live): that one is already going.
     */
    private sendDelete(id: string, name: string | undefined): void {
        const path = `${BASE}/${id}`;
        try {
            request("DELETE", path);
        } catch (e) {
            if (httpFailure(e)?.status !== 403 || !/operation in progress/i.test(String((e as Error).message))) throw e;
            const now = getOrNone(path, "dedicated_inference");
            if (!now || String(now.status).toLowerCase() === "deleting") return;
            throw new Error(`Dedicated Inference ${name ?? id} is busy (${now.status}); deleting it is tried again`);
        }
    }

    /** Resets what the entity keeps of the Dedicated Inference and its token. */
    private clear(): void {
        this.state.id = undefined;
        this.state.status = undefined;
        this.state.public_endpoint = undefined;
        this.state.private_endpoint = undefined;
        this.state.token_id = undefined;
        this.state.token_secret = undefined;
        this.state.token_pending = undefined;
        this.state.token_marker = undefined;
        this.state.existing = undefined;
        clearPending(this.state);
    }

    checkDeleted(): boolean {
        if (!this.state.id) return true;
        try {
            const d = this.fetch();
            cli.output(`Dedicated Inference ${this.state.name} is ${d.status}`);
            return false;
        } catch (e) {
            if (httpFailure(e)?.status === 404) {
                this.clear();
                return true;
            }
            throw e;
        }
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
                cli.output(`Dedicated Inference ${this.definition.name} isn't listed yet; an update creates it again if it never is`);
                return false;
            }
            this.record(found[0]);
            this.state.existing = undefined;
            this.state.token_pending = this.wantsToken() || undefined;
            clearPending(this.state);
        }
        if (!this.state.id) return false;
        const d = this.fetch();
        this.record(d);
        if (d.status === "error") {
            throw new Error(`Dedicated Inference ${this.state.name} failed: status error`);
        }
        if (d.status !== "active") {
            cli.output(`Dedicated Inference ${this.state.name} is ${d.status}`);
            return false;
        }
        // Only on the check that is ready: what a check that isn't ready
        // does isn't kept, so a token made there would be made again (and
        // the one before revoked) by every check.
        if (this.state.token_pending && !this.state.existing) {
            try {
                this.ensureToken(undefined);
                this.state.token_pending = undefined;
            } catch (e) {
                cli.output(`Keeping the access token failed for now: ${(e as Error).message}`);
                return false;
            }
        }
        return true;
    }

    /** Prints the Dedicated Inference as DigitalOcean shows it. */
    @action()
    get(_args?: Args): void {
        if (!this.state.id) throw new Error("No Dedicated Inference yet");
        cli.output(JSON.stringify(this.fetch(), null, 2));
    }

    /** Lists the GPU sizes, by region, with their hourly prices. */
    @action()
    sizes(_args?: Args): void {
        const resp = request("GET", `${BASE}/sizes`);
        for (const s of resp.sizes || []) {
            cli.output(`${s.region}\t${s.gpu_slug}\t${s.price_per_hour} ${s.currency || "USD"}/hour`);
        }
    }

    /** Lists the endpoint's access tokens (IDs and names, never values). */
    @action()
    listTokens(_args?: Args): void {
        if (!this.state.id) throw new Error("No Dedicated Inference yet");
        for (const t of this.tokens()) {
            const mine = t.id === this.state.token_id ? " (the entity's)" : "";
            cli.output(`${t.id}\t${t.name}${t.is_managed ? " (managed)" : ""}${mine}`);
        }
    }

    /** Makes another access token and writes it to the secret named by --secret. */
    @action()
    createToken(args?: Args): void {
        const name = args?.name as string;
        const target = args?.secret as string;
        if (!name || !target) {
            throw new Error("Usage: monk do <instance>/create-token --name=<token name> --secret=<secret to write the token to>");
        }
        if (!this.state.id) throw new Error("No Dedicated Inference yet");
        this.refuseIfAdopted("create-token");
        const token = this.newToken(name);
        secret.set(target, token.value);
        cli.output(`Created token ${token.id} (${name}) and wrote it to secret ${target}`);
    }

    /** Revokes an access token by ID; not the entity's own (use rotate-token). */
    @action()
    revokeToken(args?: Args): void {
        const id = args?.token_id as string;
        if (!id) throw new Error("Usage: monk do <instance>/revoke-token --token_id=<id>");
        if (!this.state.id) throw new Error("No Dedicated Inference yet");
        this.refuseIfAdopted("revoke-token");
        if (id === this.state.token_id) {
            throw new Error("That is the entity's own token; use rotate-token instead");
        }
        this.revoke(id);
        cli.output(`Revoked token ${id}`);
    }

    /** Refuses an action that changes the endpoint when it existed before the entity. */
    private refuseIfAdopted(what: string): void {
        if (this.state.existing) {
            throw new Error(`Dedicated Inference ${this.state.id} is adopted (someone else's); it is not changed, so ${what} is refused`);
        }
    }

    /** Replaces the entity's access token with a new one, in the same secret. */
    @action()
    rotateToken(_args?: Args): void {
        if (!this.state.id || !this.wantsToken() || this.state.existing) throw new Error("The entity keeps no token");
        const old = this.state.token_id;
        const token = this.newToken(this.tokenName());
        secret.set(this.secretName(), token.value);
        this.state.token_id = token.id;
        this.state.token_secret = this.secretName();
        if (old) this.revoke(old);
        cli.output(`Rotated the token in secret ${this.secretName()}`);
    }
}
