import cli from "cli";
import secret from "secret";
import { action, Args, MonkEntity } from "monkec/base";
import { deleteIfExists, httpFailure, ensureOwned, leaveAdopted, ownerLabel, OWNER_LABEL } from "monkec/resilience";
import {
    request, field, malformed, createOnce, findPending, clearPending, storedSecret, removeSecret,
    Created, FindCreated, PendingCreate,
} from "monkec/digitalocean";

// ownership: the database carries the tag monk-owner:<ownerLabel(path)>, as
// DigitalOcean tags take only letters, digits, ":", "-" and "_" (not
// OWNER_TAG=path); an update that sets the tags keeps it.

/** The prefix of the owner tag: OWNER_LABEL and a colon. */
const OWNER_TAG_PREFIX = `${OWNER_LABEL}:`;

/** The owner a database's tags name, if one does. */
function ownerOf(tags: unknown): string | undefined {
    if (!Array.isArray(tags)) return undefined;
    const t = tags.find((x) => typeof x === "string" && x.startsWith(OWNER_TAG_PREFIX));
    return t ? t.slice(OWNER_TAG_PREFIX.length) : undefined;
}

/** Tags without the owner tag, as a definition names them. */
function userTags(tags: unknown): string[] {
    return Array.isArray(tags) ? tags.filter((x) => !(typeof x === "string" && x.startsWith(OWNER_TAG_PREFIX))) : [];
}

export interface VectorDatabaseDefinition {
    /** @description Name of the database, unique in the team */
    name: string;
    /** @description Region slug, e.g. tor1, ams3, atl1 or ric1; `monk do <instance>/plans` lists them; can't change */
    region: string;
    /** @description Resource tier: small (default), medium or large; a change resizes the database */
    size?: string;
    /** @description Project UUID (default: the team's default project); a change moves the database */
    project_id?: string;
    /** @description Tags; a change replaces the database's tags (the entity's owner tag stays) */
    tags?: string[];
    /** @description Default vector compression for new collections: rq, pq, bq or sq (default: DigitalOcean's, rq) */
    default_quantization?: string;
    /** @description Whether Weaviate makes a collection's schema on the first import (auto-schema) */
    enable_auto_schema?: boolean;
    /** @description Weaviate version to run (default: DigitalOcean's) */
    weaviate_version?: string;
    /** @description Secret the admin API token is written to (default <name>-vector-db-api-token); list it in permitted-secrets */
    api_token_secret_ref?: string;
    /**
     * @description Use a vector database of this name that someone else made,
     * as it is: Monk never changes or deletes it. Without it, such a database
     * is refused
     */
    adopt?: boolean;
}

export interface VectorDatabaseState extends PendingCreate {
    /** @description Vector database ID */
    id?: string;
    /** @description Name */
    name?: string;
    /** @description Status: pending, creating, active, errored or deleting */
    status?: string;
    /** @description Region */
    region?: string;
    /** @description Resource tier: small, medium or large */
    size?: string;
    /** @description Project UUID */
    project_id?: string;
    /** @description HTTPS endpoint (https://...) */
    http_endpoint?: string;
    /** @description gRPC endpoint (host:443) */
    grpc_endpoint?: string;
    /** @description Weaviate version running */
    weaviate_version?: string;
    /** @description Admin user ID (not a secret; the API token is in the secret) */
    admin_user?: string;
    /** @description Secret holding the admin API token */
    api_token_secret?: string;
    /** @description Backup ID of the last restore started on the database */
    last_restore_id?: string;
    /** @description Whether it is adopted (someone else's, adopt: true); then it is not changed, and left in place on delete */
    existing?: boolean;
    /** @description The size a resize the entity sent goes to; the readiness check waits for it */
    resizing_to?: string;
    /** @description When a create whose answer was lost was sent (ms), until the database is found */
    create_sent?: number;
    /** @description Unused here: the definition is compared on update (part of the shared lost-create state) */
    pending_digest?: string;
}

const BASE = "/v2/vector-databases";

/** The statuses of a restore that is still running, as the spec lists them. */
const RUNNING = ["STARTED", "TRANSFERRING", "TRANSFERRED", "FINALIZING", "CANCELLING"];

/**
 * A status as one word in lower case: the spec documents pending, creating,
 * active, errored and deleting; a form like STATUS_ACTIVE is read the same.
 */
function statusOf(v: any): string {
    return String(v?.status ?? "").toLowerCase().replace(/^status_/, "");
}

/**
 * Whether the version running matches the definition's: the same, or the
 * definition's is a prefix of it by dotted parts (1.39 matches 1.39.2, not
 * 1.3). DigitalOcean reports the full version, e.g. 1.39.2.
 */
function versionMatches(have: string, want: string): boolean {
    return have === want || have.startsWith(`${want}.`);
}

/** Tags as a sorted list, for comparing. */
function tagKey(tags: readonly string[] | undefined): string {
    return JSON.stringify([...(tags || [])].sort());
}

/**
 * Every vector database. Seen live (2026-12-03): with none, the list
 * answers `{}`, with neither `vector_dbs` nor paging links; a page has
 * `vector_dbs` and `total`.
 */
function listDatabases(): any[] {
    const out: any[] = [];
    for (let page = 1; page <= 50; page++) {
        const p = `${BASE}?page=${page}&per_page=100`;
        const resp = request("GET", p);
        if (!resp || typeof resp !== "object" || Array.isArray(resp)) throw malformed("GET", p, resp, "with something that is not an object");
        const items = resp.vector_dbs ?? [];
        if (!Array.isArray(items)) throw malformed("GET", p, resp, `without a "vector_dbs" list`);
        out.push(...items);
        const total = Number(resp.total);
        if (items.length < 100 || (total > 0 && out.length >= total)) break;
    }
    return out;
}

/**
 * A DigitalOcean Vector Database: a managed Weaviate cluster (public
 * preview since 2026-07-01), with its admin API token in a secret.
 *
 * Creating one returns at once; the readiness check waits until it is
 * active, then applies the Weaviate settings (which a create can't carry)
 * and writes the admin API token to the secret. A database with the same
 * name that this entity didn't make is refused, unless `adopt: true`: then
 * it is used as it is, never changed, and left in place on delete. The
 * databases it makes carry the tag `monk-owner:<hash of the instance path>`.
 *
 * ## Secrets
 * - Reads: none (authenticated via DigitalOcean provider)
 * - Writes: the admin API token, to `api_token_secret_ref` (default `<name>-vector-db-api-token`)
 *
 * ## State Fields for Composition
 * - `state.http_endpoint` - Weaviate HTTPS endpoint (https://...)
 * - `state.grpc_endpoint` - Weaviate gRPC endpoint (host:443)
 * - `state.api_token_secret` - Secret holding the admin API token
 *
 * ## Composing with Other Entities
 * - Runnables that use Weaviate: pass `http_endpoint` and the secret in `api_token_secret` (as a Bearer token)
 */
export class VectorDatabase extends MonkEntity<VectorDatabaseDefinition, VectorDatabaseState> {

    /**
     * A create whose answer was lost waits for an update to send it again;
     * the runtime must not skip that update because the definition is the same.
     */
    protected override isIdempotentUpdateEnabled(): boolean {
        return this.state.create_sent == null;
    }

    // Seen live: a small cluster was active 35 seconds after the create
    // (pending, creating, active); wait up to 30 minutes.
    static readonly readiness = { period: 20, initialDelay: 20, attempts: 90 };
    static readonly deletion = { period: 15, attempts: 80 };

    private secretName(): string {
        if (this.definition.api_token_secret_ref) return this.definition.api_token_secret_ref;
        const base = this.definition.name.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "");
        return `${base || "vector-db"}-vector-db-api-token`;
    }

    private size(): string {
        return this.definition.size || "small";
    }

    /** This entity's owner marker, the value of its owner tag. */
    private owner(): string {
        return ownerLabel(this.path);
    }

    /** The owner tag the entity's databases carry. */
    private ownerTag(): string {
        return `${OWNER_TAG_PREFIX}${this.owner()}`;
    }

    /** The databases with the definition's name (not being deleted). */
    private findByName(): any[] {
        const name = this.definition.name;
        return listDatabases().filter((v: any) => v.name === name && statusOf(v) !== "deleting");
    }

    /**
     * How createOnce and findPending find the database a create made: by
     * its name, carrying this entity's owner tag (the create sends it).
     */
    private lookup(): FindCreated<any> {
        return {
            find: () => this.findByName(),
            owned: (v) => ownerOf(v.tags) === this.owner(),
        };
    }

    private fetch(): any {
        const path = `${BASE}/${this.state.id}`;
        return field(request("GET", path), "vector_db", "GET", path);
    }

    private record(v: any): void {
        this.state.id = v.id;
        this.state.name = v.name ?? this.definition.name;
        this.state.status = statusOf(v) || undefined;
        this.state.region = v.region ?? this.definition.region;
        this.state.size = v.size;
        this.state.project_id = v.project_id;
        this.state.http_endpoint = v.endpoints?.http || undefined;
        this.state.grpc_endpoint = v.endpoints?.grpc || undefined;
        this.state.weaviate_version = v.config?.weaviate_version || undefined;
        if (v.last_restore_id) this.state.last_restore_id = v.last_restore_id;
    }

    /** The team's default project, for a create without project_id. */
    private defaultProject(): string {
        const p = field(request("GET", "/v2/projects/default"), "project", "GET", "/v2/projects/default");
        if (!p.id) throw malformed("GET", "/v2/projects/default", p, `without "id"`);
        return p.id;
    }

    override create(): void {
        const d = this.definition;
        const body: any = {
            name: d.name,
            region: d.region,
            size: this.size(),
        };
        body.tags = [...userTags(d.tags), this.ownerTag()];
        const what = `vector database ${d.name}`;
        // A database by this name that isn't this entity's is refused, or
        // used as it is with adopt: true. A create whose answer is lost is
        // looked for by its owner tag, and left pending for the readiness
        // check while it can't be told.
        const sent: { made?: Created<any> } = {};
        const send = (): any => {
            sent.made = createOnce(this.state, {
                what,
                ...this.lookup(),
                post: () => {
                    // Asked only when it is made, not for one that existed before.
                    if (!body.project_id) body.project_id = d.project_id || this.defaultProject();
                    return field(request("POST", BASE, body), "vector_db", "POST", BASE);
                },
                adopt: false,
            });
            return sent.made.resource ?? {};
        };
        let found: any;
        let existing = false;
        if (this.state.create_sent != null) {
            send();
        } else {
            ({ resource: found, existing } = ensureOwned<any>({
                find: () => this.findByName()[0],
                create: send,
                ownerOf: (v) => ownerOf(v.tags),
                owner: this.owner(),
                adopt: d.adopt,
                ownedBefore: !!this.state.id && !this.state.existing,
                what,
            }));
        }
        // Unknown yet whether a create whose answer was lost made it: the
        // readiness check looks for it.
        if (sent.made?.pending) return;
        this.record(sent.made?.resource ?? found);
        this.state.existing = existing || undefined;
        cli.output(existing
            ? `Vector database ${d.name} is adopted: used as it is, never changed, and left in place on delete`
            : `Creating vector database ${d.name} (${this.state.id}, ${body.size} in ${d.region})`);
    }

    override update(): void {
        if (!this.state.id) {
            this.create();
            return;
        }
        const d = this.definition;
        if (leaveAdopted(this.state.existing, `vector database ${this.state.name ?? d.name}`, "update")) return;
        const current = this.fetch();
        this.record(current);
        if (current.name && current.name !== d.name) {
            throw new Error(`name can't change (it is ${current.name}); delete and create the vector database again`);
        }
        if (current.region && current.region !== d.region) {
            throw new Error(`region can't change (it is ${current.region}); delete and create the vector database again`);
        }
        let changed = false;
        // The owner tag is kept with the definition's tags.
        const tags = d.tags === undefined ? undefined : [...userTags(d.tags), this.ownerTag()];
        if (tags !== undefined && tagKey(current.tags) !== tagKey(tags)) {
            const path = `${BASE}/${this.state.id}/tags`;
            this.record(field(request("PUT", path, { id: this.state.id, tags }), "vector_db", "PUT", path));
            cli.output(`Set the tags of vector database ${d.name} to ${userTags(tags).join(", ") || "(none)"}`);
            changed = true;
        }
        const project = d.project_id && current.project_id !== d.project_id ? d.project_id : undefined;
        const config = this.configChange(current);
        if (project || config) {
            const path = `${BASE}/${this.state.id}`;
            const body: any = { id: this.state.id };
            if (project) body.project_id = project;
            if (config) body.config = config;
            this.record(field(request("PUT", path, body), "vector_db", "PUT", path));
            cli.output(`Updated vector database ${d.name}${project ? ` (project ${project})` : ""}${config ? " (settings)" : ""}`);
            changed = true;
        }
        if (current.size && current.size !== this.size()) {
            const path = `${BASE}/${this.state.id}/resize`;
            this.record(field(request("POST", path, { id: this.state.id, size: this.size() }), "vector_db", "POST", path));
            this.state.resizing_to = this.size();
            cli.output(`Resizing vector database ${d.name} from ${current.size} to ${this.size()}`);
            changed = true;
        }
        if (!changed) cli.output(`Vector database ${d.name} is up to date`);
    }

    /**
     * The settings to send when the definition's differ from the database's,
     * else nothing. Only defined settings are compared and sent.
     */
    private configChange(current: any): any {
        const d = this.definition;
        const have = current.config || {};
        const out: any = {};
        if (d.default_quantization !== undefined && (have.default_quantization || "") !== d.default_quantization) {
            out.default_quantization = d.default_quantization;
        }
        if (d.enable_auto_schema !== undefined && !!have.enable_auto_schema !== d.enable_auto_schema) {
            out.enable_auto_schema = d.enable_auto_schema;
        }
        if (d.weaviate_version !== undefined && !versionMatches(have.weaviate_version || "", d.weaviate_version)) {
            out.weaviate_version = d.weaviate_version;
        }
        return Object.keys(out).length > 0 ? out : undefined;
    }

    /** Writes the admin API token to the secret; the token never goes to state or output. */
    private writeCredentials(): void {
        const path = `${BASE}/${this.state.id}/credentials`;
        const resp = request("GET", path);
        const token = resp?.api_token;
        if (typeof token !== "string" || token === "") throw malformed("GET", path, { user_id: resp?.user_id }, `without "api_token"`);
        const name = this.secretName();
        const old = this.state.api_token_secret;
        secret.set(name, token);
        this.state.api_token_secret = name;
        this.state.admin_user = typeof resp.user_id === "string" ? resp.user_id : undefined;
        // api_token_secret_ref changed: the token moved, and isn't left in
        // the secret it was in (which delete no longer knows of).
        if (old && old !== name) {
            try {
                removeSecret(old);
            } catch (e) {
                cli.output(`${(e as Error).message.split("\n")[0]}; remove secret ${old} by hand`);
            }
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
                cli.output(`Vector database ${this.definition.name} isn't listed yet; an update creates it again if it never is`);
                return false;
            }
            this.record(found[0]);
            this.state.existing = undefined;
            clearPending(this.state);
        }
        if (!this.state.id) return false;
        const v = this.fetch();
        this.record(v);
        const status = statusOf(v);
        if (status === "errored" || status === "error" || status === "failed") {
            throw new Error(`Vector database ${this.state.name} failed: status ${status}`);
        }
        if (status !== "active") {
            cli.output(`Vector database ${this.state.name} is ${status || "not reported yet"}`);
            return false;
        }
        // A resize may still be running while the database reads active:
        // ready only once DigitalOcean reports the size it was sent.
        // Only a resize the entity sent is waited for: one DigitalOcean
        // refused leaves the database ready at its size, as before.
        if (this.state.resizing_to) {
            if (v.size && v.size !== this.state.resizing_to) {
                cli.output(`Vector database ${this.state.name} is ${v.size}, resizing to ${this.state.resizing_to}`);
                return false;
            }
            this.state.resizing_to = undefined;
        }
        // Settings a create can't carry are sent once it is active (PUT:
        // sending them again changes nothing).
        const config = this.state.existing ? undefined : this.configChange(v);
        if (config) {
            const path = `${BASE}/${this.state.id}`;
            request("PUT", path, { id: this.state.id, config });
            cli.output(`Applying the settings of vector database ${this.state.name}`);
            return false;
        }
        const name = this.secretName();
        if (this.state.api_token_secret !== name || storedSecret(name) === undefined) {
            this.writeCredentials();
            cli.output(`Wrote the admin API token of vector database ${this.state.name} to secret ${name}`);
        }
        return true;
    }

    override delete(): void {
        const name = this.state.api_token_secret;
        // Every database a create whose answer was lost made, looked for a
        // while: what isn't found now is left behind (and bills).
        let lostDeleted = 0;
        for (const lost of findPending(this.state, this.lookup(), { looks: 9, delayMs: 10000 })) {
            if (lost.id === this.state.id) continue;
            if (!this.state.id) {
                this.state.id = lost.id;
                this.state.name = lost.name;
                this.state.existing = undefined;
                continue;
            }
            deleteIfExists(() => request("DELETE", `${BASE}/${lost.id}`));
            lostDeleted++;
            cli.output(`Deleting vector database ${lost.id}, which a create whose answer was lost made too`);
        }
        clearPending(this.state);
        removeSecret(name);
        this.state.api_token_secret = undefined;
        this.state.admin_user = undefined;
        if (!this.state.id) {
            if (lostDeleted === 0) cli.output("No vector database to delete");
            this.clear();
            return;
        }
        if (leaveAdopted(this.state.existing, `vector database ${this.state.name}`, "delete")) {
            this.clear();
            return;
        }
        // Seen live: DELETE answers 200 {} (the spec says 204); the database
        // is deleting for a few seconds, then 404.
        const gone = !deleteIfExists(() => request("DELETE", `${BASE}/${this.state.id}`));
        // Not cleared here even when the DELETE found nothing: one sent again
        // after a lost answer finds the database already being deleted, and
        // checkDeleted waits until a read says it is gone.
        cli.output(gone
            ? `Vector database ${this.state.name} not found (already deleted)`
            : `Deleting vector database ${this.state.name}`);
    }

    /** Resets what the entity keeps of the database. */
    private clear(): void {
        this.state.id = undefined;
        this.state.status = undefined;
        this.state.http_endpoint = undefined;
        this.state.grpc_endpoint = undefined;
        this.state.api_token_secret = undefined;
        this.state.admin_user = undefined;
        this.state.existing = undefined;
        clearPending(this.state);
    }

    checkDeleted(): boolean {
        if (!this.state.id) return true;
        try {
            const v = this.fetch();
            cli.output(`Vector database ${this.state.name} is ${statusOf(v) || "still there"}`);
            return false;
        } catch (e) {
            if (httpFailure(e)?.status === 404) {
                this.clear();
                return true;
            }
            throw e;
        }
    }

    private need(): string {
        if (!this.state.id) throw new Error("No vector database yet");
        return this.state.id;
    }

    /** Prints the vector database as DigitalOcean shows it. */
    @action()
    get(_args?: Args): void {
        this.need();
        cli.output(JSON.stringify(this.fetch(), null, 2));
    }

    /** Lists the sizes (plans) with their vCPUs, memory, disk, prices and regions. */
    @action()
    plans(_args?: Args): void {
        const resp = request("GET", `${BASE}/plans`);
        for (const p of resp?.plans || []) {
            const mem = p.usable_memory_mib ? `${p.usable_memory_mib} MiB` : "?";
            const disk = p.disk_mib ? `${p.disk_mib} MiB disk` : "";
            cli.output(`${p.size}\t${p.vcpu} vCPU\t${mem}\t${disk}\t$${p.hourly_price}/hour ($${p.monthly_price}/month)\t${(p.enabled_regions || []).join(",")}${p.deprecated ? "\t(deprecated)" : ""}`);
        }
    }

    /** Writes the admin API token to the secret again (never printed). */
    @action()
    credentials(_args?: Args): void {
        this.need();
        this.writeCredentials();
        cli.output(`Wrote the admin API token of vector database ${this.state.name} to secret ${this.state.api_token_secret}`);
    }

    /** Lists the database's backups (only successful ones are listed). */
    @action()
    backups(_args?: Args): void {
        const id = this.need();
        const path = `${BASE}/${id}/backups`;
        const resp = request("GET", path);
        // Seen live: no backups answers {}, without "backups".
        const list = resp?.backups ?? [];
        if (!Array.isArray(list)) throw malformed("GET", path, resp, `without a "backups" list`);
        if (list.length === 0) cli.output("No backups yet");
        for (const b of list) cli.output(`${b.backup_id}\t${b.status ?? ""}\t${b.started_at ?? ""}\t${b.completed_at ?? ""}`);
    }

    /**
     * Restores a backup into this database, in place: its data is replaced
     * by the backup's. It runs on DigitalOcean; restore-status follows it.
     */
    @action()
    restore(args?: Args): void {
        const backup = args?.backup_id as string;
        if (!backup) throw new Error("Usage: monk do <instance>/restore --backup_id=<id from the backups action>");
        const id = this.need();
        if (this.state.existing) throw new Error(`Vector database ${this.state.name} existed before the entity; it is not changed (restore it yourself)`);
        const path = `${BASE}/${id}/backups/${encodeURIComponent(backup)}/restore`;
        // A restore of this backup still running (one whose answer was lost)
        // is not started again.
        const now = this.restoreOf(path);
        if (now && RUNNING.includes(String(now.status).toUpperCase())) {
            this.state.last_restore_id = backup;
            cli.output(`A restore of backup ${backup} into vector database ${this.state.name} is already running: ${now.status}`);
            return;
        }
        const resp = request("POST", path, { id, backup_id: backup });
        this.state.last_restore_id = backup;
        cli.output(`Restoring backup ${backup} into vector database ${this.state.name}: ${resp?.status ?? "started"}`);
    }

    /** The status of the restore of a backup, or nothing if there is none. */
    private restoreOf(path: string): any {
        try {
            return request("GET", path);
        } catch (e) {
            if (httpFailure(e)?.status === 404) return undefined;
            throw e;
        }
    }

    /** Prints the status of a restore (default: the last one started). */
    @action()
    restoreStatus(args?: Args): void {
        const id = this.need();
        const backup = (args?.backup_id as string) || this.state.last_restore_id;
        if (!backup) throw new Error("No restore yet; usage: monk do <instance>/restore-status --backup_id=<id>");
        const resp = request("GET", `${BASE}/${id}/backups/${encodeURIComponent(backup)}/restore`);
        cli.output(`Restore of ${backup}: ${resp?.status ?? "unknown"}${resp?.error ? ` (${resp.error})` : ""}`);
    }
}
