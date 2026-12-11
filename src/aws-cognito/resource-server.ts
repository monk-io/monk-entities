import { action } from "monkec/base";
import { ensureOwned, leaveAdopted } from "monkec/resilience";
import cli from "cli";
import { AWSCognitoEntity, isNotFound, type AWSCognitoDefinition, type AWSCognitoState } from "./cognito-base.ts";

/**
 * A custom OAuth scope of a resource server.
 * @interface ResourceServerScope
 */
export interface ResourceServerScope {
    /**
     * @description Name of the scope; clients ask for it as <identifier>/<scope_name>
     * @example "read"
     */
    scope_name: string;
    /**
     * @description What the scope grants
     * @example "Read access to the API"
     */
    scope_description: string;
}

/**
 * Definition interface for AWS Cognito Resource Server entity.
 * @interface ResourceServerDefinition
 */
export interface ResourceServerDefinition extends AWSCognitoDefinition {
    /**
     * @description ID of the User Pool the resource server belongs to
     */
    user_pool_id: string;

    /**
     * @description Unique identifier of the resource server, used as the prefix of its scopes
     * (often the API's URL). Cannot be changed after creation.
     * @example "api"
     */
    identifier: string;

    /**
     * @description Friendly name of the resource server
     * @example "Orders API"
     */
    name: string;

    /**
     * @description Custom scopes the resource server defines (at most 100)
     */
    scopes?: ResourceServerScope[];

    /**
     * @description Use a resource server with this identifier that someone else made, as it is: Monk never changes or deletes it. Without it, such a resource server is refused
     */
    adopt?: boolean;
}

// ownership: state-only. Resource servers carry no tags, and their name is
// the definition's, so one with the definition's identifier found before the
// create is someone else's (refused unless adopt: true); only one this
// entity's state records, or one a create whose answer was lost made in the
// same step, is its own.

/**
 * State interface for AWS Cognito Resource Server entity.
 * @interface ResourceServerState
 */
export interface ResourceServerState extends AWSCognitoState {
    /** @description ID of the User Pool the resource server belongs to */
    user_pool_id?: string;
    /** @description Identifier of the resource server */
    identifier?: string;
    /** @description Name of the resource server */
    name?: string;
    /** @description Full scope names clients ask for, <identifier>/<scope_name> */
    scope_identifiers?: string[];
}

interface ResourceServerResponse {
    UserPoolId?: string;
    Identifier?: string;
    Name?: string;
    Scopes?: { ScopeName?: string; ScopeDescription?: string }[];
}

/**
 * @description AWS Cognito Resource Server entity.
 * Defines an OAuth 2.0 resource server and its custom scopes in a User Pool,
 * e.g. for machine-to-machine clients using the client_credentials flow.
 *
 * ## Secrets
 * - Reads: none (authenticated via AWS provider)
 * - Writes: none
 *
 * ## State Fields for Composition
 * - `state.identifier` - Resource server identifier (scope prefix)
 * - `state.scope_identifiers` - Full scope names, e.g. `api/read`, for a client's allowed_oauth_scopes
 *
 * A resource server with the same identifier that this entity didn't make is refused,
 * unless the definition sets adopt: true; an adopted one is used as it is: neither
 * changed nor deleted by this entity.
 *
 * ## Composing with Other Entities
 * Works with:
 * - `aws-cognito/user-pool` - The parent user pool
 * - `aws-cognito/user-pool-client` - Clients allowed to request the scopes
 */
export class ResourceServer extends AWSCognitoEntity<ResourceServerDefinition, ResourceServerState> {

    private scopesParam(): { ScopeName: string; ScopeDescription: string }[] {
        const scopes = this.definition.scopes ?? [];
        if (scopes.length > 100) throw new Error("A resource server can have at most 100 scopes");
        const seen: Record<string, boolean> = {};
        return scopes.map((s) => {
            if (!s.scope_name) throw new Error("Every scope needs a scope_name");
            if (seen[s.scope_name]) throw new Error(`Scope ${s.scope_name} is listed twice`);
            seen[s.scope_name] = true;
            return { ScopeName: s.scope_name, ScopeDescription: s.scope_description || s.scope_name };
        });
    }

    private describe(userPoolId: string, identifier: string): ResourceServerResponse | null {
        try {
            const response = this.makeCognitoIdpRequest("DescribeResourceServer", { UserPoolId: userPoolId, Identifier: identifier });
            return (response.ResourceServer as ResourceServerResponse | undefined) ?? null;
        } catch (error) {
            if (isNotFound(error)) return null;
            throw error;
        }
    }

    private setState(server: ResourceServerResponse, existing: boolean): void {
        this.state.existing = existing;
        this.state.user_pool_id = server.UserPoolId ?? this.definition.user_pool_id;
        this.state.identifier = server.Identifier;
        this.state.name = server.Name;
        this.state.scope_identifiers = (server.Scopes ?? []).map((s) => `${server.Identifier}/${s.ScopeName}`);
    }

    override create(): void {
        const { user_pool_id: userPoolId, identifier, name } = this.definition;
        if (!userPoolId) throw new Error("user_pool_id is required");
        if (!identifier) throw new Error("identifier is required");
        if (!name) throw new Error("name is required");
        const scopes = this.scopesParam();

        const { resource, existing } = ensureOwned<ResourceServerResponse>({
            what: `resource server ${identifier}`,
            find: () => this.describe(userPoolId, identifier),
            owner: this.path,
            adopt: this.definition.adopt,
            ownedBefore: !!this.state.identifier && !this.state.existing,
            create: () => {
                const response = this.makeCognitoIdpRequest("CreateResourceServer", {
                    UserPoolId: userPoolId,
                    Identifier: identifier,
                    Name: name,
                    Scopes: scopes,
                });
                const server = response.ResourceServer as ResourceServerResponse | undefined;
                if (!server || !server.Identifier) throw new Error(`CreateResourceServer for ${identifier} answered without a ResourceServer`);
                return server;
            },
        });
        this.setState(resource, existing);
        cli.output(existing
            ? `Resource server ${identifier} in ${userPoolId} adopted as it is`
            : `Resource server ${identifier} created in ${userPoolId}`);
    }

    override update(): void {
        if (leaveAdopted(this.state.existing, `resource server ${this.state.identifier ?? this.definition.identifier}`, "update")) return;
        if (!this.state.identifier) {
            this.create();
            return;
        }
        if (this.definition.identifier !== this.state.identifier || this.definition.user_pool_id !== this.state.user_pool_id) {
            throw new Error(`A resource server's identifier and user pool cannot be changed (it is ${this.state.identifier} in ${this.state.user_pool_id}); delete and recreate the entity instead`);
        }
        const response = this.makeCognitoIdpRequest("UpdateResourceServer", {
            UserPoolId: this.state.user_pool_id,
            Identifier: this.state.identifier,
            Name: this.definition.name,
            Scopes: this.scopesParam(),
        });
        const server = response.ResourceServer as ResourceServerResponse | undefined;
        if (server && server.Identifier) {
            this.setState(server, false);
        } else {
            const current = this.describe(this.state.user_pool_id!, this.state.identifier);
            if (current) this.setState(current, false);
        }
        cli.output(`Resource server ${this.state.identifier} updated`);
    }

    override delete(): void {
        if (!this.state.identifier || !this.state.user_pool_id) return;
        if (!leaveAdopted(this.state.existing, `resource server ${this.state.identifier}`, "delete")) {
            try {
                this.makeCognitoIdpRequest("DeleteResourceServer", { UserPoolId: this.state.user_pool_id, Identifier: this.state.identifier });
                cli.output(`Resource server ${this.state.identifier} deleted`);
            } catch (error) {
                if (!isNotFound(error)) throw error;
                cli.output(`Resource server ${this.state.identifier} already gone`);
            }
        }
        this.state.identifier = undefined;
        this.state.name = undefined;
        this.state.scope_identifiers = undefined;
    }

    override checkReadiness(): boolean {
        if (!this.state.identifier || !this.state.user_pool_id) return false;
        const server = this.describe(this.state.user_pool_id, this.state.identifier);
        if (!server) return false;
        this.setState(server, this.state.existing ?? false);
        return true;
    }

    checkLiveness(): boolean { return this.checkReadiness(); }

    @action("get-resource-server")
    getResourceServer(): void {
        if (!this.state.identifier || !this.state.user_pool_id) throw new Error("Resource server not found in entity state");
        const server = this.describe(this.state.user_pool_id, this.state.identifier);
        if (!server) throw new Error(`Resource server ${this.state.identifier} not found in ${this.state.user_pool_id}`);
        cli.output("=== Resource Server ===");
        cli.output(`Identifier: ${server.Identifier}`);
        cli.output(`Name: ${server.Name}`);
        cli.output(`User Pool ID: ${server.UserPoolId}`);
        cli.output("Scopes:");
        for (const s of server.Scopes ?? []) cli.output(`  - ${server.Identifier}/${s.ScopeName}: ${s.ScopeDescription ?? ""}`);
    }
}
