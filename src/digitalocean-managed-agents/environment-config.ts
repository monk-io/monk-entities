import cli from "cli";
import { action, Args, MonkEntity } from "monkec/base";
import { deleteIfExists, httpFailure, leaveAdopted } from "monkec/resilience";
import { request, field, getOrNone, listPages, createOnce, findPending, clearPending, FindCreated } from "monkec/digitalocean";
import { byName, compareOnEveryUpdate, digest, forgetDigestKey, ownedOnce, requireId, withSecrets } from "./common.ts";

export interface EnvironmentConfigDefinition {
    /** @description Config name, unique (ignoring case) among the team's active configs: letters, digits, ., _ and -, at most 64, not ending in --r<n> (revisions' names) */
    name: string;
    /** @description Environment spec (YAML). Put secret values as ${secret:<monk secret>}, each a whole value (key: ${secret:x}); list those secrets in permitted-secrets */
    manifest_yaml: string;
    /** @description Send the agent's logs to DigitalOcean Insights (default: the product default) */
    insights_logs?: boolean;
    /** @description Send the agent's traces to DigitalOcean Insights (default: the product default) */
    insights_traces?: boolean;
    /** @description Insights metrics opt-in (DigitalOcean always collects metrics) */
    insights_metrics?: boolean;
    /**
     * @description Secret holding the key secret digests are hashed with,
     * so state holds no key (list it in permitted-secrets); written if
     * missing, and removed on delete if the entity wrote it. Without it the
     * key is kept in state
     */
    digest_key_secret_ref?: string;
    /** @description Use an active config of this name that someone else made, as it is: Monk never revises or deletes it. Without it, such a config is refused */
    adopt?: boolean;
}

// ownership: state-only. A config carries no tags or free-text field (its
// manifest is the definition's, and content-hashed), so an active config
// with the definition's name found before the create is someone else's
// (refused unless adopt: true), and only the configs this entity's state
// records, or one a create whose answer was lost made since it was sent,
// are its own. A revision is made under a name checked free first.

export interface EnvironmentConfigState {
    /** @description ID of the current Environment Config; sessions are created from it */
    config_id?: string;
    /** @description Name of the current config (the defined name, or <name>--r<n> for a revision) */
    config_name?: string;
    /** @description SHA-256 of the sanitized manifest, as DigitalOcean computes it */
    content_hash?: string;
    /** @description Manifest contract DigitalOcean accepted */
    agentspec_schema_version?: string;
    /** @description Region the config lives in, when DigitalOcean says */
    region?: string;
    /** @description Digest of what the current config was created from (secret values keyed), to tell a change */
    manifest_digest?: string;
    /** @description Random key the digest hashes secret values with, unless digest_key_secret_ref names a secret for it */
    digest_key?: string;
    /** @description Secret holding that key, which the entity wrote and removes on delete */
    digest_key_secret?: string;
    /** @description Configs replaced by a revision that couldn't be deleted yet (comma-separated IDs) */
    retired_config_ids?: string;
    /** @description When a create whose answer was lost was sent (ms), until the config is found */
    create_sent?: number;
    /** @description Digest of what that create sent, recorded when it is found */
    pending_digest?: string;
    /** @description Name the config that create makes has */
    pending_name?: string;
    /** @description Whether it existed before the entity; then it is not changed, and left in place on delete */
    existing?: boolean;
}

const BASE = "/v2/harness-runtime/configs";
const NAME = /^[A-Za-z0-9]([A-Za-z0-9._-]{0,62}[A-Za-z0-9])?$/;

/** A revision's name ends in --r<n>; a defined name can't, so no other entity's config is named like one of ours. */
const REVISION = /--r\d+$/i;

/** The start of a revision's name: the defined name, short enough for --r<n> (names are at most 64). */
function baseName(name: string): string {
    return name.slice(0, 56).replace(/[._-]+$/, "");
}

/** The start of a revision's name before revisions were named <base>--r<n>: <base>-<n>. */
function legacyBase(name: string): string {
    return name.slice(0, 58).replace(/[._-]+$/, "");
}

function escapeRe(s: string): string {
    return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * A Harness Runtime Environment Config: a saved environment spec that
 * sessions are created from (`{name, config_id}`).
 *
 * Configs can't be changed. A changed definition (or secret value) makes a
 * new config (a revision) and then soft-deletes the old one;
 * `state.config_id` is the current one. Names are unique among active
 * configs, so a revision takes the defined name if no active config holds
 * it, else `<name>--r<n>` with the lowest n no active config holds (a
 * defined name can't end in `--r<n>`, so no other entity's config is named
 * like a revision). An active config with the defined name that someone
 * else made is refused unless the definition sets adopt: true; then it is
 * used, never revised, and left in place on delete. A config
 * that still has active sessions can't be deleted: it is kept, and deleted
 * later by the readiness check, an update or delete.
 *
 * ## Secrets
 * - Reads: every secret named as `${secret:<name>}` in `manifest_yaml`, `digest_key_secret_ref`
 * - Writes: the digest key, to `digest_key_secret_ref` if it is missing
 *
 * ## State Fields for Composition
 * - `state.config_id` - for creating sessions
 */
export class EnvironmentConfig extends MonkEntity<EnvironmentConfigDefinition, EnvironmentConfigState> {
    protected override isIdempotentUpdateEnabled(): boolean {
        return compareOnEveryUpdate();
    }

    /** The config to send under name, with its secret values, and its digest. */
    private body(name: string): { body: any; secrets: string[]; content: string } {
        const d = this.definition;
        if (!NAME.test(name)) throw new Error(`Name ${name} is invalid: letters, digits, ., _ and -, at most 64, starting and ending with a letter or digit`);
        if (REVISION.test(d.name)) throw new Error(`Name ${d.name} is invalid: a name ending in --r<n> is a revision's`);
        if (!d.manifest_yaml || !d.manifest_yaml.trim()) throw new Error("manifest_yaml is required");
        const manifest = withSecrets(d.manifest_yaml, "manifest_yaml");
        const body: any = { name, manifest_yaml: manifest.text };
        const insights: any = {};
        if (d.insights_logs != null) insights.logs = d.insights_logs;
        if (d.insights_traces != null) insights.traces = d.insights_traces;
        if (d.insights_metrics != null) insights.metrics = d.insights_metrics;
        if (Object.keys(insights).length > 0) body.insights = insights;
        // What makes a config differ: the manifest (secret values keyed) and
        // the Insights choice, not the name.
        const content = digest(this.state, [d.manifest_yaml, body.insights ?? null], manifest.values, d.digest_key_secret_ref);
        return { body, secrets: Object.values(manifest.values), content };
    }

    /** The active configs whose names contain text. */
    private search(text: string): any[] {
        return listPages(`${BASE}?search=${encodeURIComponent(text)}`, "configs");
    }

    /** The active config with this name (names are unique ignoring case). */
    private findByName(name: string): any {
        const want = name.toLowerCase();
        return this.search(name).find((c: any) => typeof c.name === "string" && c.name.toLowerCase() === want);
    }

    /** A name for a revision that no active config holds: the defined name, else <name>--r<n>. */
    private freeName(): string {
        const name = this.definition.name;
        const base = baseName(name);
        const held = new Set(this.search(base).map((c: any) => String(c.name).toLowerCase()));
        if (!held.has(name.toLowerCase())) return name;
        for (let n = 2; ; n++) {
            const candidate = `${base}--r${n}`;
            if (!held.has(candidate.toLowerCase())) return candidate;
        }
    }

    /**
     * Whether name (the current config's, which is the entity's) is the
     * defined name or a revision's name for it (as revisions are named, or
     * were before: <base>-<n>).
     */
    private ours(name: string): boolean {
        const d = this.definition.name;
        return name.toLowerCase() === d.toLowerCase() ||
            new RegExp(`^${escapeRe(baseName(d))}--r\\d+$`, "i").test(name) ||
            new RegExp(`^${escapeRe(legacyBase(d))}-\\d+$`, "i").test(name);
    }

    /** How a create of a config named name is found: by its name, made since the create was sent. */
    private lookup(name: string): FindCreated<any> {
        return byName(() => this.findByName(name), (c: any) => c.created_at);
    }

    private post(body: any, secrets: string[]): any {
        return field(request("POST", BASE, body, { hide: secrets }), "config", "POST", BASE);
    }

    private record(c: any): void {
        this.state.config_id = c.id;
        this.state.config_name = c.name;
        this.state.content_hash = c.content_hash;
        this.state.agentspec_schema_version = c.agentspec_schema_version;
        this.state.region = c.region;
    }

    override create(): void {
        if (this.state.config_id && this.state.create_sent != null) {
            this.revise();
            return;
        }
        // A pending create is looked for (and sent again) under its name.
        const name = this.state.create_sent != null && this.state.pending_name ? this.state.pending_name : this.definition.name;
        const { body, secrets, content } = this.body(name);
        const made = ownedOnce(this.state, {
            what: `Environment Config ${name}`,
            ...this.lookup(name),
            post: () => this.post(body, secrets),
            digest: content,
            owner: this.path,
            adopt: this.definition.adopt,
            ownedBefore: !!this.state.config_id && !this.state.existing,
        });
        if (made.pending) {
            this.state.pending_name = name;
            return;
        }
        this.state.pending_name = undefined;
        this.record(made.resource);
        this.state.existing = made.adopted ? true : undefined;
        if (made.adopted) {
            this.state.manifest_digest = undefined;
            cli.output(`Environment Config ${name} existed already; it is used as it is (adopt: true), and left in place on delete`);
        } else {
            // What was sent: a definition changed since a lost create was
            // sent is made by the next update.
            this.state.manifest_digest = made.digest;
            cli.output(`Created Environment Config ${name} (${this.state.config_id})`);
        }
    }

    override update(): void {
        if (leaveAdopted(this.state.existing, `Environment Config ${this.state.config_name}`, "update")) return;
        if (this.state.create_sent != null) {
            // Resolved first: found, it is the current config (whatever
            // happened to the one it replaces); absent, it is sent again.
            this.create();
            if (this.state.create_sent != null) return;
        }
        if (!this.state.config_id) {
            this.create();
            return;
        }
        const current = getOrNone(`${BASE}/${this.state.config_id}`, "config");
        if (!current) {
            cli.output(`Environment Config ${this.state.config_name} is gone (deleted outside Monk); creating it again`);
            const retired = this.retired();
            this.clear();
            this.setRetired(retired);
            this.create();
            return;
        }
        this.record(current);
        const { content } = this.body(this.definition.name);
        if (content === this.state.manifest_digest && this.ours(current.name || "")) {
            cli.output(`Environment Config ${this.state.config_name} is up to date`);
            this.retireOld();
            return;
        }
        this.revise();
    }

    /**
     * Makes a revision under a name no active config holds, or finds the
     * one a create whose answer was lost made (state.pending_name), and
     * retires the config it replaces.
     */
    private revise(): void {
        const name = this.state.create_sent != null && this.state.pending_name ? this.state.pending_name : this.freeName();
        const { body, secrets, content } = this.body(name);
        const made = createOnce(this.state, {
            what: `Environment Config ${name}`,
            ...this.lookup(name),
            post: () => this.post(body, secrets),
            digest: content,
            // The name was free: one holding it now is the lost create's, or
            // someone else's that made it since, and then the create fails.
            adopt: false,
        });
        const resource = made.resource;
        if (made.pending || !resource) {
            this.state.pending_name = name;
            return;
        }
        // The new config exists: from here nothing throws, or the state
        // that names it would be lost.
        this.state.pending_name = undefined;
        const old = this.state.config_id;
        const oldName = this.state.config_name;
        this.adoptRevision(resource, made.digest);
        cli.output(`Configs can't change: created Environment Config ${name} (${resource.id}) to replace ${oldName}`);
        if (old && old !== resource.id) this.retire(old);
        this.retireOld();
    }

    /** Makes c (the entity's own, made from what digest digests) the current config. */
    private adoptRevision(c: any, sent: string | undefined): void {
        this.record(c);
        this.state.manifest_digest = sent;
        this.state.existing = undefined;
    }

    private retired(): string[] {
        return (this.state.retired_config_ids || "").split(",").filter((x) => x);
    }

    private setRetired(ids: string[]): void {
        const keep = ids.filter((x) => x !== this.state.config_id);
        this.state.retired_config_ids = keep.length > 0 ? keep.join(",") : undefined;
    }

    private retire(id: string): void {
        const ids = this.retired();
        if (!ids.includes(id)) ids.push(id);
        this.setRetired(ids);
    }

    /**
     * Soft-deletes the configs revisions replaced, never the current one.
     * One that still has active sessions (409) is kept for a later try;
     * nothing here throws.
     */
    private retireOld(): void {
        const left: string[] = [];
        for (const id of this.retired()) {
            if (id === this.state.config_id) continue;
            try {
                deleteIfExists(() => request("DELETE", `${BASE}/${id}`));
                cli.output(`Deleted the replaced Environment Config ${id}`);
            } catch (e) {
                left.push(id);
                const why = httpFailure(e)?.status === 409 ? "it still has active sessions" : (e as Error).message.split("\n")[0];
                cli.output(`The replaced Environment Config ${id} is kept for now (${why}); it is deleted later`);
            }
        }
        this.setRetired(left);
    }

    /** Resets every state field, existing too: what the next create finds or makes decides it. */
    private clear(): void {
        this.state.config_id = undefined;
        this.state.config_name = undefined;
        this.state.content_hash = undefined;
        this.state.agentspec_schema_version = undefined;
        this.state.region = undefined;
        this.state.manifest_digest = undefined;
        this.state.digest_key = undefined;
        this.state.retired_config_ids = undefined;
        clearPending(this.state);
        this.state.existing = undefined;
        this.state.pending_name = undefined;
    }

    private deleteConfig(id: string): void {
        try {
            deleteIfExists(() => request("DELETE", `${BASE}/${id}`));
        } catch (e) {
            if (httpFailure(e)?.status === 409) {
                throw new Error(`Environment Config ${id} still has active sessions; end them (list-sessions shows them) and delete again`);
            }
            throw e;
        }
    }

    override delete(): void {
        if (leaveAdopted(this.state.existing, `Environment Config ${this.state.config_name}`, "delete")) {
            this.clear();
            forgetDigestKey(this.state);
            return;
        }
        const name = this.state.pending_name;
        // Every config a create whose answer was lost made, looked for a
        // while: what isn't found now is left behind.
        if (name) for (const lost of findPending(this.state, this.lookup(name), { looks: 9, delayMs: 10000 })) this.retire(lost.id);
        const ids = [...this.retired(), ...(this.state.config_id ? [this.state.config_id] : [])];
        if (ids.length === 0) cli.output("No Environment Config to delete");
        for (const id of ids) {
            this.deleteConfig(id);
            if (id === this.state.config_id) this.state.config_id = undefined;
            this.setRetired(this.retired().filter((x) => x !== id));
        }
        if (ids.length > 0) cli.output(`Deleted Environment Config ${this.state.config_name || name}`);
        this.clear();
        forgetDigestKey(this.state);
    }

    override checkReadiness(): boolean {
        if (this.state.create_sent != null) {
            // Only looks: a create is sent again only by an update.
            const name = this.state.pending_name || this.definition.name;
            let found: any[];
            try {
                found = findPending(this.state, this.lookup(name));
            } catch (_e) {
                return false;
            }
            if (found.length === 0) {
                cli.output(`Environment Config ${name} isn't listed yet; an update creates it again if it never is`);
                return false;
            }
            const old = this.state.config_id;
            this.adoptRevision(found[0], this.state.pending_digest);
            this.state.pending_name = undefined;
            clearPending(this.state);
            for (const extra of found.slice(1)) this.retire(extra.id);
            if (old && old !== found[0].id) this.retire(old);
            cli.output(`Found Environment Config ${name}, which a create whose answer was lost made`);
        }
        if (!this.state.config_id) return false;
        const c = getOrNone(`${BASE}/${this.state.config_id}`, "config");
        if (!c) {
            cli.output(`Environment Config ${this.state.config_name} is gone`);
            return false;
        }
        this.record(c);
        if (!this.state.existing) this.retireOld();
        return true;
    }

    private requireConfig(): string {
        return requireId(this.state.config_id, "Environment Config");
    }

    /** Prints the config with its sanitized manifest (DigitalOcean never returns secret values). */
    @action()
    get(_args?: Args): void {
        const id = this.requireConfig();
        cli.output(JSON.stringify(field(request("GET", `${BASE}/${id}`), "config", "GET", `${BASE}/${id}`), null, 2));
    }

    /** Lists the sessions created from the config (--status=SESSION_STATUS_ALL for ended ones too). */
    @action()
    listSessions(args?: Args): void {
        const id = this.requireConfig();
        const status = args?.status ? `?status=${encodeURIComponent(args.status)}` : "";
        const sessions = listPages(`${BASE}/${id}/sessions${status}`, "sessions");
        if (sessions.length === 0) cli.output("No sessions");
        for (const s of sessions) cli.output(`${s.session_id}\t${s.name ?? ""}\t${s.status ?? ""}\t${s.created_at ?? ""}`);
    }

    /** Starts a session from the config: --name=<session name> [--workspace_id=<id>] [--resume_on_topoff=true]. */
    @action()
    startSession(args?: Args): void {
        const name = args?.name;
        if (!name) throw new Error("Usage: monk do <instance>/start-session --name=<session name> [--workspace_id=<id>] [--resume_on_topoff=true]");
        const body: any = { name, config_id: this.requireConfig() };
        if (args?.workspace_id) body.workspace_id = args.workspace_id;
        if (args?.resume_on_topoff != null) body.resume_on_topoff = args.resume_on_topoff === "true";
        const path = "/v2/harness-runtime/sessions";
        const s = field(request("POST", path, body), "session", "POST", path);
        cli.output(`Started session ${s.session_id} (${s.name ?? name}), status ${s.status ?? "unknown"}`);
    }

    /** Lists the regions the team may create sessions and configs in. */
    @action()
    regions(_args?: Args): void {
        const resp = request("GET", "/v2/harness-runtime/regions");
        for (const r of resp?.regions || []) cli.output(`${r.slug}${r.is_default ? "\t(default)" : ""}`);
    }

    /** Lists the sandbox sizes a session can use, with prices. */
    @action()
    sandboxSizes(_args?: Args): void {
        const resp = request("GET", "/v2/harness-runtime/sessions/sandbox/sizes");
        for (const s of resp?.sizes || []) {
            cli.output(`${s.slug}\t${s.vcpus} vCPU\t${s.memory_mb} MB\t$${s.price_per_hour_usd}/hour\t$${s.price_per_month_usd}/month`);
        }
    }
}
