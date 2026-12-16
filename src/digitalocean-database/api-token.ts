import { MonkEntity } from "monkec/base";
import secret from "secret";
import cli from "cli";
import crypto from "crypto";
import { httpFailure, isAmbiguous } from "monkec/resilience";
import { request, storedSecret, removeSecret } from "monkec/digitalocean";

// adoption: none, every create asks DigitalOcean for a new token; there is no list of tokens to look one up in

/** The secret the token is written to. */
const TOKEN_SECRET = "do-api-token";

export interface DOApiTokenDefinition {
    /** @description Token name (default: monk-do-token-<time>) */
    name?: string;
}

export interface DOApiTokenState {
    /** @description Token ID (or its name, when DigitalOcean sends no ID) */
    id?: string;
    /**
     * @description No longer used: the token is only in the do-api-token
     * secret. Cleared on create and delete; kept so state written by older
     * versions still loads
     */
    token?: string;
    /** @description No longer used (older versions set it, wrongly, for tokens they made); cleared on create and delete */
    existing?: boolean;
    /** @description Whether this entity wrote the do-api-token secret (it is then removed on delete) */
    secret_written?: boolean;
    /**
     * @description SHA-256 of the token this entity wrote, to tell on delete
     * whether the secret still holds it (another instance writes the same
     * secret). A token is long and random, so its hash gives nothing away
     */
    secret_sha256?: string;
}

/**
 * @description DigitalOcean API Token entity (legacy, unsupported).
 * Asks DigitalOcean for an API token with POST /v2/tokens, which is not
 * part of DigitalOcean's public API: it may fail or stop working at any
 * time. Make tokens in the DigitalOcean control panel instead.
 *
 * ## Secrets
 * - Writes: the token, to the `do-api-token` secret (never to state);
 *   removed on delete. The token stays valid until revoked in the control panel
 *
 * ## State Fields for Composition
 * - `state.id` - Token ID
 */
export class ApiToken extends MonkEntity<DOApiTokenDefinition, DOApiTokenState> {
    static readonly readiness = { period: 5, initialDelay: 1, attempts: 10 };

    protected getEntityName(): string { return "api-token"; }

    override create(): void {
        cli.output("Warning: digitalocean-database/api-token uses POST /v2/tokens, which is not in DigitalOcean's public API; it is unsupported");
        const tokenName = this.definition.name || `monk-do-token-${Date.now()}`;
        let data: any;
        try {
            data = request("POST", "/v2/tokens", { name: tokenName, type: "read_write" });
        } catch (e) {
            // A lost answer can't be recovered: DigitalOcean shows a token's
            // value only in the create's answer, and has no public endpoint to
            // list or revoke tokens. The token may exist; say which to revoke.
            if (isAmbiguous(e)) {
                cli.output(`Warning: the answer to POST /v2/tokens was lost; a token named ${tokenName} may have been made. ` +
                    "Revoke it in the DigitalOcean control panel (API > Tokens)");
            }
            // A garbled answer carries its body, which may be the token.
            if (httpFailure(e)?.kind === "malformed") throw new Error("DigitalOcean POST /v2/tokens answered with something that is not JSON");
            throw e;
        }
        // What the endpoint answers isn't documented: the token alone, or
        // under token or access_token. An answer without one is never
        // quoted, as it may hold the token in another form.
        const token = typeof data === "string" ? data : (data?.token || data?.access_token);
        if (!token || typeof token !== "string") {
            throw new Error("DigitalOcean POST /v2/tokens answered without a token");
        }
        secret.set(TOKEN_SECRET, token);
        this.state.secret_written = true;
        this.state.secret_sha256 = crypto.sha256(token);
        this.state.id = (typeof data === "object" && data?.id) ? String(data.id) : tokenName;
        this.state.token = undefined;
        this.state.existing = undefined;
        cli.output(`Created API token and stored it in secret ${TOKEN_SECRET}`);
    }

    override delete(): void {
        this.state.token = undefined;
        this.state.existing = undefined;
        if (!this.state.id) {
            cli.output("No API token id in state; nothing to delete.");
            return;
        }
        // There is no endpoint to revoke a token: it is revoked in the
        // DigitalOcean control panel. The secret is removed, when this
        // entity wrote it (state written by older versions doesn't say so).
        if (this.state.secret_written) {
            this.removeOwnSecret();
        } else {
            cli.output(`State doesn't say this entity wrote secret ${TOKEN_SECRET} (an older version made the token); left in place`);
        }
        cli.output(`The token ${this.state.id} is still valid on DigitalOcean: revoke it in the control panel (API > Tokens)`);
        this.state.id = undefined;
        this.state.secret_written = undefined;
        this.state.secret_sha256 = undefined;
    }

    /**
     * Removes do-api-token if it still holds this entity's token: another
     * instance may have written its own token there since, and its users
     * would lose it.
     */
    private removeOwnSecret(): void {
        let held: string | undefined;
        try {
            held = storedSecret(TOKEN_SECRET);
        } catch (e) {
            cli.output(`Secret ${TOKEN_SECRET} can't be read (${e instanceof Error ? e.message : String(e)}); left in place`);
            return;
        }
        if (held === undefined) return;
        if (this.state.secret_sha256 && crypto.sha256(held) !== this.state.secret_sha256) {
            cli.output(`Secret ${TOKEN_SECRET} holds another token now (another instance wrote it); left in place`);
            return;
        }
        removeSecret(TOKEN_SECRET);
        cli.output(`Removed secret ${TOKEN_SECRET}`);
    }

    override checkReadiness(): boolean {
        // Older versions kept the token itself here; it is only in the
        // secret now. Without this it stays until delete: there is no update.
        this.state.token = undefined;
        this.state.existing = undefined;
        return !!this.state.id && storedSecret(TOKEN_SECRET) !== undefined;
    }
}
