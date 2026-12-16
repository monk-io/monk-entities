import cli from "cli";
import { action, Args, MonkEntity } from "monkec/base";
import { deleteIfExists, leaveAdopted } from "monkec/resilience";
import { request, field, getOrNone, malformed, findPending, clearPending, secretValue, FindCreated } from "monkec/digitalocean";
import { byName, compareOnEveryUpdate, digest, forgetDigestKey, ownedOnce, patchOnce, requireId } from "./common.ts";

export interface ProviderCredentialDefinition {
    /** @description Provider slug from the tool catalog; can't change */
    provider: string;
    /** @description Label, unique (ignoring case) among the team's credentials for the provider; for kind none, DigitalOcean uses the MCP server's reference instead */
    display_name: string;
    /** @description api_key, oauth_client or none; can't change */
    kind: string;
    /** @description Secret holding the API key, for kind api_key; list it in permitted-secrets */
    api_key_secret_ref?: string;
    /** @description OAuth client ID, for kind oauth_client; can't change */
    client_id?: string;
    /** @description Secret holding the OAuth client secret, for kind oauth_client; list it in permitted-secrets */
    client_secret_ref?: string;
    /** @description Provider API HTTPS origin, where the provider takes one; removing it clears it */
    base_url?: string;
    /** @description Non-secret settings of an API-key provider that declares them, e.g. subdomain; DigitalOcean derives base_url from them, so not with base_url. Once sent they can be changed, not removed */
    credential_parameters?: Record<string, string>;
    /** @description Share the credential with the team (default false); sharing can't be undone */
    reusable_by_team?: boolean;
    /** @description OAuth redirect URI registered at the provider, for kind oauth_client; can't change */
    redirect_url?: string;
    /**
     * @description Secret holding the key secret digests are hashed with,
     * so state holds no key (list it in permitted-secrets); written if
     * missing, and removed on delete if the entity wrote it. Without it the
     * key is kept in state
     */
    digest_key_secret_ref?: string;
    /** @description Use a credential with this provider and display name that someone else made, as it is: Monk never changes or deletes it. Without it, such a credential is refused */
    adopt?: boolean;
}

// ownership: state-only. A credential carries no tags or free-text field
// (its display name is the definition's, and the key it is looked up by),
// so one with the definition's provider and display name found before the
// create is someone else's (refused unless adopt: true), and only one this
// entity's state records, or one a create whose answer was lost made since
// it was sent, is its own.

export interface ProviderCredentialState {
    /** @description Credential ID, for a connection's credential.team_credential.credential_id */
    id?: string;
    /** @description Provider slug */
    provider?: string;
    /** @description Label */
    display_name?: string;
    /** @description PROVIDER_CREDENTIAL_KIND_... */
    kind?: string;
    /** @description PROVIDER_CREDENTIAL_STATUS_ACTIVE or _DISABLED */
    status?: string;
    /** @description user or team */
    scope?: string;
    /** @description Provider API origin */
    base_url?: string;
    /** @description OAuth client ID registered (kind oauth_client) */
    client_id?: string;
    /** @description Digest of the settings and (keyed) secret material last sent, to tell a change */
    sent_digest?: string;
    /** @description Whether credential_parameters were sent (the API can't remove them) */
    params_sent?: boolean;
    /** @description Whether base_url was sent, so removing it from the definition clears it */
    base_url_sent?: boolean;
    /** @description Random key the digest hashes secret values with, unless digest_key_secret_ref names a secret for it */
    digest_key?: string;
    /** @description Secret holding that key, which the entity wrote and removes on delete */
    digest_key_secret?: string;
    /** @description When a create whose answer was lost was sent (ms), until the credential is found */
    create_sent?: number;
    /** @description Digest of what that create sent, recorded when it is found */
    pending_digest?: string;
    /** @description Whether it existed before the entity; then it is not changed, and left in place on delete */
    existing?: boolean;
}

const BASE = "/v2/action-gateway/provider-credentials";
const KINDS: Record<string, string> = {
    api_key: "PROVIDER_CREDENTIAL_KIND_API_KEY",
    oauth_client: "PROVIDER_CREDENTIAL_KIND_OAUTH_CLIENT",
    none: "PROVIDER_CREDENTIAL_KIND_NONE",
};

/**
 * An Action Gateway provider credential: an API key or OAuth client for a
 * catalog provider, which connections then use. The key or client secret
 * comes only from a secret; DigitalOcean never returns it, and the entity
 * never puts it in state or output. A changed secret value is sent as a
 * rotation (the credential keeps its ID and connections).
 *
 * A credential with the same provider and display name that someone else
 * made is refused unless the definition sets adopt: true; then it is used,
 * never changed, and left in place on delete.
 *
 * ## Secrets
 * - Reads: `api_key_secret_ref` or `client_secret_ref`, `digest_key_secret_ref`
 * - Writes: the digest key, to `digest_key_secret_ref` if it is missing
 *
 * ## State Fields for Composition
 * - `state.id` - for a connection's `credential.team_credential.credential_id`
 */
export class ProviderCredential extends MonkEntity<ProviderCredentialDefinition, ProviderCredentialState> {
    protected override isIdempotentUpdateEnabled(): boolean {
        return compareOnEveryUpdate();
    }

    /**
     * The display name DigitalOcean gives the credential: the definition's,
     * but for kind none, the MCP server's reference, whatever is sent (seen live).
     */
    private label(): string {
        return this.kind() === KINDS.none ? this.definition.provider : this.definition.display_name;
    }

    private kind(): string {
        const k = KINDS[this.definition.kind];
        if (!k) throw new Error(`Kind must be api_key, oauth_client or none, not ${this.definition.kind}`);
        return k;
    }

    /** The secret material (with the OAuth client ID it goes with), from its secrets. */
    private material(): Record<string, string> {
        const d = this.definition;
        const k = this.definition.kind;
        if (k === "api_key") {
            if (!d.api_key_secret_ref) throw new Error("Kind api_key needs api_key_secret_ref");
            if (d.client_id || d.client_secret_ref || d.redirect_url) throw new Error("Kind api_key takes no client_id, client_secret_ref or redirect_url");
            return { api_key: secretValue(d.api_key_secret_ref, "api_key_secret_ref") };
        }
        if (k === "oauth_client") {
            if (!d.client_id || !d.client_secret_ref) throw new Error("Kind oauth_client needs client_id and client_secret_ref");
            if (d.api_key_secret_ref || d.credential_parameters) throw new Error("Kind oauth_client takes no api_key_secret_ref or credential_parameters");
            return { client_id: d.client_id, client_secret: secretValue(d.client_secret_ref, "client_secret_ref") };
        }
        if (d.api_key_secret_ref || d.client_id || d.client_secret_ref || d.redirect_url || d.base_url || d.credential_parameters) {
            throw new Error("Kind none takes no credentials or settings");
        }
        return {};
    }

    private params(): Record<string, string> | undefined {
        const p = this.definition.credential_parameters;
        const out = p && Object.keys(p).length > 0 ? { ...p } : undefined;
        if (out && this.definition.base_url != null) {
            throw new Error("Set base_url or credential_parameters, not both: DigitalOcean derives base_url from the parameters");
        }
        return out;
    }

    private sentDigest(material: Record<string, string>): string {
        const secrets: Record<string, string> = {};
        const plain: any = { base_url: this.definition.base_url ?? null, params: this.params() ?? null };
        for (const [k, v] of Object.entries(material)) {
            if (k === "client_id") plain.client_id = v;
            else secrets[k] = v;
        }
        return digest(this.state, plain, secrets, this.definition.digest_key_secret_ref);
    }

    /** The secret values of material. */
    private secretsOf(material: Record<string, string>): string[] {
        return Object.entries(material).filter(([k]) => k !== "client_id").map(([, v]) => v);
    }

    /** The credential with the provider and display name (ignoring case); the list isn't paginated. */
    private findByName(): any {
        const d = this.definition;
        const want = this.label().toLowerCase();
        const provider = d.provider.toLowerCase();
        const path = `${BASE}?provider=${encodeURIComponent(d.provider)}`;
        const resp = request("GET", path);
        const list = field(resp, "credentials", "GET", path);
        if (!Array.isArray(list)) throw malformed("GET", path, resp, `without a "credentials" list`);
        return list.find((c: any) => (c.provider || "").toLowerCase() === provider && (c.display_name || "").toLowerCase() === want);
    }

    /** How a create is found: by provider and display name, made since it was sent. */
    private lookup(): FindCreated<any> {
        return byName(() => this.findByName(), (c: any) => c.created_at);
    }

    /** What a create sends, as createOnce keeps it: the digest, and which settings it carries. */
    private sentOf(material: Record<string, string>, body: any): string {
        const flags = [body.base_url != null ? "base_url" : "", body.credential_parameters ? "params" : ""];
        return `${this.sentDigest(material)}|${flags.join(",")}`;
    }

    /** Records what a create sent (sentOf), once it is found or made. */
    private recordSent(sent: string | undefined): void {
        const [sum, flags] = (sent || "").split("|");
        const has = (flags || "").split(",");
        this.state.sent_digest = sum || undefined;
        this.state.base_url_sent = has.includes("base_url") ? true : undefined;
        this.state.params_sent = has.includes("params") ? true : undefined;
    }

    private record(c: any): void {
        this.state.id = c.id;
        this.state.provider = c.provider;
        this.state.display_name = c.display_name;
        this.state.kind = c.kind;
        this.state.status = c.status;
        this.state.scope = c.scope;
        this.state.base_url = c.base_url || undefined;
    }

    override create(): void {
        const d = this.definition;
        if (!d.provider || !d.display_name) throw new Error("A credential needs provider and display_name");
        const material = this.material();
        const body: any = { provider: d.provider, kind: this.kind(), display_name: d.display_name, ...material };
        if (d.base_url != null) body.base_url = d.base_url;
        if (this.params()) body.credential_parameters = this.params();
        if (d.reusable_by_team != null) body.reusable_by_team = d.reusable_by_team;
        if (d.redirect_url != null) body.redirect_url = d.redirect_url;
        const made = ownedOnce(this.state, {
            what: `${d.provider} credential ${d.display_name}`,
            ...this.lookup(),
            owner: this.path,
            adopt: d.adopt,
            ownedBefore: !!this.state.id && !this.state.existing,
            post: () => field(request("POST", BASE, body, { hide: this.secretsOf(material) }), "credential", "POST", BASE),
            digest: this.sentOf(material, body),
        });
        if (made.pending) return;
        this.record(made.resource);
        this.state.existing = made.adopted ? true : undefined;
        if (made.adopted) {
            cli.output(`The ${d.provider} credential ${d.display_name} existed already; it is used as it is (adopt: true), and left in place on delete`);
            return;
        }
        // What was sent: a key rotated since a lost create was sent is sent
        // by the next update.
        this.recordSent(made.digest);
        this.state.client_id = d.client_id;
        cli.output(`Created ${d.provider} credential ${d.display_name} (${this.state.id})`);
        if (this.label() !== d.display_name) {
            cli.output(`DigitalOcean names a credential of kind none after its MCP server: it is listed as ${this.label()}, not ${d.display_name}`);
        }
    }

    override update(): void {
        if (leaveAdopted(this.state.existing, `the ${this.state.provider} credential ${this.state.display_name}`, "update")) return;
        if (this.state.create_sent != null && !this.state.id) {
            this.create();
            if (this.state.create_sent != null || !this.state.id) return;
        }
        if (!this.state.id) {
            this.create();
            return;
        }
        const path = `${BASE}/${this.state.id}`;
        const current = getOrNone(path, "credential");
        if (!current) {
            cli.output(`The ${this.state.provider} credential ${this.state.display_name} is gone (deleted outside Monk); creating it again`);
            this.clear();
            this.create();
            return;
        }
        this.record(current);
        const d = this.definition;
        if ((current.provider || "").toLowerCase() !== d.provider.toLowerCase()) {
            throw new Error(`A credential's provider can't change (it is ${current.provider}); delete it and create it again`);
        }
        if (current.kind && current.kind !== this.kind()) {
            throw new Error(`A credential's kind can't change (it is ${current.kind}); delete it and create it again`);
        }
        if ((current.redirect_url || "") !== (d.redirect_url || "")) {
            throw new Error("A credential's redirect_url can't change; delete it and create it again");
        }
        if (this.state.client_id && d.client_id !== this.state.client_id) {
            throw new Error("A credential's OAuth client_id can't change; delete it and create it again");
        }
        if (current.reusable_by_team && d.reusable_by_team === false) {
            throw new Error("A credential shared with the team can't be unshared; delete it and create it again");
        }
        const material = this.material();
        if (this.state.params_sent && !this.params()) {
            throw new Error("A credential's credential_parameters can't be removed through the API (they can be changed); " +
                "set them again, or delete the credential and create it again");
        }
        const patch: any = {};
        if (current.display_name !== this.label()) patch.display_name = d.display_name;
        const sum = this.sentDigest(material);
        if (sum !== this.state.sent_digest) {
            // Sent whole: a rotated secret, a new base URL or new parameters.
            Object.assign(patch, material);
            if (d.base_url != null) patch.base_url = d.base_url;
            else if (this.state.base_url_sent && !this.params()) patch.base_url = ""; // removed: an empty string clears it
            if (this.params()) patch.credential_parameters = this.params();
        }
        if (d.reusable_by_team && !current.reusable_by_team) patch.reusable_by_team = true;
        if (Object.keys(patch).length > 0 && this.kind() === KINDS.none) {
            // DigitalOcean refuses any change to one (seen live).
            throw new Error(`A credential of kind none can't change (${Object.keys(patch).join(", ")}); delete it and create it again`);
        }
        if (Object.keys(patch).length === 0) {
            cli.output(`The ${d.provider} credential ${d.display_name} is up to date`);
            return;
        }
        // Secret material, the client ID and parameters are never returned.
        this.record(patchOnce(path, "credential", patch, current, ["api_key", "client_secret", "client_id", "credential_parameters"], this.secretsOf(material)));
        this.state.sent_digest = sum;
        if (patch.credential_parameters) this.state.params_sent = true;
        if (patch.base_url !== undefined) this.state.base_url_sent = patch.base_url !== "" ? true : undefined;
        cli.output(`Updated the ${d.provider} credential ${d.display_name}`);
    }

    /** Resets every state field, existing too: what the next create finds or makes decides it. */
    private clear(): void {
        this.state.id = undefined;
        this.state.provider = undefined;
        this.state.display_name = undefined;
        this.state.kind = undefined;
        this.state.status = undefined;
        this.state.scope = undefined;
        this.state.base_url = undefined;
        this.state.client_id = undefined;
        this.state.sent_digest = undefined;
        this.state.params_sent = undefined;
        this.state.base_url_sent = undefined;
        this.state.digest_key = undefined;
        clearPending(this.state);
        this.state.existing = undefined;
    }

    override delete(): void {
        if (leaveAdopted(this.state.existing, `the ${this.state.provider} credential ${this.state.display_name}`, "delete")) {
            this.clear();
            forgetDigestKey(this.state);
            return;
        }
        // Every credential a create whose answer was lost made, looked for a
        // while: what isn't found now is left behind.
        let lostDeleted = 0;
        for (const lost of findPending(this.state, this.lookup(), { looks: 9, delayMs: 10000 })) {
            if (lost.id === this.state.id) continue;
            deleteIfExists(() => request("DELETE", `${BASE}/${lost.id}`));
            lostDeleted++;
            cli.output(`Deleted the ${lost.provider} credential ${lost.display_name}, which a create whose answer was lost made`);
        }
        clearPending(this.state);
        if (!this.state.id) {
            if (lostDeleted === 0) cli.output("No credential to delete");
        } else {
            const gone = !deleteIfExists(() => request("DELETE", `${BASE}/${this.state.id}`));
            cli.output(gone
                ? `The ${this.state.provider} credential ${this.state.display_name} was not found (already deleted)`
                : `Deleted the ${this.state.provider} credential ${this.state.display_name}, and the connections that used it`);
        }
        this.clear();
        forgetDigestKey(this.state);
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
                cli.output(`The ${this.definition.provider} credential ${this.definition.display_name} isn't listed yet; an update creates it again if it never is`);
                return false;
            }
            this.record(found[0]);
            this.state.existing = undefined;
            this.recordSent(this.state.pending_digest);
            this.state.client_id = this.definition.client_id;
            clearPending(this.state);
        }
        if (!this.state.id) return false;
        const c = getOrNone(`${BASE}/${this.state.id}`, "credential");
        if (!c) {
            cli.output(`The ${this.state.provider} credential ${this.state.display_name} is gone`);
            return false;
        }
        this.record(c);
        if (c.status === "PROVIDER_CREDENTIAL_STATUS_DISABLED") {
            throw new Error(`The ${c.provider} credential ${c.display_name} is disabled, and can't be enabled again through the API`);
        }
        return true;
    }

    /** Prints the credential's metadata (DigitalOcean never returns its secret material). */
    @action()
    get(_args?: Args): void {
        const path = `${BASE}/${requireId(this.state.id, "credential")}`;
        cli.output(JSON.stringify(field(request("GET", path), "credential", "GET", path), null, 2));
    }
}
