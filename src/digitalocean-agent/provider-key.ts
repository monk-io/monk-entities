import cli from "cli";
import { action, Args, MonkEntity } from "monkec/base";
import { deleteIfExists, ensureOwned, leaveAdopted, httpFailure } from "monkec/resilience";
import { request, field, listAll, getOrNone, createOnce, findPending, clearPending, madeSince, secretValue, FindCreated, PendingCreate } from "monkec/digitalocean";
import { digest, forgetDigestKey, Digesting } from "./gen-ai.ts";

export interface ProviderKeyDefinition {
    /** @description Model provider the key is for: openai or anthropic; can't change */
    provider: "openai" | "anthropic";
    /** @description Key name, as DigitalOcean lists it */
    name: string;
    /**
     * @description Secret holding the provider's API key (list it in
     * permitted-secrets); a new value is sent by the next update
     */
    api_key_secret_ref: string;
    /**
     * @description Secret holding the key the API key's digest is hashed
     * with, so state holds no key (list it in permitted-secrets); written
     * if missing, and removed on delete if the entity wrote it. Without
     * it the key is kept in state
     */
    digest_key_secret_ref?: string;
    /**
     * @description Use a key someone else made (same provider and name), as
     * it is: never changed or deleted, and no API key sent to it
     */
    adopt?: boolean;
}

export interface ProviderKeyState extends PendingCreate, Digesting {
    /** @description Key UUID, for agents that use the key */
    id?: string;
    /** @description Key name */
    name?: string;
    /** @description Provider: openai or anthropic */
    provider?: string;
    /** @description Keyed digest of the API key last sent, to tell a new one (never the key) */
    sent_digest?: string;
    /** @description Random key the digest hashes the API key with, unless digest_key_secret_ref names a secret for it */
    digest_key?: string;
    /** @description Secret holding that key, which the entity wrote and removes on delete */
    digest_key_secret?: string;
    /** @description Whether it was adopted (adopt: true): someone else's, not changed, and left in place on delete */
    existing?: boolean;
    /** @description When a create whose answer was lost was sent (ms), until the key is found */
    create_sent?: number;
    /** @description Digest of the API key that create sent, recorded when it is found */
    pending_digest?: string;
}

const PROVIDERS = ["openai", "anthropic"];

// ownership: state-only, provider keys carry no tags or free-text field

/**
 * The agents listed at path, none when it is not found. Out of the methods:
 * goja reads a catch parameter wrong in a function where any arrow function
 * uses `this`.
 */
function agentsAt(path: string): any[] {
    try {
        return listAll(path, "agents");
    } catch (e) {
        if (httpFailure(e)?.status === 404) return [];
        throw e;
    }
}

/**
 * An OpenAI or Anthropic API key on DigitalOcean's Agent Platform, for
 * agents that call the provider's models with the team's own key.
 * Optional: since 2026-02-19 DigitalOcean uses its own provider keys by
 * default, so agents need none of these.
 *
 * The key comes only from a secret: it is sent to DigitalOcean (which
 * checks it with the provider, and refuses a key the provider doesn't
 * take), and never kept in state or printed. A new secret value is sent by
 * the next update (the key keeps its UUID and the agents that use it);
 * state keeps only a keyed digest of what was sent.
 *
 * A key with the same provider and name that someone else made is refused,
 * unless adopt: true; then it is used as it is: never changed, and left in
 * place on delete.
 *
 * ## Secrets
 * - Reads: `api_key_secret_ref`, `digest_key_secret_ref`
 * - Writes: the digest key, to `digest_key_secret_ref` if it is missing
 *
 * ## State Fields for Composition
 * - `state.id` - Key UUID
 */
export class ProviderKey extends MonkEntity<ProviderKeyDefinition, ProviderKeyState> {

    /**
     * Every update compares: a new value in the key's secret changes
     * nothing in the definition, so a skipped update would never send it.
     */
    protected override isIdempotentUpdateEnabled(): boolean {
        return false;
    }

    private provider(): string {
        const p = String(this.definition.provider || "").toLowerCase();
        if (!PROVIDERS.includes(p)) throw new Error(`provider must be openai or anthropic, not ${this.definition.provider}`);
        return p;
    }

    /** The provider's keys: /v2/gen-ai/openai/keys or /v2/gen-ai/anthropic/keys. */
    private base(provider = this.provider()): string {
        return `/v2/gen-ai/${provider}/keys`;
    }

    private apiKey(): string {
        if (!this.definition.api_key_secret_ref) throw new Error("api_key_secret_ref must name the secret holding the API key");
        return secretValue(this.definition.api_key_secret_ref, `the ${this.provider()} API key`);
    }

    private keyDigest(key: string): string {
        return digest(this.state, null, { api_key: key }, this.definition.digest_key_secret_ref);
    }

    /** How createOnce and findPending find the key a create made: by its name, made since the create was sent. */
    private lookup(): FindCreated<any> {
        const name = this.definition.name;
        const base = this.base();
        return {
            find: () => listAll(base, "api_key_infos").filter((k: any) => k.name === name && !k.deleted_at),
            owned: (k, sentAt) => madeSince(k.created_at, sentAt),
        };
    }

    private record(k: any): void {
        this.state.id = k.uuid;
        this.state.name = k.name;
        this.state.provider = this.provider();
    }

    private what(): string {
        return `${this.provider()} key ${this.definition.name}`;
    }

    override create(): void {
        const d = this.definition;
        if (!d.name) throw new Error("A provider key needs a name");
        const base = this.base();
        const key = this.apiKey();
        const lookup = this.lookup();
        let made: any;
        const { resource, existing } = ensureOwned<any>({
            what: this.what(),
            // While a create whose answer was lost is unresolved, createOnce
            // looks for what it made (by name, made since it was sent).
            find: () => (this.state.create_sent != null ? undefined : (lookup.find() as any[])[0]),
            create: () => {
                made = createOnce(this.state, {
                    what: this.what(),
                    ...lookup,
                    adopt: false,
                    post: () => field(request("POST", base, { name: d.name, api_key: key }, { hide: [key] }), "api_key_info", "POST", base),
                    digest: this.keyDigest(key),
                });
                return made.resource ?? {};
            },
            owner: this.path,
            adopt: d.adopt,
            ownedBefore: !!this.state.id && !this.state.existing,
        });
        // Unknown yet whether a create whose answer was lost made it: the
        // readiness check looks for it.
        if (made?.pending) return;
        this.record(resource);
        this.state.existing = existing ? true : undefined;
        if (existing) {
            cli.output(`The ${this.what()} is used as it is, and left in place on delete`);
            return;
        }
        // What was sent: a key rotated since a lost create was sent is sent
        // by the next update.
        this.state.sent_digest = made?.digest;
        cli.output(`Created ${this.what()} (${this.state.id})`);
    }

    override update(): void {
        if (leaveAdopted(this.state.existing, `the ${this.what()}`, "update")) return;
        if (this.state.create_sent != null && !this.state.id) {
            this.create();
            if (this.state.create_sent != null || !this.state.id) return;
        }
        if (!this.state.id) {
            this.create();
            return;
        }
        if (this.state.provider && this.state.provider !== this.provider()) {
            throw new Error(`A provider key's provider can't change (it is ${this.state.provider}); ` +
                "delete it and create a new one");
        }
        const path = `${this.base()}/${this.state.id}`;
        const current = getOrNone(path, "api_key_info");
        if (!current) {
            cli.output(`The ${this.state.provider} key ${this.state.name} is gone (deleted outside Monk); creating it again`);
            this.clear();
            this.create();
            return;
        }
        this.state.name = current.name;
        const d = this.definition;
        const key = this.apiKey();
        const sum = this.keyDigest(key);
        const body: any = { api_key_uuid: this.state.id, name: d.name };
        if (sum !== this.state.sent_digest) body.api_key = key;
        if (current.name === d.name && body.api_key === undefined) {
            cli.output(`The ${this.what()} is up to date`);
            return;
        }
        const k = field(request("PUT", path, body, { hide: [key] }), "api_key_info", "PUT", path);
        this.state.name = k.name || d.name;
        this.state.sent_digest = sum;
        const changed = [current.name !== d.name ? `renamed from ${current.name}` : "", body.api_key ? "new API key sent" : ""].filter(Boolean);
        cli.output(`Updated the ${this.what()} (${changed.join(", ")})`);
    }

    /** Resets every state field but existing. */
    private clear(): void {
        this.state.id = undefined;
        this.state.name = undefined;
        this.state.provider = undefined;
        this.state.sent_digest = undefined;
        this.state.digest_key = undefined;
        clearPending(this.state);
    }

    override delete(): void {
        // Every key a create whose answer was lost made, looked for a
        // while: what isn't found now is left behind.
        let lostDeleted = 0;
        for (const lost of findPending(this.state, this.lookup(), { looks: 9, delayMs: 10000 })) {
            if (lost.uuid === this.state.id) continue;
            deleteIfExists(() => request("DELETE", `${this.base()}/${lost.uuid}`));
            lostDeleted++;
            cli.output(`Deleted the ${this.provider()} key ${lost.name} (${lost.uuid}), which a create whose answer was lost made`);
        }
        clearPending(this.state);
        if (!this.state.id) {
            if (lostDeleted === 0) cli.output("No provider key to delete");
        } else if (this.state.existing) {
            leaveAdopted(true, `the ${this.state.provider} key ${this.state.name}`, "delete");
        } else {
            const base = this.base(this.state.provider || this.provider());
            // Agents that use the key are someone's; they are not changed
            // here, and a key taken from under them would break them.
            const users = agentsAt(`${base}/${this.state.id}/agents`);
            if (users.length > 0) {
                throw new Error(`The ${this.state.provider} key ${this.state.name} is used by agents ` +
                    `(${users.map((a: any) => a.name || a.uuid).join(", ")}); move them to another key or model first`);
            }
            const gone = !deleteIfExists(() => request("DELETE", `${base}/${this.state.id}`));
            cli.output(gone
                ? `The ${this.state.provider} key ${this.state.name} was not found (already deleted)`
                : `Deleted the ${this.state.provider} key ${this.state.name}`);
        }
        this.clear();
        forgetDigestKey(this.state);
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
                cli.output(`The ${this.what()} isn't listed yet; an update creates it again if it never is`);
                return false;
            }
            this.record(found[0]);
            this.state.existing = undefined;
            this.state.sent_digest = this.state.pending_digest;
            clearPending(this.state);
        }
        if (!this.state.id) return false;
        const k = getOrNone(`${this.base(this.state.provider || this.provider())}/${this.state.id}`, "api_key_info");
        if (!k) throw new Error(`${this.state.provider} key ${this.state.id} not found`);
        this.state.name = k.name;
        return true;
    }

    private requireId(): string {
        if (!this.state.id) throw new Error("No provider key yet");
        return this.state.id;
    }

    /** Shows the key's details (DigitalOcean never returns the key itself) */
    @action()
    get(_args?: Args): void {
        const path = `${this.base(this.state.provider || this.provider())}/${this.requireId()}`;
        const k = field(request("GET", path), "api_key_info", "GET", path);
        const out: any = { ...k };
        delete out.created_by;
        if (Array.isArray(out.models)) out.models = out.models.map((m: any) => m.name || m.uuid);
        cli.output(JSON.stringify(out, null, 2));
    }

    /** Lists the agents that use the key */
    @action()
    agents(_args?: Args): void {
        const list = listAll(`${this.base(this.state.provider || this.provider())}/${this.requireId()}/agents`, "agents");
        if (list.length === 0) cli.output("No agents use the key");
        for (const a of list) cli.output(`${a.uuid}\t${a.name}`);
    }
}
