import { AWSCognitoEntity, isNotFound, isoDate, tieredCost, type AWSCognitoDefinition, type AWSCognitoState } from "./cognito-base.ts";
import { action } from "monkec/base";
import { ensureOwned, leaveAdopted } from "monkec/resilience";
import cli from "cli";
import secret from "secret";

// ownership: state-only. App clients carry no tags or free-text field, so a
// client with the definition's name found before the create is someone
// else's (refused unless adopt: true); only one this entity's state records,
// or one a create whose answer was lost made in the same step, is its own.

/**
 * Definition interface for AWS Cognito User Pool Client entity.
 * @interface UserPoolClientDefinition
 */
export interface UserPoolClientDefinition extends AWSCognitoDefinition {
    /** @description ID of the User Pool the client belongs to */
    user_pool_id: string;
    /** @description Name of the app client */
    client_name: string;
    /**
     * @description Whether Cognito generates a client secret (confidential client). Required for
     * client_credentials. Cannot be changed after creation. The secret is stored in the Monk secret
     * named by client_secret_ref, never in state.
     */
    generate_secret?: boolean;
    /**
     * @description Name of the Monk secret the generated client secret is written to
     * (default: <client_name>-client-secret)
     * @example "m2m-client-secret"
     */
    client_secret_ref?: string;
    /** @description Refresh token validity, in token_validity_units.RefreshToken (default days) */
    refresh_token_validity?: number;
    /** @description Access token validity, in token_validity_units.AccessToken (default hours) */
    access_token_validity?: number;
    /** @description ID token validity, in token_validity_units.IdToken (default hours) */
    id_token_validity?: number;
    /** @description Units of the token validities */
    token_validity_units?: {
        AccessToken?: 'seconds' | 'minutes' | 'hours' | 'days';
        IdToken?: 'seconds' | 'minutes' | 'hours' | 'days';
        RefreshToken?: 'seconds' | 'minutes' | 'hours' | 'days';
    };
    /**
     * @description Authentication flows, e.g. ALLOW_USER_SRP_AUTH, ALLOW_REFRESH_TOKEN_AUTH
     */
    explicit_auth_flows?: string[];
    /** @description User attributes the client can read */
    read_attributes?: string[];
    /** @description User attributes the client can write */
    write_attributes?: string[];
    /** @description Identity providers the client can use, e.g. COGNITO, Google */
    supported_identity_providers?: string[];
    /** @description Allowed redirect URLs after sign-in */
    callback_urls?: string[];
    /** @description Allowed redirect URLs after sign-out */
    logout_urls?: string[];
    /** @description Default redirect URI; must be one of callback_urls */
    default_redirect_uri?: string;
    /**
     * @description OAuth flows: code, implicit, or client_credentials (machine-to-machine;
     * cannot be combined with the others and needs generate_secret)
     */
    allowed_oauth_flows?: string[];
    /**
     * @description OAuth scopes: openid, email, phone, profile, aws.cognito.signin.user.admin,
     * or a resource server's custom scopes as <identifier>/<scope_name>, e.g. api/read
     */
    allowed_oauth_scopes?: string[];
    /**
     * @description Whether the client may use the OAuth flows; defaults to true when
     * allowed_oauth_flows is set
     */
    allowed_oauth_flows_user_pool_client?: boolean;
    /** @description Amazon Pinpoint analytics configuration */
    analytics_configuration?: {
        ApplicationId?: string;
        ApplicationArn?: string;
        RoleArn?: string;
        ExternalId?: string;
        UserDataShared?: boolean;
    };
    /** @description Whether sign-in errors hide whether a user exists */
    prevent_user_existence_errors?: 'LEGACY' | 'ENABLED';
    /** @description Whether refresh tokens can be revoked */
    enable_token_revocation?: boolean;
    /** @description Whether additional user context data is propagated */
    enable_propagate_additional_user_context_data?: boolean;
    /** @description Authentication session validity in minutes (3-15) */
    auth_session_validity?: number;
    /**
     * @description Expected successful client_credentials token requests a month, for the cost
     * actions of machine-to-machine clients
     */
    estimated_monthly_token_requests?: number;
    /**
     * @description Use a client of this name in the pool that someone else made, as it is: Monk never changes or deletes it (its secret is still written to client_secret_ref). Without it, such a client is refused
     */
    adopt?: boolean;
}

/**
 * State interface for AWS Cognito User Pool Client entity.
 * @interface UserPoolClientState
 */
export interface UserPoolClientState extends AWSCognitoState {
    /** @description App client ID */
    client_id?: string;
    /** @description User Pool the client belongs to */
    user_pool_id?: string;
    /** @description Name of the Monk secret holding the client secret; unset for clients without a secret */
    client_secret_ref?: string;
    /** @description Creation timestamp */
    creation_date?: string;
    /** @description Last modification timestamp */
    last_modified_date?: string;
}

/**
 * @description AWS Cognito User Pool Client entity.
 * Creates and manages app clients for Cognito User Pools: public web/mobile clients,
 * and confidential machine-to-machine clients using client_credentials.
 *
 * ## Secrets
 * - Reads: none (authenticated via AWS provider)
 * - Writes: the generated client secret (when `generate_secret` is true) to the Monk secret
 *   named by `client_secret_ref` (default `<client_name>-client-secret`)
 *
 * ## State Fields for Composition
 * - `state.client_id` - App client ID for SDK configuration
 * - `state.client_secret_ref` - Name of the Monk secret holding the client secret (if any)
 *
 * A client with the same name in the pool that this entity didn't make is refused, unless
 * the definition sets adopt: true; an adopted client is used as it is: neither changed nor
 * deleted by this entity (its secret is still written to client_secret_ref), and costs 0.
 *
 * ## Composing with Other Entities
 * Works with:
 * - `aws-cognito/user-pool` - The parent user pool
 * - `aws-cognito/resource-server` - Custom scopes for allowed_oauth_scopes
 * - `aws-cognito/user-pool-domain` - Hosted UI / token endpoint for OAuth flows
 */
export class UserPoolClient extends AWSCognitoEntity<UserPoolClientDefinition, UserPoolClientState> {
    /** The User Pool the client is in: as created, else as defined. */
    private getUserPoolId(): string {
        return this.state.user_pool_id || this.definition.user_pool_id;
    }

    private getClientName(): string {
        return this.definition.client_name;
    }

    private getClientId(): string {
        if (!this.state.client_id) {
            throw new Error(`User Pool Client ID not found in state for client: ${this.getClientName()}`);
        }
        return this.state.client_id;
    }

    /** The Monk secret the client secret goes to. */
    private secretRef(): string {
        return this.definition.client_secret_ref || `${this.getClientName().replace(/[^A-Za-z0-9_.-]+/g, "-")}-client-secret`;
    }

    /** Describes a client; null when it does not exist. */
    private describeClient(userPoolId: string, clientId: string): Record<string, unknown> | null {
        try {
            const response = this.makeCognitoIdpRequest("DescribeUserPoolClient", { UserPoolId: userPoolId, ClientId: clientId });
            return (response.UserPoolClient as Record<string, unknown> | undefined) ?? null;
        } catch (error) {
            if (isNotFound(error)) return null;
            throw error;
        }
    }

    /** Finds a client by name in a pool, following pages; null when there is none. */
    private findClientByName(userPoolId: string, clientName: string): Record<string, unknown> | null {
        let nextToken: string | undefined = undefined;
        do {
            const body: Record<string, unknown> = { UserPoolId: userPoolId, MaxResults: 60 };
            if (nextToken) body.NextToken = nextToken;
            const response = this.makeCognitoIdpRequest("ListUserPoolClients", body) as { UserPoolClients?: { ClientName?: string; ClientId?: string }[]; NextToken?: string };
            for (const c of response.UserPoolClients ?? []) {
                if (c.ClientName === clientName && c.ClientId) {
                    const found = this.describeClient(userPoolId, c.ClientId);
                    if (found) return found;
                }
            }
            nextToken = response.NextToken;
        } while (nextToken);
        return null;
    }

    /** Checks the OAuth settings AWS would refuse, before anything is sent. */
    private validate(): void {
        const flows = this.definition.allowed_oauth_flows ?? [];
        if (flows.indexOf("client_credentials") >= 0) {
            if (flows.length > 1) throw new Error("allowed_oauth_flows: client_credentials cannot be combined with code or implicit");
            if (this.definition.generate_secret !== true) throw new Error("allowed_oauth_flows: client_credentials needs generate_secret: true");
            if ((this.definition.allowed_oauth_scopes ?? []).length === 0) throw new Error("allowed_oauth_flows: client_credentials needs allowed_oauth_scopes, e.g. a resource server's <identifier>/<scope>");
        }
        if (flows.length > 0 && this.definition.allowed_oauth_flows_user_pool_client === false) {
            throw new Error("allowed_oauth_flows needs allowed_oauth_flows_user_pool_client: true");
        }
    }

    /** The settings shared by CreateUserPoolClient and UpdateUserPoolClient. */
    private buildClientParams(): Record<string, unknown> {
        const d = this.definition;
        const params: Record<string, unknown> = { ClientName: this.getClientName() };

        if (d.refresh_token_validity !== undefined) params.RefreshTokenValidity = d.refresh_token_validity;
        if (d.access_token_validity !== undefined) params.AccessTokenValidity = d.access_token_validity;
        if (d.id_token_validity !== undefined) params.IdTokenValidity = d.id_token_validity;
        if (d.token_validity_units) params.TokenValidityUnits = d.token_validity_units;
        if (d.explicit_auth_flows && d.explicit_auth_flows.length > 0) params.ExplicitAuthFlows = d.explicit_auth_flows;
        if (d.read_attributes && d.read_attributes.length > 0) params.ReadAttributes = d.read_attributes;
        if (d.write_attributes && d.write_attributes.length > 0) params.WriteAttributes = d.write_attributes;
        if (d.supported_identity_providers && d.supported_identity_providers.length > 0) params.SupportedIdentityProviders = d.supported_identity_providers;
        if (d.callback_urls && d.callback_urls.length > 0) params.CallbackURLs = d.callback_urls;
        if (d.logout_urls && d.logout_urls.length > 0) params.LogoutURLs = d.logout_urls;
        if (d.default_redirect_uri) params.DefaultRedirectURI = d.default_redirect_uri;
        if (d.allowed_oauth_flows && d.allowed_oauth_flows.length > 0) {
            params.AllowedOAuthFlows = d.allowed_oauth_flows;
            params.AllowedOAuthFlowsUserPoolClient = d.allowed_oauth_flows_user_pool_client !== false;
        } else if (d.allowed_oauth_flows_user_pool_client !== undefined) {
            params.AllowedOAuthFlowsUserPoolClient = d.allowed_oauth_flows_user_pool_client;
        }
        if (d.allowed_oauth_scopes && d.allowed_oauth_scopes.length > 0) params.AllowedOAuthScopes = d.allowed_oauth_scopes;
        if (d.analytics_configuration) params.AnalyticsConfiguration = d.analytics_configuration;
        if (d.prevent_user_existence_errors) params.PreventUserExistenceErrors = d.prevent_user_existence_errors;
        if (d.enable_token_revocation !== undefined) params.EnableTokenRevocation = d.enable_token_revocation;
        if (d.enable_propagate_additional_user_context_data !== undefined) params.EnablePropagateAdditionalUserContextData = d.enable_propagate_additional_user_context_data;
        if (d.auth_session_validity !== undefined) params.AuthSessionValidity = d.auth_session_validity;

        return params;
    }

    /**
     * Records a client in state, and writes its secret, if it has one, to
     * the Monk secret. The secret itself is never kept in state.
     */
    private recordClient(client: Record<string, unknown>, existing: boolean): void {
        this.state.existing = existing;
        this.state.client_id = client.ClientId as string;
        this.state.user_pool_id = (client.UserPoolId as string | undefined) || this.definition.user_pool_id;
        this.state.creation_date = isoDate(client.CreationDate);
        this.state.last_modified_date = isoDate(client.LastModifiedDate);
        const clientSecret = client.ClientSecret;
        if (typeof clientSecret === "string" && clientSecret) {
            const ref = this.secretRef();
            secret.set(ref, clientSecret);
            this.state.client_secret_ref = ref;
        } else {
            this.state.client_secret_ref = undefined;
        }
    }

    override create(): void {
        const userPoolId = this.definition.user_pool_id;
        const clientName = this.getClientName();
        if (!userPoolId) throw new Error("user_pool_id is required");
        if (!clientName) throw new Error("client_name is required");
        this.validate();

        const params: Record<string, unknown> = { UserPoolId: userPoolId, ...this.buildClientParams() };
        if (this.definition.generate_secret !== undefined) params.GenerateSecret = this.definition.generate_secret;

        const { resource, existing } = ensureOwned<Record<string, unknown>>({
            what: `User Pool Client ${clientName}`,
            find: () => this.findClientByName(userPoolId, clientName),
            owner: this.path,
            adopt: this.definition.adopt,
            ownedBefore: !!this.state.client_id && !this.state.existing,
            create: () => {
                const response = this.makeCognitoIdpRequest("CreateUserPoolClient", params);
                const client = response.UserPoolClient as Record<string, unknown> | undefined;
                if (!client || !client.ClientId) throw new Error(`CreateUserPoolClient for ${clientName} answered without a UserPoolClient`);
                return client;
            },
        });
        this.recordClient(resource, existing);
        cli.output(existing
            ? `User Pool Client ${clientName} (${this.state.client_id}) adopted as it is`
            : `User Pool Client ${clientName} created: ${this.state.client_id}`);
        if (this.state.client_secret_ref) cli.output(`Client secret stored in secret ${this.state.client_secret_ref}`);
    }

    override update(): void {
        if (leaveAdopted(this.state.existing, `User Pool Client ${this.getClientName()}`, "update")) return;
        if (!this.state.client_id) {
            this.create();
            return;
        }
        if (this.definition.user_pool_id && this.definition.user_pool_id !== this.state.user_pool_id) {
            throw new Error(`A client cannot move to another user pool (it is in ${this.state.user_pool_id}); delete and recreate the entity instead`);
        }
        const hasSecret = !!this.state.client_secret_ref;
        if ((this.definition.generate_secret === true) !== hasSecret) {
            throw new Error(`generate_secret cannot be changed after the client is created (the client ${hasSecret ? "has" : "has no"} secret); delete and recreate the entity instead`);
        }
        this.validate();

        const params: Record<string, unknown> = { UserPoolId: this.state.user_pool_id, ClientId: this.state.client_id, ...this.buildClientParams() };
        try {
            this.makeCognitoIdpRequest("UpdateUserPoolClient", params);
        } catch (error) {
            if (isNotFound(error)) throw new Error(`User Pool Client ${this.state.client_id} no longer exists`);
            throw error;
        }
        const current = this.describeClient(this.state.user_pool_id!, this.state.client_id);
        if (current) this.recordClient(current, false);
        cli.output(`User Pool Client ${this.getClientName()} updated`);
    }

    override delete(): void {
        const clientId = this.state.client_id;
        if (!clientId) return;
        const clientName = this.getClientName();

        if (!leaveAdopted(this.state.existing, `User Pool Client ${clientName}`, "delete")) {
            try {
                this.makeCognitoIdpRequest("DeleteUserPoolClient", { UserPoolId: this.getUserPoolId(), ClientId: clientId });
                cli.output(`User Pool Client ${clientName} deleted`);
            } catch (error) {
                if (!isNotFound(error)) throw error;
                cli.output(`User Pool Client ${clientName} already gone`);
            }
            if (this.state.client_secret_ref) {
                try {
                    secret.remove(this.state.client_secret_ref);
                } catch (_e) {
                    // already removed
                }
            }
        }

        this.state.client_id = undefined;
        this.state.client_secret_ref = undefined;
        this.state.creation_date = undefined;
        this.state.last_modified_date = undefined;
    }

    override checkReadiness(): boolean {
        const clientId = this.state.client_id;
        if (!clientId) return false;
        const client = this.describeClient(this.getUserPoolId(), clientId);
        if (!client) return false;
        // Writes the secret again if it was removed from Monk.
        if (this.state.client_secret_ref && typeof client.ClientSecret === "string") {
            let stored = "";
            try {
                stored = secret.get(this.state.client_secret_ref) || "";
            } catch (_e) {
                stored = "";
            }
            if (stored !== client.ClientSecret) secret.set(this.state.client_secret_ref, client.ClientSecret);
        }
        return true;
    }

    checkLiveness(): boolean { return this.checkReadiness(); }

    

    /** Whether the client is a machine-to-machine (client_credentials) client, the only billed kind. */
    private isMachineToMachine(): boolean {
        return (this.definition.allowed_oauth_flows ?? []).indexOf("client_credentials") >= 0;
    }

    /** The monthly cost of the client's token requests, with the prices' source. */
    private estimateMonthlyCost(): { requests: number; amount: number; source: string } {
        const requests = this.definition.estimated_monthly_token_requests ?? 0;
        const prices = this.priceTiers("CognitoUserPoolsM2MTokenOp", { duration: "Full" });
        return { requests, amount: tieredCost(requests, prices.tiers), source: prices.source };
    }

    @action("get-cost-estimate")
    getCostEstimate(): void {
        cli.output(`Cost estimate for Cognito User Pool Client ${this.getClientName()}${this.state.client_id ? ` (${this.state.client_id})` : ""}`);
        cli.output("=".repeat(60));
        if (this.state.existing) {
            cli.output("The client was adopted (adopt: true): someone else made it and pays for it, so this entity's cost is $0.00 per month");
            return;
        }
        if (!this.isMachineToMachine()) {
            cli.output("App clients cost nothing of their own; users who sign in through them are billed as MAUs on the user pool.");
            cli.output("ESTIMATED MONTHLY COST: $0.00");
            return;
        }
        const c = this.estimateMonthlyCost();
        cli.output(`Region: ${this.region}`);
        cli.output("Machine-to-machine client (client_credentials): no charge per client; each successful token request is billed.");
        cli.output(`Token requests a month: ${c.requests.toLocaleString()} (from estimated_monthly_token_requests${this.definition.estimated_monthly_token_requests === undefined ? ", not set" : ""}; no usage metric is read)`);
        cli.output(`Prices: ${c.source}`);
        cli.output("=".repeat(60));
        cli.output(`ESTIMATED MONTHLY COST: $${c.amount.toFixed(2)}`);
        cli.output("=".repeat(60));
        cli.output("Notes:");
        cli.output("- Token requests have no free tier; volume discounts above 250,000 and 5,000,000 requests apply per account, not per client.");
        cli.output("- Cache access tokens until they expire: each new token is a billed request.");
    }

    @action("costs")
    costs(): void {
        const result = (amount: string, error?: string) => cli.output(JSON.stringify({
            type: "aws-cognito-user-pool-client",
            costs: { month: error ? { amount, currency: "USD", error } : { amount, currency: "USD" } },
        }));
        if (!this.state.client_id || !this.isMachineToMachine() || this.state.existing) {
            result("0");
            return;
        }
        try {
            result(this.estimateMonthlyCost().amount.toFixed(2));
        } catch (error) {
            result("0", (error as Error).message);
        }
    }

    /**
     * Get comprehensive User Pool Client information
     */
    @action("get-client-info")
    getClientInfo(): void {
        const userPoolId = this.getUserPoolId();
        const clientId = this.getClientId();
        
        try {
            if (!this.state.client_id) {
                cli.output(`User Pool Client ${clientId} not found in entity state`);
                throw new Error(`User Pool Client ${clientId} not found`);
            }

            const response = this.makeCognitoIdpRequest('DescribeUserPoolClient', {
                UserPoolId: userPoolId,
                ClientId: clientId
            });

            if (!response.UserPoolClient) {
                cli.output(`User Pool Client ${clientId} not found in AWS`);
                throw new Error(`User Pool Client ${clientId} not found`);
            }

            const client = response.UserPoolClient as Record<string, unknown>;
            
            cli.output("=== User Pool Client Information ===");
            cli.output(`Client Name: ${client.ClientName || 'N/A'}`);
            cli.output(`Client ID: ${client.ClientId || 'N/A'}`);
            cli.output(`User Pool ID: ${client.UserPoolId || 'N/A'}`);
            cli.output(`Has Secret: ${client.ClientSecret ? 'Yes' : 'No'}`);
            cli.output(`Creation Date: ${isoDate(client.CreationDate) || 'N/A'}`);
            cli.output(`Last Modified: ${isoDate(client.LastModifiedDate) || 'N/A'}`);
            
            if (client.ExplicitAuthFlows && Array.isArray(client.ExplicitAuthFlows)) {
                cli.output(`Auth Flows: ${client.ExplicitAuthFlows.join(', ')}`);
            }
            
            if (client.AllowedOAuthFlows && Array.isArray(client.AllowedOAuthFlows)) {
                cli.output(`OAuth Flows: ${client.AllowedOAuthFlows.join(', ')}`);
            }
            
            if (client.AllowedOAuthScopes && Array.isArray(client.AllowedOAuthScopes)) {
                cli.output(`OAuth Scopes: ${client.AllowedOAuthScopes.join(', ')}`);
            }
            
            if (client.CallbackURLs && Array.isArray(client.CallbackURLs)) {
                cli.output(`Callback URLs: ${client.CallbackURLs.join(', ')}`);
            }

            cli.output(`Token Validities:`);
            const tokenUnits = client.TokenValidityUnits as Record<string, string> || {};
            cli.output(`  - Access Token: ${client.AccessTokenValidity || 'Default'} ${tokenUnits.AccessToken || 'hours'}`);
            cli.output(`  - ID Token: ${client.IdTokenValidity || 'Default'} ${tokenUnits.IdToken || 'hours'}`);
            cli.output(`  - Refresh Token: ${client.RefreshTokenValidity || 'Default'} ${tokenUnits.RefreshToken || 'days'}`);

        } catch (error) {
            const errorMsg = `Failed to get User Pool Client info: ${error instanceof Error ? error.message : 'Unknown error'}`;
            cli.output(errorMsg);
            throw new Error(errorMsg);
        }
    }

    /**
     * Get OAuth/OIDC configuration information
     */
    @action("get-oauth-config")
    getOAuthConfig(): void {
        const userPoolId = this.getUserPoolId();
        const clientId = this.getClientId();
        
        try {
            if (!this.state.client_id) {
                cli.output(`User Pool Client ${clientId} not found in entity state`);
                throw new Error(`User Pool Client ${clientId} not found`);
            }

            const response = this.makeCognitoIdpRequest('DescribeUserPoolClient', {
                UserPoolId: userPoolId,
                ClientId: clientId
            });

            if (!response.UserPoolClient) {
                cli.output(`User Pool Client ${clientId} not found in AWS`);
                throw new Error(`User Pool Client ${clientId} not found`);
            }

            const client = response.UserPoolClient as Record<string, unknown>;
            
            cli.output("=== OAuth/OIDC Configuration ===");
            cli.output(`Client ID: ${client.ClientId}`);
            
            if (client.AllowedOAuthFlows && Array.isArray(client.AllowedOAuthFlows)) {
                cli.output(`Allowed OAuth Flows: ${client.AllowedOAuthFlows.join(', ')}`);
            } else {
                cli.output(`Allowed OAuth Flows: None configured`);
            }
            
            if (client.AllowedOAuthScopes && Array.isArray(client.AllowedOAuthScopes)) {
                cli.output(`Allowed OAuth Scopes: ${client.AllowedOAuthScopes.join(', ')}`);
            } else {
                cli.output(`Allowed OAuth Scopes: None configured`);
            }
            
            if (client.CallbackURLs && Array.isArray(client.CallbackURLs)) {
                cli.output(`Callback URLs:`);
                client.CallbackURLs.forEach((url: unknown) => {
                    cli.output(`  - ${url}`);
                });
            } else {
                cli.output(`Callback URLs: None configured`);
            }
            
            if (client.LogoutURLs && Array.isArray(client.LogoutURLs)) {
                cli.output(`Logout URLs:`);
                client.LogoutURLs.forEach((url: unknown) => {
                    cli.output(`  - ${url}`);
                });
            } else {
                cli.output(`Logout URLs: None configured`);
            }

            if (client.DefaultRedirectURI) {
                cli.output(`Default Redirect URI: ${client.DefaultRedirectURI}`);
            }

            cli.output(`OAuth Flows Enabled: ${client.AllowedOAuthFlowsUserPoolClient ? 'Yes' : 'No'}`);

        } catch (error) {
            const errorMsg = `Failed to get OAuth config: ${error instanceof Error ? error.message : 'Unknown error'}`;
            cli.output(errorMsg);
            throw new Error(errorMsg);
        }
    }

    /**
     * Test authentication with the User Pool Client
     */
    @action("test-auth-config")
    testAuthConfig(): void {
        const userPoolId = this.getUserPoolId();
        const clientId = this.getClientId();
        
        try {
            if (!this.state.client_id) {
                cli.output(`User Pool Client ${clientId} not found in entity state`);
                throw new Error(`User Pool Client ${clientId} not found`);
            }

            const response = this.makeCognitoIdpRequest('DescribeUserPoolClient', {
                UserPoolId: userPoolId,
                ClientId: clientId
            });

            if (!response.UserPoolClient) {
                cli.output(`User Pool Client ${clientId} not found in AWS`);
                throw new Error(`User Pool Client ${clientId} not found`);
            }

            const client = response.UserPoolClient as Record<string, unknown>;
            
            cli.output("=== Authentication Configuration Test ===");
            cli.output(`Client ID: ${client.ClientId}`);
            cli.output(`User Pool ID: ${userPoolId}`);
            
            // Check authentication flows
            if (client.ExplicitAuthFlows && Array.isArray(client.ExplicitAuthFlows)) {
                cli.output(`✅ Authentication Flows Configured: ${client.ExplicitAuthFlows.join(', ')}`);
                
                const hasUserSrp = client.ExplicitAuthFlows.includes('ALLOW_USER_SRP_AUTH');
                const hasUserPassword = client.ExplicitAuthFlows.includes('ALLOW_USER_PASSWORD_AUTH');
                const hasRefreshToken = client.ExplicitAuthFlows.includes('ALLOW_REFRESH_TOKEN_AUTH');
                
                cli.output(`Authentication Flow Support:`);
                cli.output(`  - SRP Authentication: ${hasUserSrp ? '✅ Enabled' : '❌ Disabled'}`);
                cli.output(`  - Password Authentication: ${hasUserPassword ? '✅ Enabled' : '❌ Disabled'}`);
                cli.output(`  - Refresh Token: ${hasRefreshToken ? '✅ Enabled' : '❌ Disabled'}`);
            } else {
                cli.output(`❌ No authentication flows configured`);
            }
            
            // Check OAuth configuration
            const hasOAuthFlows = client.AllowedOAuthFlows && Array.isArray(client.AllowedOAuthFlows) && client.AllowedOAuthFlows.length > 0;
            const hasCallbackUrls = client.CallbackURLs && Array.isArray(client.CallbackURLs) && client.CallbackURLs.length > 0;
            
            cli.output(`OAuth Configuration:`);
            cli.output(`  - OAuth Flows: ${hasOAuthFlows ? '✅ Configured' : '❌ Not configured'}`);
            cli.output(`  - Callback URLs: ${hasCallbackUrls ? '✅ Configured' : '❌ Not configured'}`);
            cli.output(`  - OAuth Client Enabled: ${client.AllowedOAuthFlowsUserPoolClient ? '✅ Yes' : '❌ No'}`);
            
            // Token validity
            cli.output(`Token Configuration:`);
            const tokenUnits2 = client.TokenValidityUnits as Record<string, string> || {};
            cli.output(`  - Access Token Validity: ${client.AccessTokenValidity || 'Default (1 hour)'} ${tokenUnits2.AccessToken || 'hours'}`);
            cli.output(`  - ID Token Validity: ${client.IdTokenValidity || 'Default (1 hour)'} ${tokenUnits2.IdToken || 'hours'}`);
            cli.output(`  - Refresh Token Validity: ${client.RefreshTokenValidity || 'Default (30 days)'} ${tokenUnits2.RefreshToken || 'days'}`);
            
            // Security features
            cli.output(`Security Features:`);
            cli.output(`  - Client Secret: ${client.ClientSecret ? '✅ Configured' : '❌ Public client'}`);
            cli.output(`  - Prevent User Existence Errors: ${client.PreventUserExistenceErrors || 'LEGACY'}`);
            cli.output(`  - Token Revocation: ${client.EnableTokenRevocation !== false ? '✅ Enabled' : '❌ Disabled'}`);

        } catch (error) {
            const errorMsg = `Failed to test auth config: ${error instanceof Error ? error.message : 'Unknown error'}`;
            cli.output(errorMsg);
            throw new Error(errorMsg);
        }
    }
}
