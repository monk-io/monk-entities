import cli from "cli";
import { action, Args, MonkEntity } from "monkec/base";
import { deleteIfExists, leaveAdopted } from "monkec/resilience";
import { request, field, getOrNone, malformed, findPending, clearPending, secretValue, FindCreated } from "monkec/digitalocean";
import { byName, compareOnEveryUpdate, digest, forgetDigestKey, ownedOnce, patchOnce, requireId } from "./common.ts";

export interface McpServerDefinition {
    /** @description Server identifier, unique in the team: a-z, 0-9 and -, starting with a letter, at most 64; its tools are <server_ref>_<name>. Can't change */
    server_ref: string;
    /** @description HTTPS URL of the server's MCP endpoint (streamable HTTP); can't change */
    endpoint: string;
    /** @description How calls authenticate: none, secret (a key or token in the Authorization header) or connection (each user's OAuth); default secret if api_key_secret_ref or credential_ref is set, else none. Can't change */
    auth?: string;
    /** @description Secret holding the key or token, for auth secret; list it in permitted-secrets. DigitalOcean can't change a registered key (see the README) */
    api_key_secret_ref?: string;
    /** @description Or: a reference to a secret your team stores with DigitalOcean, for auth secret. Can't change */
    credential_ref?: string;
    /** @description Your team's OAuth client ID, for auth connection */
    oauth_client_id?: string;
    /** @description Secret holding the OAuth client secret, for auth connection; list it in permitted-secrets. A changed value is rotated in place */
    oauth_client_secret_ref?: string;
    /** @description OAuth authorization endpoint, for auth connection */
    oauth_authorize_url?: string;
    /** @description OAuth token endpoint, for auth connection */
    oauth_token_url?: string;
    /** @description OAuth scopes asked of each user, for auth connection */
    oauth_scopes?: string[];
    /** @description How long a user's authorization is reused, in seconds (0 = 30 days), for auth connection */
    oauth_authorization_ttl_seconds?: number;
    /** @description Description shown on the server's catalog card */
    server_description?: string;
    /** @description Tools to enable, by name or slug (<server_ref>_<name>); every other is disabled. Unset leaves the tools as they are */
    enabled_tools?: string[];
    /** @description User whose connection reaches the server to discover and verify tools, for auth connection */
    discovery_user_id?: string;
    /**
     * @description Secret holding the key secret digests are hashed with,
     * so state holds no key (list it in permitted-secrets); written if
     * missing, and removed on delete if the entity wrote it. Without it the
     * key is kept in state
     */
    digest_key_secret_ref?: string;
    /** @description Use a server registered under this server_ref by someone else, as it is: Monk never changes or deletes it. Without it, such a server is refused */
    adopt?: boolean;
}

// ownership: state-only. A server carries no tags; its description could
// hold a marker, but it is the definition's server_description, shown on
// the catalog card, so a server with the definition's server_ref found
// before the registration is someone else's (refused unless adopt: true),
// and only one this entity's state records, or one a registration whose
// answer was lost made since it was sent, is its own.

export interface McpServerState {
    /** @description Server identifier */
    server_ref?: string;
    /** @description MCP endpoint */
    endpoint?: string;
    /** @description none, secret or connection */
    auth?: string;
    /** @description Outcome of the latest discovery: pending, ok, failed or unsupported_protocol */
    sync_status?: string;
    /** @description When discovery last succeeded */
    last_synced_at?: string;
    /** @description Tools discovered */
    tool_count?: number;
    /** @description Tool slugs enabled */
    enabled_tools?: string[];
    /** @description Whether discovery has been asked for */
    resync_sent?: boolean;
    /** @description Whether discovering and enabling the tools is left for the readiness check */
    setup_pending?: boolean;
    /** @description Digest of the registration without secret values, to tell a change the API can't apply */
    registration_digest?: string;
    /** @description Keyed digest of the key or OAuth client secret last sent, to tell a rotated one */
    credential_digest?: string;
    /** @description Random key the credential digest hashes secret values with, unless digest_key_secret_ref names a secret for it */
    digest_key?: string;
    /** @description Secret holding that key, which the entity wrote and removes on delete */
    digest_key_secret?: string;
    /** @description When a create whose answer was lost was sent (ms), until the server is found */
    create_sent?: number;
    /** @description Digests of what that create sent (registration and credential), recorded when it is found */
    pending_digest?: string;
    /** @description Whether it existed before the entity; then it is not changed, and left in place on delete */
    existing?: boolean;
}

const BASE = "/v2/action-gateway/mcp-servers";
const REF = /^[a-z][a-z0-9-]{0,63}$/;

/**
 * A remote MCP server registered with Action Gateway, and which of its
 * tools are enabled in the team's catalog.
 *
 * Registering starts with no tools: the entity asks DigitalOcean to
 * discover them, and the readiness check waits for that and then enables
 * `enabled_tools`. The endpoint, auth and OAuth settings can't change once
 * registered; a change to them is refused (delete and create again). A
 * changed OAuth client secret (auth connection) is rotated in place
 * through the team's OAuth credential; a changed API key can't be applied
 * (DigitalOcean keeps a registered key), which every update says until
 * the server is registered again. A server with the same `server_ref`
 * that someone else registered is refused unless the definition sets
 * adopt: true; then it is used, never changed, and left in place on
 * delete.
 *
 * ## Secrets
 * - Reads: `api_key_secret_ref`, `oauth_client_secret_ref`, `digest_key_secret_ref`
 * - Writes: the digest key, to `digest_key_secret_ref` if it is missing
 *
 * ## State Fields for Composition
 * - `state.server_ref` - the provider of its tools in the catalog (toolkit_id)
 * - `state.enabled_tools` - tool slugs, for a toolbelt's tools
 */
export class McpServer extends MonkEntity<McpServerDefinition, McpServerState> {
    protected override isIdempotentUpdateEnabled(): boolean {
        return compareOnEveryUpdate();
    }

    static readonly readiness = { period: 10, initialDelay: 5, attempts: 60 };

    /** The server's path: the registered one's, else the defined one's. */
    private serverPath(): string {
        return `${BASE}/${this.state.server_ref || this.definition.server_ref}`;
    }

    private auth(): string {
        const d = this.definition;
        if (d.auth) return d.auth;
        return d.api_key_secret_ref || d.credential_ref ? "secret" : "none";
    }

    /** The registration, as the API takes it, and the secret values in it (read from their secrets). */
    private registration(): { body: any; secrets: Record<string, string> } {
        const d = this.definition;
        const secrets: Record<string, string> = {};
        if (!REF.test(d.server_ref || "")) throw new Error(`server_ref ${d.server_ref} is invalid: a-z, 0-9 and -, starting with a letter, at most 64`);
        if (!d.endpoint || !d.endpoint.startsWith("https://")) throw new Error("endpoint must be an https:// URL");
        const auth = this.auth();
        const body: any = { serverRef: d.server_ref, endpoint: d.endpoint, transport: "streamable_http", credentialRefSource: auth };
        if (auth === "secret") {
            if (!!d.api_key_secret_ref === !!d.credential_ref) throw new Error("auth secret needs exactly one of api_key_secret_ref and credential_ref");
            if (d.api_key_secret_ref) body.api_key = secrets.api_key = secretValue(d.api_key_secret_ref, "api_key_secret_ref");
            else body.credentialRef = d.credential_ref;
        } else if (auth === "connection") {
            if (!d.oauth_client_id || !d.oauth_client_secret_ref || !d.oauth_authorize_url || !d.oauth_token_url || !d.oauth_scopes?.length) {
                throw new Error("auth connection needs oauth_client_id, oauth_client_secret_ref, oauth_authorize_url, oauth_token_url and oauth_scopes");
            }
            body.oauth_client_id = d.oauth_client_id;
            body.oauth_client_secret = secrets.oauth_client_secret = secretValue(d.oauth_client_secret_ref, "oauth_client_secret_ref");
            body.oauth_authorize_url = d.oauth_authorize_url;
            body.oauth_token_url = d.oauth_token_url;
            body.oauth_scopes = [...d.oauth_scopes];
            if (d.oauth_authorization_ttl_seconds != null) body.oauth_authorization_ttl_seconds = String(d.oauth_authorization_ttl_seconds);
        } else if (auth !== "none") {
            throw new Error(`auth must be none, secret or connection, not ${auth}`);
        } else if (d.api_key_secret_ref || d.credential_ref || d.oauth_client_id) {
            throw new Error("auth none takes no credentials");
        }
        return { body, secrets };
    }

    /** The registration without its secret values: what can't change. */
    private registrationDigest(body: any): string {
        const plain = { ...body };
        delete plain.api_key;
        delete plain.oauth_client_secret;
        delete plain.description;
        return digest(this.state, plain, {}, this.definition.digest_key_secret_ref);
    }

    /** The key or OAuth client secret, keyed: to tell a rotated one. */
    private credentialDigest(secrets: Record<string, string>): string {
        return digest(this.state, "credential", secrets, this.definition.digest_key_secret_ref);
    }

    /** How a registration is found: by its server_ref, made since it was sent. */
    private lookup(): FindCreated<any> {
        return byName(() => getOrNone(`${BASE}/${this.definition.server_ref}`, "mcpServer"), (s: any) => s.createdAt);
    }

    /** Records the digests of what a registration sent (as createOnce keeps them: registration|credential). */
    private recordSent(sent: string | undefined): void {
        const [reg, cred] = (sent || "").split("|");
        this.state.registration_digest = reg || undefined;
        this.state.credential_digest = cred || undefined;
    }

    private record(s: any): void {
        this.state.server_ref = s.serverRef;
        this.state.endpoint = s.endpoint;
        this.state.auth = s.credentialRefSource;
        this.state.sync_status = s.syncStatus;
        this.state.last_synced_at = s.lastSyncedAt || undefined;
        this.state.tool_count = s.toolCount;
    }

    override create(): void {
        this.register();
    }

    /** Registers the server, and starts discovering its tools (the readiness check finishes that). */
    private register(): void {
        const d = this.definition;
        const { body, secrets } = this.registration();
        if (d.server_description != null) body.description = d.server_description;
        const made = ownedOnce(this.state, {
            what: `MCP server ${d.server_ref}`,
            ...this.lookup(),
            owner: this.path,
            adopt: d.adopt,
            ownedBefore: !!this.state.server_ref && !this.state.existing,
            post: () => field(request("POST", BASE, body, { hide: Object.values(secrets) }), "mcpServer", "POST", BASE),
            digest: `${this.registrationDigest(body)}|${this.credentialDigest(secrets)}`,
        });
        if (made.pending) return;
        this.record(made.resource);
        this.state.existing = made.adopted ? true : undefined;
        if (made.adopted) {
            cli.output(`MCP server ${d.server_ref} existed already; it is used as it is (adopt: true), and left in place on delete`);
            return;
        }
        // What was sent: a secret rotated since a lost registration was
        // sent is applied by the next update.
        this.recordSent(made.digest);
        this.state.resync_sent = undefined;
        cli.output(`Registered MCP server ${d.server_ref} (${d.endpoint})`);
        // It exists now: discovering its tools is finished by the readiness
        // check, since a create that throws would lose the state naming it.
        this.state.setup_pending = true;
        try {
            if (this.setup()) this.state.setup_pending = undefined;
        } catch (e) {
            cli.output(`Setting up the tools failed for now (${(e as Error).message.split("\n")[0]}); the readiness check tries again`);
        }
    }

    private userBody(): any {
        return this.definition.discovery_user_id ? { user_id: this.definition.discovery_user_id } : {};
    }

    /**
     * Discovers the server's tools (once) and enables the defined ones;
     * whether that is done. Discovery that failed throws.
     *
     * inCheck: called by the readiness check, whose state is kept only
     * once it is ready. It can't remember that it asked for discovery, so
     * it first waits a while for a discovery that may be running (asked
     * for by a request whose answer was lost), and after asking, waits for
     * it within the check.
     */
    private setup(inCheck = false): boolean {
        let s = this.readServer();
        if (!s.lastSyncedAt && !this.state.resync_sent) {
            if (inCheck) s = this.waitDiscovery(s, 6);
            if (!s.lastSyncedAt) {
                const resp = this.discover();
                if (resp.mcpServer) s = resp.mcpServer;
                this.failed(s);
                if (!s.lastSyncedAt && inCheck) s = this.waitDiscovery(s, 6);
            }
        }
        if (!s.lastSyncedAt) {
            cli.output(`Discovering the tools of MCP server ${s.serverRef}`);
            return false;
        }
        this.enableTools();
        return true;
    }

    private readServer(): any {
        const s = field(request("GET", this.serverPath()), "mcpServer", "GET", this.serverPath());
        this.record(s);
        this.failed(s);
        return s;
    }

    /** Throws if the server's discovery failed and none has succeeded. */
    private failed(s: any): void {
        if (!s.lastSyncedAt && (s.syncStatus === "failed" || s.syncStatus === "unsupported_protocol")) {
            throw new Error(`Discovering the tools of MCP server ${s.serverRef} failed (${s.syncStatus}): ${s.syncError || "no reason given"}`);
        }
    }

    /** Reads the server up to times times, 5 seconds apart, until a discovery finished. */
    private waitDiscovery(s: any, times: number): any {
        for (let i = 0; i < times && !s.lastSyncedAt; i++) {
            sleep(5000);
            s = this.readServer();
        }
        return s;
    }

    /**
     * Asks DigitalOcean to discover the server's tools, as user (for a
     * connection server); the answer, and whether the user has yet to
     * authorize the server (its consent link carries a token, and is never
     * printed).
     */
    private resyncAs(user: string | undefined): { resp: any; unauthorized: boolean } {
        const resp = request("POST", `${this.serverPath()}/resync`, user ? { user_id: user } : {}) || {};
        if (resp.mcpServer) this.record(resp.mcpServer);
        return { resp, unauthorized: !!resp.authorization };
    }

    private discover(): any {
        const { resp, unauthorized } = this.resyncAs(this.definition.discovery_user_id);
        if (unauthorized) {
            throw new Error(`User ${this.definition.discovery_user_id} has not authorized MCP server ${this.state.server_ref} yet; ` +
                "authorize it in the control panel (Action Gateway connections), then the readiness check carries on");
        }
        this.state.resync_sent = true;
        return resp;
    }

    /** The definition's enabled tools as slugs. */
    private wantedTools(): string[] | undefined {
        const list = this.definition.enabled_tools;
        if (list == null) return undefined;
        const prefix = `${this.definition.server_ref}_`;
        return [...new Set(list.map((t) => (t.startsWith(prefix) ? t : `${prefix}${t}`)))].sort();
    }

    private tools(): any[] {
        const path = `${this.serverPath()}/tools`;
        const resp = request("GET", path);
        if (!Array.isArray(resp?.tools)) throw malformed("GET", path, resp, `without a "tools" list`);
        return resp.tools;
    }

    private enableTools(): void {
        const want = this.wantedTools();
        const tools = this.tools();
        const enabled = tools.filter((t: any) => t.enabled).map((t: any) => t.toolSlug).sort();
        if (want === undefined || JSON.stringify(want) === JSON.stringify(enabled)) {
            this.state.enabled_tools = enabled;
            return;
        }
        const known = new Set(tools.map((t: any) => t.toolSlug));
        const unknown = want.filter((t) => !known.has(t));
        if (unknown.length > 0) {
            throw new Error(`MCP server ${this.state.server_ref} has no tools ${unknown.join(", ")} (it has ${[...known].join(", ") || "none"}); resync if they are new`);
        }
        const body: any = { enabledToolSlugs: want, ...this.userBody() };
        const resp = request("PUT", `${this.serverPath()}/tools`, body);
        const after = Array.isArray(resp?.tools) ? resp.tools : this.tools();
        this.state.enabled_tools = after.filter((t: any) => t.enabled).map((t: any) => t.toolSlug).sort();
        cli.output(`Enabled tools of MCP server ${this.state.server_ref}: ${this.state.enabled_tools!.join(", ") || "none"}`);
    }

    override update(): void {
        if (leaveAdopted(this.state.existing, `MCP server ${this.state.server_ref}`, "update")) return;
        if (this.state.create_sent != null && !this.state.server_ref) {
            this.create();
            if (this.state.create_sent != null || !this.state.server_ref) return;
        }
        if (!this.state.server_ref) {
            this.create();
            return;
        }
        const d = this.definition;
        if (d.server_ref !== this.state.server_ref) {
            throw new Error(`An MCP server's server_ref can't change (it is ${this.state.server_ref}); delete the server and create it again`);
        }
        const current = getOrNone(this.serverPath(), "mcpServer");
        if (!current) {
            cli.output(`MCP server ${d.server_ref} is gone (deleted outside Monk); registering it again`);
            this.clear();
            this.create();
            return;
        }
        this.record(current);
        const { body, secrets } = this.registration();
        if (current.endpoint !== d.endpoint || current.credentialRefSource !== body.credentialRefSource ||
            (this.state.registration_digest && this.registrationDigest(body) !== this.state.registration_digest)) {
            throw new Error(`The endpoint, auth and OAuth settings of MCP server ${d.server_ref} can't change; delete it and create it again (or use another server_ref)`);
        }
        this.applyCredential(current, secrets);
        if (d.server_description != null && (current.description || "") !== d.server_description) {
            this.record(patchOnce(this.serverPath(), "mcpServer", { description: d.server_description }, current));
            cli.output(`Updated the description of MCP server ${d.server_ref}`);
        }
        if (this.setup()) {
            this.state.setup_pending = undefined;
        } else {
            this.state.setup_pending = true;
        }
    }

    /**
     * Applies a rotated key or OAuth client secret. A connection server's
     * OAuth client is the team's credential (credentialRef), which takes a
     * new secret in place. A key given as api_key is kept by DigitalOcean,
     * which can't change it: that is said, not applied, until the server
     * is registered again.
     */
    private applyCredential(current: any, secrets: Record<string, string>): void {
        const sum = this.credentialDigest(secrets);
        if (!this.state.credential_digest || sum === this.state.credential_digest) {
            this.state.credential_digest = sum;
            return;
        }
        const d = this.definition;
        if (secrets.oauth_client_secret && current.credentialRef) {
            const path = `/v2/action-gateway/provider-credentials/${encodeURIComponent(current.credentialRef)}`;
            patchOnce(path, "credential", { client_id: d.oauth_client_id, client_secret: secrets.oauth_client_secret }, undefined,
                ["client_id", "client_secret"], [secrets.oauth_client_secret]);
            this.state.credential_digest = sum;
            cli.output(`Rotated the OAuth client secret of MCP server ${d.server_ref}`);
            return;
        }
        cli.output(`The key in secret ${d.api_key_secret_ref} changed, but DigitalOcean can't change the key of a registered MCP server: ` +
            `MCP server ${d.server_ref} still uses the old one. To use the new key, delete the server and create it again ` +
            "(or register it with credential_ref, a secret stored with DigitalOcean that you rotate there)");
    }

    /** Resets every state field, existing too: what the next create finds or makes decides it. */
    private clear(): void {
        this.state.server_ref = undefined;
        this.state.endpoint = undefined;
        this.state.auth = undefined;
        this.state.sync_status = undefined;
        this.state.last_synced_at = undefined;
        this.state.tool_count = undefined;
        this.state.enabled_tools = undefined;
        this.state.resync_sent = undefined;
        this.state.setup_pending = undefined;
        this.state.registration_digest = undefined;
        this.state.credential_digest = undefined;
        this.state.digest_key = undefined;
        clearPending(this.state);
        this.state.existing = undefined;
    }

    override delete(): void {
        if (leaveAdopted(this.state.existing, `MCP server ${this.state.server_ref}`, "delete")) {
            this.clear();
            forgetDigestKey(this.state);
            return;
        }
        if (!this.state.server_ref) {
            // A registration whose answer was lost, looked for a while (a
            // server_ref is unique: there is at most one).
            const lost = findPending(this.state, this.lookup(), { looks: 9, delayMs: 10000 })[0];
            if (lost) this.record(lost);
        }
        if (!this.state.server_ref) {
            cli.output("No MCP server to delete");
        } else {
            const gone = !deleteIfExists(() => request("DELETE", `${BASE}/${this.state.server_ref}`));
            cli.output(gone ? `MCP server ${this.state.server_ref} not found (already deleted)` : `Deleted MCP server ${this.state.server_ref}`);
        }
        this.clear();
        forgetDigestKey(this.state);
    }

    override checkReadiness(): boolean {
        if (this.state.create_sent != null) {
            // Only looks: a registration is sent again only by an update.
            let found: any[];
            try {
                found = findPending(this.state, this.lookup());
            } catch (_e) {
                return false;
            }
            if (found.length === 0) {
                cli.output(`MCP server ${this.definition.server_ref} isn't registered yet; an update registers it again if it never is`);
                return false;
            }
            this.record(found[0]);
            this.state.existing = undefined;
            this.recordSent(this.state.pending_digest);
            this.state.resync_sent = undefined;
            this.state.setup_pending = true;
            clearPending(this.state);
            cli.output(`Found MCP server ${this.state.server_ref}, which a registration whose answer was lost made`);
        }
        if (!this.state.server_ref) return false;
        if (this.state.existing || !this.state.setup_pending) {
            const s = getOrNone(`${BASE}/${this.state.server_ref}`, "mcpServer");
            if (!s) {
                cli.output(`MCP server ${this.state.server_ref} is gone`);
                return false;
            }
            this.record(s);
            return true;
        }
        if (!this.setup(true)) return false;
        this.state.setup_pending = undefined;
        return true;
    }

    /** Prints the server as DigitalOcean shows it (it never contains secrets). */
    @action()
    get(_args?: Args): void {
        requireId(this.state.server_ref, "MCP server");
        cli.output(JSON.stringify(field(request("GET", this.serverPath()), "mcpServer", "GET", this.serverPath()), null, 2));
    }

    /** Lists the server's discovered tools and whether each is enabled. */
    @action()
    listTools(_args?: Args): void {
        requireId(this.state.server_ref, "MCP server");
        const tools = this.tools();
        if (tools.length === 0) cli.output("No tools discovered yet; run resync");
        for (const t of tools) {
            const flags = [t.enabled ? "enabled" : "disabled", t.quarantined ? `quarantined: ${t.quarantineReason || "?"}` : ""].filter((x) => x);
            cli.output(`${t.toolSlug}\t${flags.join(", ")}\t${t.description ?? ""}`);
        }
    }

    /** Discovers the server's tools again (new tools are disabled until enabled); --user_id for a connection server. */
    @action()
    resync(args?: Args): void {
        requireId(this.state.server_ref, "MCP server");
        const user = args?.user_id || this.definition.discovery_user_id;
        const { resp, unauthorized } = this.resyncAs(user);
        if (unauthorized) {
            cli.output(`User ${user} has not authorized the server yet; authorize it in the control panel (Action Gateway connections)`);
            return;
        }
        if (resp?.pending) {
            cli.output("Discovery is still running; check later with get or list-tools");
            return;
        }
        const s = resp?.mcpServer || {};
        cli.output(`Discovery: ${s.syncStatus}${s.syncError ? ` (${s.syncError})` : ""}; ${(resp?.tools || []).length} tools`);
        for (const t of resp?.tools || []) cli.output(`${t.toolSlug}\t${t.enabled ? "enabled" : "disabled"}`);
    }
}
