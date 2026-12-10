import { action, type Args } from "monkec/base";
import cli from "cli";
import { ensureCreated } from "monkec/resilience";
import { AWSCognitoEntity, isNotFound, type AWSCognitoDefinition, type AWSCognitoState } from "./cognito-base.ts";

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
     * @description Tags to apply to the User Pool
     * @example { "Environment": "production", "Team": "backend" }
     */
    tags?: Record<string, string>;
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
 * A pool that already exists with the same name is adopted as is: it is neither changed
 * nor deleted by this entity.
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

        if (d.tags) params.UserPoolTags = d.tags;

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

        const { resource, adopted } = ensureCreated<Record<string, unknown>>({
            what: `User Pool ${name}`,
            find: () => (this.checkUserPoolExists(name)?.UserPool as Record<string, unknown> | undefined) ?? null,
            create: () => {
                const response = this.makeCognitoIdpRequest("CreateUserPool", params);
                const pool = response.UserPool as Record<string, unknown> | undefined;
                if (!pool || !pool.Id) throw new Error(`CreateUserPool for ${name} answered without a UserPool`);
                return pool;
            },
        });
        Object.assign(this.state, this.formatUserPoolState(resource, adopted));
        if (adopted) {
            cli.output(`User Pool ${name} already exists (${resource.Id}); adopted as is: this entity neither changes nor deletes it`);
        } else {
            cli.output(`User Pool ${name} created: ${resource.Id}`);
        }
    }

    override update(): void {
        if (!this.state.user_pool_id) {
            this.create();
            return;
        }
        if (this.state.existing) {
            cli.output(`User Pool ${this.state.user_pool_id} was adopted, not created by this entity; leaving its settings as they are`);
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
        if (this.state.existing) {
            cli.output(`User Pool ${this.state.user_pool_id} was pre-existing, not deleting`);
        } else {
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
            cli.output(`Status: ${pool.Status || 'N/A'}`);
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

            const response = this.makeCognitoIdpRequest("AdminCreateUser", params);
            
            const user = (response as { User?: Record<string, unknown> }).User;
            if (user) {
                cli.output("=== User Created Successfully ===");
                cli.output(`Username: ${user.Username || 'N/A'}`);
                cli.output(`Status: ${user.UserStatus || 'N/A'}`);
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