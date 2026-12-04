import { MonkEntity } from "monkec/base";
import secret from "secret";
import cli from "cli";
import { httpFailure } from "monkec/resilience";
import { request, storedSecret } from "monkec/digitalocean";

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
}

/**
 * @description DigitalOcean API Token entity (legacy, unsupported).
 * Asks DigitalOcean for an API token with POST /v2/tokens, which is not
 * part of DigitalOcean's public API: it may fail or stop working at any
 * time. Make tokens in the DigitalOcean control panel instead.
 *
 * ## Secrets
 * - Writes: the token, to the `do-api-token` secret (never to state)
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
        // DigitalOcean control panel.
        cli.output("API token cleanup: tokens can be revoked through DigitalOcean web interface");
        this.state.id = undefined;
        cli.output(`API token state cleared`);
    }

    override checkReadiness(): boolean {
        return !!this.state.id && storedSecret(TOKEN_SECRET) !== undefined;
    }
}
