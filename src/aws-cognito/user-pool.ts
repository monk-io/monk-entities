import { action, type Args } from "monkec/base";
import cli from "cli";
import secret from "secret";
import { ensureOwned, leaveAdopted, OWNER_TAG } from "monkec/resilience";
import { AWSCognitoEntity, cognitoErrorType, isNotFound, tieredCost, type AWSCognitoDefinition, type AWSCognitoState } from "./cognito-base.ts";

/** Pools created before this time (2024-11-23T00:00:00Z) keep Lite's legacy pricing. */
const LEGACY_PRICING_BEFORE = 1732320000;

interface UserPoolCostPart {
    name: string;
    units: number;
    free: number;
    billable: number;
    amount: number;
}

interface UserPoolCost {
    tier: string;
    legacy: boolean;
    mau: number;
    mauSource: string;
    federated: number;
    applyFree: boolean;
    parts: UserPoolCostPart[];
    total: number;
    source: string;
}

/**
 * A versioned Lambda trigger (pre token generation, custom senders).
 * @interface UserPoolLambdaVersionedTrigger
 */
export interface UserPoolLambdaVersionedTrigger {
    /** @description ARN of the Lambda function */
    lambda_arn: string;
    /**
     * @description Event version the function is sent: V1_0, V2_0 or V3_0 for pre token generation; V1_0 for custom senders
     * @example "V2_0"
     */
    lambda_version?: string;
}

/**
 * Lambda triggers of a User Pool, by Cognito trigger. Values are Lambda ARNs.
 * @interface UserPoolLambdaConfig
 */
export interface UserPoolLambdaConfig {
    /** @description Pre sign-up trigger (PreSignUp) */
    pre_sign_up?: string;
    /** @description Custom message trigger (CustomMessage), e.g. to customize verification and invitation messages */
    custom_message?: string;
    /** @description Post confirmation trigger (PostConfirmation) */
    post_confirmation?: string;
    /** @description Pre authentication trigger (PreAuthentication) */
    pre_authentication?: string;
    /** @description Post authentication trigger (PostAuthentication) */
    post_authentication?: string;
    /** @description Define auth challenge trigger (DefineAuthChallenge) */
    define_auth_challenge?: string;
    /** @description Create auth challenge trigger (CreateAuthChallenge) */
    create_auth_challenge?: string;
    /** @description Verify auth challenge response trigger (VerifyAuthChallengeResponse) */
    verify_auth_challenge_response?: string;
    /** @description Pre token generation trigger, V1_0 events (PreTokenGeneration); use pre_token_generation_config for V2_0/V3_0 */
    pre_token_generation?: string;
    /** @description Pre token generation trigger with an event version (PreTokenGenerationConfig) */
    pre_token_generation_config?: UserPoolLambdaVersionedTrigger;
    /** @description User migration trigger (UserMigration) */
    user_migration?: string;
    /** @description Custom SMS sender trigger (CustomSMSSender); requires kms_key_id */
    custom_sms_sender?: UserPoolLambdaVersionedTrigger;
    /** @description Custom email sender trigger (CustomEmailSender); requires kms_key_id */
    custom_email_sender?: UserPoolLambdaVersionedTrigger;
    /** @description ARN of the KMS key Cognito encrypts codes and passwords with for custom senders (KMSKeyID) */
    kms_key_id?: string;
}

/**
 * The Cognito LambdaConfig for a User Pool's lambda_config; empty when none.
 */
export function buildLambdaConfig(config: UserPoolLambdaConfig | undefined): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    if (!config) return out;
    const simple: [keyof UserPoolLambdaConfig, string][] = [
        ["pre_sign_up", "PreSignUp"],
        ["custom_message", "CustomMessage"],
        ["post_confirmation", "PostConfirmation"],
        ["pre_authentication", "PreAuthentication"],
        ["post_authentication", "PostAuthentication"],
        ["define_auth_challenge", "DefineAuthChallenge"],
        ["create_auth_challenge", "CreateAuthChallenge"],
        ["verify_auth_challenge_response", "VerifyAuthChallengeResponse"],
        ["pre_token_generation", "PreTokenGeneration"],
        ["user_migration", "UserMigration"],
        ["kms_key_id", "KMSKeyID"],
    ];
    for (const [key, name] of simple) {
        const v = config[key];
        if (typeof v === "string" && v) out[name] = v;
    }
    const versioned: [keyof UserPoolLambdaConfig, string][] = [
        ["pre_token_generation_config", "PreTokenGenerationConfig"],
        ["custom_sms_sender", "CustomSMSSender"],
        ["custom_email_sender", "CustomEmailSender"],
    ];
    for (const [key, name] of versioned) {
        const v = config[key] as UserPoolLambdaVersionedTrigger | undefined;
        if (v && v.lambda_arn) out[name] = { LambdaArn: v.lambda_arn, LambdaVersion: v.lambda_version || "V1_0" };
    }
    if ((out.CustomSMSSender || out.CustomEmailSender) && !out.KMSKeyID) {
        throw new Error("lambda_config.kms_key_id is required with custom_sms_sender or custom_email_sender");
    }
    return out;
}

/**
 * Definition interface for AWS Cognito User Pool entity.
 * Configures user pool properties including MFA, password policy, and email settings.
 * @interface UserPoolDefinition
 */
export interface UserPoolDefinition extends AWSCognitoDefinition {
    /**
     * @description Name of the User Pool
     * @example "my-app-users"
     */
    pool_name: string;

    /**
     * @description Multi-factor authentication configuration
     * @example "OPTIONAL"
     */
    mfa_configuration?: "OFF" | "ON" | "OPTIONAL";

    /**
     * @description Custom attributes for user profiles
     */
    schema?: Array<{
        Name: string;
        AttributeDataType: "String" | "Number" | "DateTime" | "Boolean";
        Required?: boolean;
        Mutable?: boolean;
        DeveloperOnlyAttribute?: boolean;
        StringAttributeConstraints?: {
            MinLength?: string;
            MaxLength?: string;
        };
        NumberAttributeConstraints?: {
            MinValue?: string;
            MaxValue?: string;
        };
    }>;

    /**
     * @description Password policy settings
     */
    password_policy?: {
        MinimumLength?: number;
        RequireUppercase?: boolean;
        RequireLowercase?: boolean;
        RequireNumbers?: boolean;
        RequireSymbols?: boolean;
        TemporaryPasswordValidityDays?: number;
    };

    /**
     * @description Admin create user configuration. UnusedAccountValidityDays applies only
     * without password_policy (whose TemporaryPasswordValidityDays supersedes it).
     */
    admin_create_user_config?: {
        AllowAdminCreateUserOnly?: boolean;
        UnusedAccountValidityDays?: number;
    };

    /**
     * @description Device configuration settings
     */
    device_configuration?: {
        ChallengeRequiredOnNewDevice?: boolean;
        DeviceOnlyRememberedOnUserPrompt?: boolean;
    };

    /**
     * @description Email configuration for user communications
     */
    email_configuration?: {
        EmailSendingAccount?: "COGNITO_DEFAULT" | "DEVELOPER";
        SourceArn?: string;
        ReplyToEmailAddress?: string;
        ConfigurationSet?: string;
        From?: string;
    };

    /**
     * @description SMS configuration for user communications
     */
    sms_configuration?: {
        SnsCallerArn: string;
        ExternalId?: string;
        SnsRegion?: string;
    };

    /**
     * @description Auto-verified attributes
     * @example ["email", "phone_number"]
     */
    auto_verified_attributes?: ("email" | "phone_number")[];

    /**
     * @description Alias attributes for sign-in
     * @example ["email", "phone_number"]
     */
    alias_attributes?: ("email" | "phone_number" | "preferred_username")[];

    /**
     * @description Username attributes for sign-in
     * @example ["email", "phone_number"]
     */
    username_attributes?: ("email" | "phone_number")[];

    /**
     * @description Custom verification message templates
     */
    verification_message_template?: {
        SmsMessage?: string;
        EmailMessage?: string;
        EmailSubject?: string;
        EmailMessageByLink?: string;
        EmailSubjectByLink?: string;
        DefaultEmailOption?: "CONFIRM_WITH_LINK" | "CONFIRM_WITH_CODE";
    };

    /**
     * @description Account recovery settings
     */
    account_recovery_setting?: {
        RecoveryMechanisms: Array<{
            Priority: 1 | 2;
            Name: "verified_email" | "verified_phone_number" | "admin_only";
        }>;
    };

    /**
     * @description Username configuration
     */
    username_configuration?: {
        CaseSensitive?: boolean;
    };

    /**
     * @description User pool add-ons
     */
    user_pool_add_ons?: {
        AdvancedSecurityMode?: "OFF" | "AUDIT" | "ENFORCED";
    };

    /**
     * @description User attribute update settings
     */
    user_attribute_update_settings?: {
        AttributesRequireVerificationBeforeUpdate?: ("email" | "phone_number")[];
    };

    /**
     * @description Lambda triggers invoked by the User Pool (Cognito LambdaConfig).
     * Each value is the ARN of a Lambda function. Cognito must also be allowed to invoke
     * each function: add a lambda:InvokeFunction permission for principal
     * cognito-idp.amazonaws.com with source_arn set to this pool's user_pool_arn
     * (see aws-lambda/permission). Removing a key removes the trigger.
     */
    lambda_config?: UserPoolLambdaConfig;

    /**
     * @description Expected monthly active users signing in directly or with social providers,
     * for the cost actions. Without it they assume every user in the pool is active (an upper bound).
     */
    estimated_monthly_active_users?: number;

    /**
     * @description Expected monthly active users signing in through SAML or OIDC identity providers,
     * for the cost actions (billed at the SAML/OIDC rate on the Lite tier)
     */
    estimated_monthly_federated_users?: number;

    /**
     * @description Whether the cost actions deduct Cognito's free tier (default true). The free tier
     * is per AWS account, not per pool: set false for all but one pool to avoid counting it twice.
     */
    apply_free_tier?: boolean;

    /**
     * @description Tags to apply to the User Pool (the monk.io/owner tag is added)
     * @example { "Environment": "production", "Team": "backend" }
     */
    tags?: Record<string, string>;

    /**
     * @description Use a User Pool of this name that someone else made, as it is: Monk never changes its settings or deletes it. Without it, such a pool is refused
     */
    adopt?: boolean;
}

/**
 * State interface for AWS Cognito User Pool entity.
 * Contains runtime information about the created user pool.
 * @interface UserPoolState
 */
export interface UserPoolState extends AWSCognitoState {
    /** @description User Pool ID assigned by AWS */
    user_pool_id?: string;
    /** @description User Pool ARN */
    user_pool_arn?: string;
    /** @description OIDC issuer URL of the User Pool, https://cognito-idp.<region>.amazonaws.com/<user_pool_id> */
    issuer_url?: string;
    /** @description JSON Web Key Set URL for verifying the pool's tokens */
    jwks_uri?: string;
    /** @description User Pool name */
    user_pool_name?: string;
    /** @description Current status of the User Pool */
    user_pool_status?: string;
    /** @description Creation timestamp */
    creation_date?: string;
    /** @description Last modification timestamp */
    last_modified_date?: string;
    /** @description Current MFA configuration */
    mfa_configuration?: string;
    /** @description Estimated number of users */
    estimated_number_of_users?: number;
}

/**
 * @description AWS Cognito User Pool entity.
 * Creates and manages Amazon Cognito User Pools for user authentication and management.
 * Supports MFA, password policies, custom attributes, and federated identity providers.
 * 
 * ## Secrets
 * - Reads: none (authenticated via AWS provider)
 * - Writes: none
 * 
 * ## State Fields for Composition
 * - `state.user_pool_id` - User Pool ID for SDK operations and client configuration
 * - `state.user_pool_arn` - User Pool ARN for IAM policies
 * - `state.user_pool_name` - User Pool display name
 * - `state.issuer_url` - OIDC issuer (https://cognito-idp.<region>.amazonaws.com/<pool id>) for JWT authorizers
 * - `state.jwks_uri` - JWKS URL for verifying tokens
 *
 * ## Lambda triggers
 * `lambda_config` sets the pool's triggers. Each function must also allow Cognito to invoke
 * it (lambda:InvokeFunction for principal cognito-idp.amazonaws.com, source ARN the pool's
 * `user_pool_arn`), e.g. with an `aws-lambda/permission` entity.
 *
 * A pool is created with the tag monk.io/owner naming this entity. A pool of the same name
 * without it is someone else's, and is refused unless the definition sets adopt: true; an
 * adopted pool is used as it is: neither changed nor deleted by this entity, and costs 0.
 * Actions on its users (create-user, set-user-password, list-users) still work on it.
 *
 * ## Composing with Other Entities
 * Works with:
 * - `aws-cognito/resource-server` - OAuth resource servers and custom scopes
 * - `aws-cognito/user-pool-client` - Create app clients for web/mobile applications
 * - `aws-cognito/user-pool-domain` - Configure hosted UI domain
 * - `aws-cognito/identity-provider` - Add social or SAML identity providers
 * - `aws-api-gateway/api-gateway` - Protect APIs with Cognito authorizers
 */
export class UserPool extends AWSCognitoEntity<UserPoolDefinition, UserPoolState> {

    protected getUserPoolName(): string {
        return this.definition.pool_name;
    }

    /**
     * The settings UpdateUserPool takes. UpdateUserPool resets every setting
     * it is not sent to its default, so create and update both send all of
     * them as the definition has them.
     */
    private buildMutableConfig(): Record<string, unknown> {
        const d = this.definition;
        const params: Record<string, unknown> = {};

        if (d.mfa_configuration) params.MfaConfiguration = d.mfa_configuration;

        if (d.password_policy) {
            params.Policies = {
                PasswordPolicy: {
                    MinimumLength: d.password_policy.MinimumLength || 8,
                    RequireUppercase: d.password_policy.RequireUppercase !== false,
                    RequireLowercase: d.password_policy.RequireLowercase !== false,
                    RequireNumbers: d.password_policy.RequireNumbers !== false,
                    RequireSymbols: d.password_policy.RequireSymbols || false,
                    TemporaryPasswordValidityDays: d.password_policy.TemporaryPasswordValidityDays || 7,
                },
            };
        }

        if (d.admin_create_user_config) {
            const adminConfig: Record<string, unknown> = {
                AllowAdminCreateUserOnly: d.admin_create_user_config.AllowAdminCreateUserOnly || false,
            };
            // UnusedAccountValidityDays is superseded by the password policy's
            // TemporaryPasswordValidityDays; AWS refuses both together.
            const unused = d.admin_create_user_config.UnusedAccountValidityDays;
            if (unused !== undefined && !d.password_policy) adminConfig.UnusedAccountValidityDays = unused;
            params.AdminCreateUserConfig = adminConfig;
        }

        if (d.device_configuration) {
            params.DeviceConfiguration = {
                ChallengeRequiredOnNewDevice: d.device_configuration.ChallengeRequiredOnNewDevice || false,
                DeviceOnlyRememberedOnUserPrompt: d.device_configuration.DeviceOnlyRememberedOnUserPrompt || false,
            };
        }

        if (d.email_configuration) {
            const emailConfig: Record<string, unknown> = {
                EmailSendingAccount: d.email_configuration.EmailSendingAccount || "COGNITO_DEFAULT",
            };
            if (d.email_configuration.SourceArn) emailConfig.SourceArn = d.email_configuration.SourceArn;
            if (d.email_configuration.ReplyToEmailAddress) emailConfig.ReplyToEmailAddress = d.email_configuration.ReplyToEmailAddress;
            if (d.email_configuration.ConfigurationSet) emailConfig.ConfigurationSet = d.email_configuration.ConfigurationSet;
            if (d.email_configuration.From) emailConfig.From = d.email_configuration.From;
            params.EmailConfiguration = emailConfig;
        }

        if (d.sms_configuration) {
            const smsConfig: Record<string, unknown> = { SnsCallerArn: d.sms_configuration.SnsCallerArn };
            if (d.sms_configuration.ExternalId) smsConfig.ExternalId = d.sms_configuration.ExternalId;
            if (d.sms_configuration.SnsRegion) smsConfig.SnsRegion = d.sms_configuration.SnsRegion;
            params.SmsConfiguration = smsConfig;
        }

        if (d.auto_verified_attributes && d.auto_verified_attributes.length > 0) {
            params.AutoVerifiedAttributes = d.auto_verified_attributes;
        }

        if (d.verification_message_template) {
            const t = d.verification_message_template;
            const messageTemplate: Record<string, unknown> = {};
            if (t.SmsMessage) messageTemplate.SmsMessage = t.SmsMessage;
            if (t.EmailMessage) messageTemplate.EmailMessage = t.EmailMessage;
            if (t.EmailSubject) messageTemplate.EmailSubject = t.EmailSubject;
            if (t.EmailMessageByLink) messageTemplate.EmailMessageByLink = t.EmailMessageByLink;
            if (t.EmailSubjectByLink) messageTemplate.EmailSubjectByLink = t.EmailSubjectByLink;
            if (t.DefaultEmailOption) messageTemplate.DefaultEmailOption = t.DefaultEmailOption;
            params.VerificationMessageTemplate = messageTemplate;
        }

        if (d.account_recovery_setting) params.AccountRecoverySetting = d.account_recovery_setting;

        if (d.user_pool_add_ons) {
            params.UserPoolAddOns = { AdvancedSecurityMode: d.user_pool_add_ons.AdvancedSecurityMode || "OFF" };
        }

        if (d.user_attribute_update_settings) params.UserAttributeUpdateSettings = d.user_attribute_update_settings;

        // Always sent, so that removing a trigger from the definition removes it from the pool.
        params.LambdaConfig = buildLambdaConfig(d.lambda_config);

        // The owner tag, so a later run knows the pool as this entity's.
        params.UserPoolTags = { ...(d.tags ?? {}), [OWNER_TAG]: this.path };

        return params;
    }

    /** The full CreateUserPool request: the mutable settings and those fixed at creation. */
    private buildCreateParams(): Record<string, unknown> {
        const d = this.definition;
        const params: Record<string, unknown> = { PoolName: d.pool_name, ...this.buildMutableConfig() };
        if (d.schema && d.schema.length > 0) params.Schema = d.schema;
        if (d.alias_attributes && d.alias_attributes.length > 0) params.AliasAttributes = d.alias_attributes;
        if (d.username_attributes && d.username_attributes.length > 0) params.UsernameAttributes = d.username_attributes;
        if (d.username_configuration) {
            params.UsernameConfiguration = { CaseSensitive: d.username_configuration.CaseSensitive === true };
        }
        return params;
    }

    override create(): void {
        const name = this.definition.pool_name;
        if (!name || name.length < 1 || name.length > 128) {
            throw new Error("User Pool name must be between 1 and 128 characters");
        }
        const params = this.buildCreateParams();

        const { resource, existing } = ensureOwned<Record<string, unknown>>({
            what: `User Pool ${name}`,
            find: () => (this.checkUserPoolExists(name)?.UserPool as Record<string, unknown> | undefined) ?? null,
            ownerOf: (pool) => (pool.UserPoolTags as Record<string, string> | undefined)?.[OWNER_TAG],
            owner: this.path,
            adopt: this.definition.adopt,
            ownedBefore: !!this.state.user_pool_id && !this.state.existing,
            create: () => {
                const response = this.makeCognitoIdpRequest("CreateUserPool", params);
                const pool = response.UserPool as Record<string, unknown> | undefined;
                if (!pool || !pool.Id) throw new Error(`CreateUserPool for ${name} answered without a UserPool`);
                return pool;
            },
        });
        Object.assign(this.state, this.formatUserPoolState(resource, existing));
        if (existing) {
            cli.output(`User Pool ${name} (${resource.Id}) adopted as it is: this entity neither changes nor deletes it`);
        } else {
            cli.output(`User Pool ${name} created: ${resource.Id}`);
        }
    }

    override update(): void {
        if (leaveAdopted(this.state.existing, `User Pool ${this.state.user_pool_id ?? this.definition.pool_name}`, "update")) return;
        if (!this.state.user_pool_id) {
            this.create();
            return;
        }

        const params: Record<string, unknown> = { UserPoolId: this.state.user_pool_id, ...this.buildMutableConfig() };
        try {
            this.makeCognitoIdpRequest("UpdateUserPool", params);
        } catch (error) {
            if (isNotFound(error)) {
                throw new Error(`User Pool ${this.state.user_pool_id} no longer exists`);
            }
            throw error;
        }
        const current = this.checkUserPoolExistsById(this.state.user_pool_id);
        if (current?.UserPool) {
            Object.assign(this.state, this.formatUserPoolState(current.UserPool as Record<string, unknown>, false));
        }
        cli.output(`User Pool ${this.state.user_pool_id} updated`);
    }

    override delete(): void {
        if (!this.state.user_pool_id) {
            return;
        }
        if (!leaveAdopted(this.state.existing, `User Pool ${this.state.user_pool_id}`, "delete")) {
            this.deleteUserPool(this.state.user_pool_id);
            cli.output(`User Pool ${this.state.user_pool_id} deleted`);
        }
        this.state.user_pool_id = undefined;
        this.state.user_pool_arn = undefined;
        this.state.user_pool_name = undefined;
        this.state.user_pool_status = undefined;
        this.state.issuer_url = undefined;
        this.state.jwks_uri = undefined;
    }

    override checkReadiness(): boolean {
        if (!this.state.user_pool_id) {
            return false;
        }
        const response = this.checkUserPoolExistsById(this.state.user_pool_id);
        if (!response || !response.UserPool) {
            return false;
        }
        Object.assign(this.state, this.formatUserPoolState(response.UserPool as Record<string, unknown>, this.state.existing || false));
        const status = response.UserPool.Status as string | undefined;
        return status !== "Creating" && status !== "Deleting";
    }

    checkLiveness(): boolean { return this.checkReadiness(); }

    

    @action("get-pool-info")
    getPoolInfo(): void {
        try {
            if (!this.state.user_pool_id) {
                cli.output(`User Pool not found in entity state`);
                throw new Error(`User Pool not found`);
            }

            const response = this.checkUserPoolExistsById(this.state.user_pool_id);
            if (!response || !response.UserPool) {
                cli.output(`User Pool ${this.state.user_pool_id} not found in AWS`);
                throw new Error(`User Pool ${this.state.user_pool_id} not found`);
            }

            const pool = response.UserPool;
            
            cli.output("=== User Pool Information ===");
            cli.output(`Pool ID: ${pool.Id || 'N/A'}`);
            cli.output(`Pool Name: ${pool.Name || 'N/A'}`);
            cli.output(`Pool ARN: ${pool.Arn || 'N/A'}`);
            cli.output(`Issuer URL: https://cognito-idp.${this.region}.amazonaws.com/${pool.Id}`);
            cli.output(`Feature plan: ${pool.UserPoolTier || 'N/A'}`);
            const triggers = Object.keys((pool.LambdaConfig as Record<string, unknown> | undefined) ?? {});
            cli.output(`Lambda Triggers: ${triggers.length > 0 ? triggers.join(', ') : 'none'}`);
            cli.output(`Creation Date: ${pool.CreationDate ? new Date((pool.CreationDate as number) * 1000).toISOString() : 'N/A'}`);
            cli.output(`Last Modified: ${pool.LastModifiedDate ? new Date((pool.LastModifiedDate as number) * 1000).toISOString() : 'N/A'}`);
            cli.output(`MFA Configuration: ${pool.MfaConfiguration || 'N/A'}`);
            cli.output(`Estimated Users: ${pool.EstimatedNumberOfUsers || 0}`);

        } catch (error) {
            const errorMsg = `Failed to get User Pool info: ${error instanceof Error ? error.message : 'Unknown error'}`;
            cli.output(errorMsg);
            throw new Error(errorMsg);
        }
    }

    @action("list-users")
    listUsers(args?: Args): void {
        const limit = args?.limit ? parseInt(args.limit as string) : 10;
        
        try {
            if (!this.state.user_pool_id) {
                cli.output(`User Pool not found in entity state`);
                throw new Error(`User Pool not found`);
            }

            const params: Record<string, unknown> = {
                UserPoolId: this.state.user_pool_id,
                Limit: Math.min(limit, 60) // AWS maximum is 60
            };

            if (args?.pagination_token) {
                params.PaginationToken = args.pagination_token;
            }

            const response = this.makeCognitoIdpRequest("ListUsers", params);
            
            cli.output("=== User Pool Users ===");
            cli.output(`User Pool: ${this.state.user_pool_id}`);
            
            const users = (response as { Users?: Record<string, unknown>[] }).Users;
            if (users && users.length > 0) {
                cli.output(`\nFound ${users.length} users:`);
                
                for (const user of users) {
                    cli.output(`\n--- User: ${user.Username || 'N/A'} ---`);
                    cli.output(`Status: ${user.UserStatus || 'N/A'}`);
                    cli.output(`Enabled: ${user.Enabled !== false}`);
                    
                    const createDate = user.UserCreateDate as number;
                    cli.output(`Created: ${createDate ? new Date(createDate * 1000).toISOString() : 'N/A'}`);
                }
                
                const paginationToken = (response as { PaginationToken?: string }).PaginationToken;
                if (paginationToken) {
                    cli.output(`\nPagination Token (for next page): ${paginationToken}`);
                }
            } else {
                cli.output("\nNo users found in the User Pool");
            }

        } catch (error) {
            const errorMsg = `Failed to list users: ${error instanceof Error ? error.message : 'Unknown error'}`;
            cli.output(errorMsg);
            throw new Error(errorMsg);
        }
    }

    @action("create-user")
    createUser(args?: Args): void {
        try {
            if (!this.state.user_pool_id) {
                cli.output(`User Pool not found in entity state`);
                throw new Error(`User Pool not found`);
            }

            if (!args?.username) {
                cli.output("Username is required");
                throw new Error("Username is required");
            }

            const params: Record<string, unknown> = {
                UserPoolId: this.state.user_pool_id,
                Username: args.username,
                MessageAction: args.message_action || "EMAIL", // Default to EMAIL
                TemporaryPassword: args.temporary_password || undefined
            };

            // Parse user attributes if provided
            if (args.user_attributes) {
                try {
                    const attributes = typeof args.user_attributes === 'string' 
                        ? JSON.parse(args.user_attributes) 
                        : args.user_attributes;
                    
                    params.UserAttributes = Object.entries(attributes as Record<string, unknown>).map(([name, value]) => ({
                        Name: name,
                        Value: String(value)
                    }));
                } catch (_error) {
                    cli.output("Invalid user_attributes format. Expected JSON object.");
                    throw new Error("Invalid user_attributes format");
                }
            }

            // Read the password before creating the user, so a missing
            // secret leaves no half-made user behind.
            const password = args.password_secret ? this.passwordFrom(String(args.password_secret)) : undefined;

            let response: Record<string, unknown>;
            try {
                response = this.makeCognitoIdpRequest("AdminCreateUser", params);
            } catch (error) {
                if (cognitoErrorType(error) !== "UsernameExistsException") throw error;
                // Made already, perhaps by a run whose answer was lost. Its
                // password is set only while it has never signed in.
                const existing = this.makeCognitoIdpRequest("AdminGetUser", { UserPoolId: this.state.user_pool_id, Username: args.username });
                const status = String(existing.UserStatus ?? "");
                if (password !== undefined && status === "FORCE_CHANGE_PASSWORD") {
                    this.setPassword(String(args.username), password);
                    cli.output(`User ${args.username} exists and had not signed in yet; its password was set from secret ${args.password_secret}`);
                } else {
                    cli.output(`User ${args.username} exists already (${status || "status unknown"}); left as it is`);
                }
                return;
            }
            
            const user = (response as { User?: Record<string, unknown> }).User;
            if (password !== undefined) this.setPassword(String(args.username), password);
            if (user) {
                cli.output("=== User Created Successfully ===");
                cli.output(`Username: ${user.Username || 'N/A'}`);
                cli.output(`Status: ${password !== undefined ? "CONFIRMED (password set from secret " + args.password_secret + ")" : (user.UserStatus || 'N/A')}`);
                cli.output(`Enabled: ${user.Enabled !== false}`);
                
                const createDate = user.UserCreateDate as number;
                cli.output(`Created: ${createDate ? new Date(createDate * 1000).toISOString() : 'N/A'}`);
            }

        } catch (error) {
            const errorMsg = `Failed to create user: ${error instanceof Error ? error.message : 'Unknown error'}`;
            cli.output(errorMsg);
            throw new Error(errorMsg);
        }
    }

    /** The password held by the Monk secret name; the entity must be permitted to read it. */
    private passwordFrom(name: string): string {
        let value: string | undefined;
        try {
            value = secret.get(name);
        } catch (e) {
            throw new Error(`cannot read secret ${name} (list it under the entity's permitted-secrets): ${e instanceof Error ? e.message : String(e)}`);
        }
        if (!value) throw new Error(`secret ${name} is empty`);
        return value;
    }

    /** Sets a user's permanent password, confirming the user. */
    private setPassword(username: string, password: string): void {
        // Setting the same password again changes nothing, so a retry is harmless.
        this.makeCognitoIdpRequest("AdminSetUserPassword", {
            UserPoolId: this.state.user_pool_id,
            Username: username,
            Password: password,
            Permanent: true,
        });
    }

    @action("set-user-password")
    setUserPassword(args?: Args): void {
        if (!this.state.user_pool_id) throw new Error("User Pool not created yet");
        if (!args?.username) throw new Error("username is required");
        if (!args?.password_secret) throw new Error("password_secret is required: the name of a Monk secret holding the password");
        this.setPassword(String(args.username), this.passwordFrom(String(args.password_secret)));
        cli.output(`Password of ${args.username} set from secret ${args.password_secret}; the user is confirmed`);
    }

    /** What the pool costs a month, by part, from its tier and the expected users. */
    private estimateMonthlyCost(): UserPoolCost {
        if (!this.state.user_pool_id) throw new Error("User Pool not created yet");
        const described = this.checkUserPoolExistsById(this.state.user_pool_id);
        if (!described?.UserPool) throw new Error(`User Pool ${this.state.user_pool_id} not found`);
        const pool = described.UserPool;
        const d = this.definition;

        const tier = typeof pool.UserPoolTier === "string" && pool.UserPoolTier ? pool.UserPoolTier : "ESSENTIALS";
        const created = typeof pool.CreationDate === "number" ? pool.CreationDate : undefined;
        // Lite pools created on or before 2024-11-22 keep the older 50,000 free MAUs.
        const legacy = tier === "LITE" && created !== undefined && created < LEGACY_PRICING_BEFORE;
        const applyFree = d.apply_free_tier !== false;

        let mau: number;
        let mauSource = "estimated_monthly_active_users";
        if (typeof d.estimated_monthly_active_users === "number") {
            mau = d.estimated_monthly_active_users;
        } else {
            mau = typeof pool.EstimatedNumberOfUsers === "number" ? pool.EstimatedNumberOfUsers : 0;
            mauSource = "all users in the pool (EstimatedNumberOfUsers), an upper bound: Cognito reports no MAU figure; set estimated_monthly_active_users";
        }
        const federated = d.estimated_monthly_federated_users ?? 0;

        const parts: UserPoolCostPart[] = [];
        const sources: string[] = [];
        const price = (operation: string) => {
            const p = this.priceTiers(operation);
            if (sources.indexOf(p.source) < 0) sources.push(p.source);
            return p.tiers;
        };

        // Direct and social sign-in MAUs. On Essentials and Plus, federated
        // users count as MAUs at the tier's rate; on Lite they are billed at
        // the SAML/OIDC rate below.
        const plan: Record<string, { operation: string; free: number }> = {
            LITE: legacy ? { operation: "CognitoUserPoolsOperation", free: 50000 } : { operation: "CognitoLiteOperation", free: 10000 },
            ESSENTIALS: { operation: "CognitoEssentialsOperation", free: 10000 },
            PLUS: { operation: "CognitoPlusOperation", free: 0 },
        };
        const p = plan[tier] ?? plan.ESSENTIALS;
        const users = tier === "LITE" ? mau : mau + federated;
        const free = applyFree ? p.free : 0;
        const billable = Math.max(0, users - free);
        parts.push({ name: `${tier} MAUs`, units: users, free, billable, amount: tieredCost(billable, price(p.operation)) });

        if (tier === "LITE" && federated > 0) {
            const fedFree = applyFree ? 50 : 0;
            const fedBillable = Math.max(0, federated - fedFree);
            parts.push({ name: "SAML/OIDC federated MAUs", units: federated, free: fedFree, billable: fedBillable, amount: tieredCost(fedBillable, price("CognitoEnterpriseOperation")) });
        }

        const asf = (pool.UserPoolAddOns as { AdvancedSecurityMode?: string } | undefined)?.AdvancedSecurityMode;
        if (tier !== "PLUS" && (asf === "AUDIT" || asf === "ENFORCED")) {
            const asfUsers = mau + federated;
            parts.push({ name: `Advanced security (${asf}) MAUs`, units: asfUsers, free: 0, billable: asfUsers, amount: tieredCost(asfUsers, price("CognitoASFOperation")) });
        }

        const total = parts.reduce((sum, x) => sum + x.amount, 0);
        return { tier, legacy, mau, mauSource, federated, applyFree, parts, total, source: sources.join("; ") };
    }

    @action("get-cost-estimate")
    getCostEstimate(): void {
        if (this.state.existing) {
            cli.output(`User Pool ${this.state.user_pool_name} (${this.state.user_pool_id}) was adopted (adopt: true): someone else made it and pays for it, so this entity's cost is $0.00 per month`);
            return;
        }
        const c = this.estimateMonthlyCost();
        cli.output(`Cost estimate for Cognito User Pool ${this.state.user_pool_name} (${this.state.user_pool_id})`);
        cli.output("=".repeat(60));
        cli.output(`Region: ${this.region}`);
        cli.output(`Feature plan: ${c.tier}${c.legacy ? " (legacy pricing: pool created on or before 2024-11-22, 50,000 free MAUs)" : ""}`);
        cli.output(`Monthly active users: ${c.mau.toLocaleString()} (from ${c.mauSource})`);
        if (c.federated > 0) cli.output(`Federated (SAML/OIDC) MAUs: ${c.federated.toLocaleString()} (from estimated_monthly_federated_users)`);
        cli.output(`Prices: ${c.source}`);
        cli.output("");
        for (const part of c.parts) {
            cli.output(`${part.name}: ${part.units.toLocaleString()} users, ${part.free.toLocaleString()} free, ${part.billable.toLocaleString()} billed: $${part.amount.toFixed(2)}`);
        }
        cli.output("=".repeat(60));
        cli.output(`ESTIMATED MONTHLY COST: $${c.total.toFixed(2)}`);
        cli.output("=".repeat(60));
        cli.output("Notes:");
        cli.output(`- The free tier (10,000 MAUs on Lite and Essentials, 50 SAML/OIDC MAUs) is per AWS account, not per pool; ${c.applyFree ? "it is deducted here in full" : "it is not deducted here (apply_free_tier: false)"}.`);
        cli.output("- Machine-to-machine token requests are estimated on each user-pool-client using client_credentials.");
        cli.output("- SMS messages (billed by Amazon SNS) and email sent through Amazon SES are not included.");
    }

    @action("costs")
    costs(): void {
        if (!this.state.user_pool_id || this.state.existing) {
            cli.output(JSON.stringify({ type: "aws-cognito-user-pool", costs: { month: { amount: "0", currency: "USD" } } }));
            return;
        }
        try {
            const c = this.estimateMonthlyCost();
            cli.output(JSON.stringify({ type: "aws-cognito-user-pool", costs: { month: { amount: c.total.toFixed(2), currency: "USD" } } }));
        } catch (error) {
            cli.output(JSON.stringify({ type: "aws-cognito-user-pool", costs: { month: { amount: "0", currency: "USD", error: (error as Error).message } } }));
        }
    }

    private formatUserPoolState(userPool: Record<string, unknown>, wasPreExisting: boolean = false): Record<string, unknown> {
        return {
            existing: wasPreExisting, // true = don't delete (pre-existing), false = we created it (can delete)
            user_pool_id: userPool.Id,
            user_pool_arn: userPool.Arn,
            user_pool_name: userPool.Name,
            issuer_url: userPool.Id ? `https://cognito-idp.${this.region}.amazonaws.com/${userPool.Id}` : undefined,
            jwks_uri: userPool.Id ? `https://cognito-idp.${this.region}.amazonaws.com/${userPool.Id}/.well-known/jwks.json` : undefined,
            user_pool_status: userPool.Status,
            creation_date: userPool.CreationDate ? new Date((userPool.CreationDate as number) * 1000).toISOString() : undefined,
            last_modified_date: userPool.LastModifiedDate ? new Date((userPool.LastModifiedDate as number) * 1000).toISOString() : undefined,
            mfa_configuration: userPool.MfaConfiguration,
            estimated_number_of_users: userPool.EstimatedNumberOfUsers
        };
    }
}