import { ensureOwned, leaveAdopted } from "monkec/resilience";
import { AWSCognitoEntity, isNotFound, type AWSCognitoDefinition, type AWSCognitoState } from "./cognito-base.ts";
import { action } from "monkec/base";
import cli from "cli";

/**
 * AWS Cognito User Pool Domain Definition
 * Supports both Cognito prefix domains (e.g., myapp.auth.region.amazoncognito.com)
 * and custom domains (e.g., auth.mycompany.com)
 */
export interface UserPoolDomainDefinition extends AWSCognitoDefinition {
    /** The User Pool ID to associate the domain with */
    user_pool_id: string;
    
    /** 
     * Domain name - can be:
     * - A prefix for Cognito domain (e.g., "myapp" -> myapp.auth.region.amazoncognito.com)
     * - A full custom domain (e.g., "auth.mycompany.com")
     */
    domain: string;
    
    /** 
     * Custom domain configuration (required for custom domains)
     * Contains ACM certificate ARN and optional managed login version
     */
    custom_domain_config?: {
        /** ARN of ACM certificate (must be in us-east-1 region) */
        certificate_arn: string;
        /** Managed login version: 1 (classic) or 2 (new) */
        managed_login_version?: number;
    };

    /**
     * @description Use this domain, already on the pool and made by someone else, as it is: Monk never deletes it. Without it, such a domain is refused
     */
    adopt?: boolean;
}

// ownership: state-only. A domain carries no tags, and its name is the
// definition's, so a domain on the pool found before the create is someone
// else's (refused unless adopt: true); only one this entity's state records,
// or one a create whose answer was lost made in the same step, is its own.

/**
 * AWS Cognito User Pool Domain State
 * Tracks domain creation status and CloudFront distribution info
 */
export interface UserPoolDomainState extends AWSCognitoState {
    /** Whether domain was pre-existing (don't delete) or created by us */
    existing: boolean;
    
    /** Domain name as stored in AWS */
    domain?: string;
    
    /** CloudFront distribution domain (for custom domains) */
    cloudfront_distribution?: string;
    
    /** CloudFront distribution ARN (for custom domains) */
    cloudfront_distribution_arn?: string;
    
    /** Domain status (CREATING, ACTIVE, DELETING, FAILED) */
    status?: string;
    
    /** Custom domain configuration details */
    custom_domain_config?: Record<string, unknown>;
    
    /** Domain creation date */
    creation_date?: string;
    
    /** Whether this is a custom domain or Cognito prefix domain */
    is_custom_domain?: boolean;

    /** @description User Pool the domain belongs to */
    user_pool_id?: string;

    /** @description Base URL of the hosted UI and OAuth endpoints, e.g. https://myapp.auth.us-east-1.amazoncognito.com */
    hosted_ui_base_url?: string;

    /** @description OAuth 2.0 token endpoint (<hosted_ui_base_url>/oauth2/token), e.g. for client_credentials */
    token_endpoint?: string;
}

/**
 * @description AWS Cognito User Pool Domain entity.
 * Creates and manages hosted UI domains for Cognito User Pools.
 * Supports Cognito prefix domains and custom branded domains.
 * 
 * ## Secrets
 * - Reads: none (authenticated via AWS provider)
 * - Writes: none
 * 
 * ## State Fields for Composition
 * - `state.domain` - Domain name (prefix or custom)
 * - `state.hosted_ui_base_url` - Base URL for hosted UI
 * - `state.token_endpoint` - OAuth 2.0 token endpoint, e.g. for client_credentials
 * - `state.cloudfront_distribution` - CloudFront distribution (for custom domains)
 * 
 * ## Composing with Other Entities
 * Works with:
 * - `aws-cognito/user-pool` - The parent user pool
 * - `aws-cognito/user-pool-client` - App clients using this domain for OAuth
 */
export class UserPoolDomain extends AWSCognitoEntity<UserPoolDomainDefinition, UserPoolDomainState> {
    
    override create(): void {
        const domain = this.definition.domain;
        const userPoolId = this.definition.user_pool_id;
        if (!domain) throw new Error("domain is required");
        if (!userPoolId) throw new Error("user_pool_id is required");
        this.validateDomainFormat(domain);

        const isCustomDomain = this.isCustomDomain(domain);
        const params: Record<string, unknown> = { UserPoolId: userPoolId, Domain: domain };
        if (isCustomDomain) {
            if (!this.definition.custom_domain_config) {
                throw new Error(`Custom domain ${domain} requires custom_domain_config with certificate_arn`);
            }
            const customConfig: Record<string, unknown> = { CertificateArn: this.definition.custom_domain_config.certificate_arn };
            if (this.definition.custom_domain_config.managed_login_version) {
                customConfig.ManagedLoginVersion = this.definition.custom_domain_config.managed_login_version;
            }
            params.CustomDomainConfig = customConfig;
        }

        const { resource, existing } = ensureOwned<Record<string, unknown>>({
            what: `User Pool Domain ${domain}`,
            owner: this.path,
            adopt: this.definition.adopt,
            ownedBefore: this.state.domain === domain && !this.state.existing,
            find: () => {
                const found = this.describeDomain(domain);
                if (found && found.UserPoolId !== userPoolId) {
                    throw new Error(`Domain ${domain} is already used by user pool ${found.UserPoolId}; Cognito domain prefixes are unique per region`);
                }
                return found;
            },
            create: () => {
                this.makeCognitoIdpRequest("CreateUserPoolDomain", params);
                // The domain is described once it exists; until then, what we asked for.
                return this.describeDomain(domain) ?? { Domain: domain, UserPoolId: userPoolId, Status: "CREATING" };
            },
        });
        Object.assign(this.state, this.formatDomainState(resource, existing));
        cli.output(existing
            ? `User Pool Domain ${domain} of ${userPoolId} adopted as it is`
            : `User Pool Domain ${domain} created (status ${this.state.status})`);
    }

    /**
     * Domains cannot be changed in place (only a custom domain's certificate,
     * which this entity does not manage yet); update refreshes the state.
     */
    override update(): void {
        if (!this.state.domain) {
            this.create();
            return;
        }
        if (this.definition.domain !== this.state.domain || this.definition.user_pool_id !== this.state.user_pool_id) {
            throw new Error(`A user pool domain cannot be renamed or moved (it is ${this.state.domain} on ${this.state.user_pool_id}); delete and recreate the entity instead`);
        }
        const info = this.describeDomain(this.state.domain);
        if (info) Object.assign(this.state, this.formatDomainState(info, this.state.existing));
    }

    /** Deletes the domain if this entity created it; a domain already gone counts as deleted. */
    override delete(): void {
        const domain = this.state.domain;
        if (!domain) return;
        if (!leaveAdopted(this.state.existing, `User Pool Domain ${domain}`, "delete")) {
            try {
                this.makeCognitoIdpRequest("DeleteUserPoolDomain", { Domain: domain, UserPoolId: this.state.user_pool_id || this.definition.user_pool_id });
                cli.output(`User Pool Domain ${domain} deleted`);
            } catch (error) {
                if (!isNotFound(error)) throw error;
                cli.output(`User Pool Domain ${domain} already gone`);
            }
        }
        this.state.domain = undefined;
        this.state.cloudfront_distribution = undefined;
        this.state.cloudfront_distribution_arn = undefined;
        this.state.status = undefined;
        this.state.custom_domain_config = undefined;
        this.state.creation_date = undefined;
        this.state.is_custom_domain = undefined;
        this.state.hosted_ui_base_url = undefined;
        this.state.token_endpoint = undefined;
    }

    /** Ready once the domain is ACTIVE; a FAILED domain throws. */
    override checkReadiness(): boolean {
        const domain = this.state.domain;
        if (!domain) return false;
        const info = this.describeDomain(domain);
        if (!info) return false;
        Object.assign(this.state, this.formatDomainState(info, this.state.existing));
        if (info.Status === "FAILED") throw new Error(`User Pool Domain ${domain} failed to be created`);
        return info.Status === "ACTIVE";
    }

    checkLiveness(): boolean { return this.checkReadiness(); }

    
    
    /**
     * Get comprehensive domain information
     */
    @action("get-domain-info")
    getDomainInfo(): void {
        const domain = this.state.domain || this.definition.domain;
        
        try {
            if (!domain) {
                cli.output(`No domain specified in definition or state`);
                throw new Error(`No domain specified`);
            }
            
            const domainInfo = this.describeDomain(domain);
            if (!domainInfo) {
                cli.output(`User Pool Domain ${domain} not found in AWS`);
                throw new Error(`User Pool Domain ${domain} not found`);
            }
            
            cli.output("=== User Pool Domain Information ===");
            cli.output(`Domain: ${domainInfo.Domain}`);
            cli.output(`User Pool ID: ${domainInfo.UserPoolId}`);
            cli.output(`Status: ${domainInfo.Status}`);
            cli.output(`AWS Account ID: ${domainInfo.AWSAccountId || 'N/A'}`);
            
            if (domainInfo.CloudFrontDistribution) {
                cli.output(`CloudFront Distribution: ${domainInfo.CloudFrontDistribution}`);
            }
            
            if (domainInfo.CustomDomainConfig) {
                const customConfig = domainInfo.CustomDomainConfig as Record<string, unknown>;
                cli.output("Custom Domain Configuration:");
                cli.output(`  - Certificate ARN: ${customConfig.CertificateArn}`);
                if (customConfig.ManagedLoginVersion) {
                    cli.output(`  - Managed Login Version: ${customConfig.ManagedLoginVersion}`);
                }
            }
            
            if (domainInfo.Version) {
                cli.output(`Domain Version: ${domainInfo.Version}`);
            }
            
            // Generate full domain URL
            const fullDomain = this.getFullDomainUrl(domain);
            cli.output(`Full Domain URL: ${fullDomain}`);
            
        } catch (error) {
            const errorMsg = `Failed to get domain info: ${error instanceof Error ? error.message : 'Unknown error'}`;
            cli.output(errorMsg);
            throw new Error(errorMsg);
        }
    }
    
    /**
     * Generate hosted UI URLs for login, signup, and logout
     */
    @action("get-hosted-ui-url")
    getHostedUIUrl(): void {
        const domain = this.state.domain || this.definition.domain;
        
        try {
            if (!domain) {
                cli.output(`No domain specified in definition or state`);
                throw new Error(`No domain specified`);
            }
            
            const domainInfo = this.describeDomain(domain);
            if (!domainInfo || domainInfo.Status !== 'ACTIVE') {
                cli.output(`User Pool Domain ${domain} is not active`);
                throw new Error(`User Pool Domain ${domain} is not active`);
            }
            
            const fullDomain = this.getFullDomainUrl(domain);
            
            cli.output("=== Hosted UI URLs ===");
            cli.output(`Base Domain: ${fullDomain}`);
            cli.output("");
            cli.output("Login/Signup URLs (replace CLIENT_ID and REDIRECT_URI):");
            cli.output(`Login: ${fullDomain}/login?client_id=CLIENT_ID&response_type=code&scope=openid&redirect_uri=REDIRECT_URI`);
            cli.output(`Signup: ${fullDomain}/signup?client_id=CLIENT_ID&response_type=code&scope=openid&redirect_uri=REDIRECT_URI`);
            cli.output(`Logout: ${fullDomain}/logout?client_id=CLIENT_ID&logout_uri=REDIRECT_URI`);
            cli.output("");
            cli.output("OAuth 2.0 Endpoints:");
            cli.output(`Authorization: ${fullDomain}/oauth2/authorize`);
            cli.output(`Token: ${fullDomain}/oauth2/token`);
            cli.output(`UserInfo: ${fullDomain}/oauth2/userInfo`);
            cli.output(`JWKS: ${fullDomain}/.well-known/jwks.json`);
            
        } catch (error) {
            const errorMsg = `Failed to generate hosted UI URLs: ${error instanceof Error ? error.message : 'Unknown error'}`;
            cli.output(errorMsg);
            throw new Error(errorMsg);
        }
    }
    
    /**
     * Debug domain creation issues
     */
    @action("debug-domain")
    debugDomain(): void {
        const domain = this.definition.domain;
        const userPoolId = this.definition.user_pool_id;
        
        try {
            cli.output("=== Domain Debug Information ===");
            cli.output(`Domain: ${domain}`);
            cli.output(`User Pool ID: ${userPoolId}`);
            cli.output(`Region: ${this.region}`);
            cli.output("");
            
            // Validate domain format
            try {
                this.validateDomainFormat(domain);
                cli.output("✅ Domain format validation: PASSED");
            } catch (error) {
                cli.output(`❌ Domain format validation: FAILED - ${error instanceof Error ? error.message : 'Unknown error'}`);
                return;
            }
            
            // Check if domain exists
            const existingDomain = this.describeDomain(domain);
            if (existingDomain) {
                cli.output("✅ Domain exists in AWS");
                cli.output(`Status: ${existingDomain.Status}`);
                cli.output(`User Pool ID: ${existingDomain.UserPoolId}`);
            } else {
                cli.output("❌ Domain does not exist in AWS");
            }
            
            // Check entity state
            cli.output("");
            cli.output("=== Entity State ===");
            cli.output(`State domain: ${this.state.domain || 'Not set'}`);
            cli.output(`State existing: ${this.state.existing}`);
            cli.output(`State status: ${this.state.status || 'Not set'}`);
            
        } catch (error) {
            const errorMsg = `Failed to debug domain: ${error instanceof Error ? error.message : 'Unknown error'}`;
            cli.output(errorMsg);
            throw new Error(errorMsg);
        }
    }
    
    /**
     * Test domain accessibility and SSL configuration
     */
    @action("test-domain-access")
    testDomainAccess(): void {
        const domain = this.state.domain || this.definition.domain;
        
        try {
            if (!domain) {
                cli.output(`No domain specified in definition or state`);
                throw new Error(`No domain specified`);
            }
            
            const domainInfo = this.describeDomain(domain);
            if (!domainInfo) {
                cli.output(`User Pool Domain ${domain} not found in AWS`);
                throw new Error(`User Pool Domain ${domain} not found`);
            }
            
            cli.output("=== Domain Access Test ===");
            cli.output(`Domain: ${domain}`);
            cli.output(`Status: ${domainInfo.Status}`);
            
            const fullDomain = this.getFullDomainUrl(domain);
            cli.output(`Full URL: ${fullDomain}`);
            
            // Test basic connectivity
            if (domainInfo.Status === 'ACTIVE') {
                cli.output(`✅ Domain Status: Active`);
                
                if (this.state.is_custom_domain) {
                    cli.output(`✅ Domain Type: Custom Domain`);
                    if (domainInfo.CloudFrontDistribution) {
                        cli.output(`✅ CloudFront Distribution: ${domainInfo.CloudFrontDistribution}`);
                    }
                    if ((domainInfo.CustomDomainConfig as Record<string, unknown>)?.CertificateArn) {
                        cli.output(`✅ SSL Certificate: Configured`);
                    }
                } else {
                    cli.output(`✅ Domain Type: Cognito Prefix Domain`);
                    cli.output(`✅ SSL: Automatically managed by AWS`);
                }
                
                cli.output("");
                cli.output("Next Steps:");
                cli.output("1. Configure User Pool Client with this domain");
                cli.output("2. Test login flow with a real client_id and redirect_uri");
                cli.output("3. Verify OAuth endpoints are accessible");
                
            } else {
                cli.output(`❌ Domain Status: ${domainInfo.Status}`);
                cli.output("Domain is not yet active. Please wait for AWS to complete setup.");
                
                if (domainInfo.Status === 'CREATING') {
                    cli.output("This typically takes 15-20 minutes for custom domains.");
                }
            }
            
        } catch (error) {
            const errorMsg = `Failed to test domain access: ${error instanceof Error ? error.message : 'Unknown error'}`;
            cli.output(errorMsg);
            throw new Error(errorMsg);
        }
    }
    
    /**
     * Describes a User Pool Domain; null when it does not exist. Cognito
     * answers an unknown domain with an empty DomainDescription, not an error.
     */
    private describeDomain(domain: string): Record<string, unknown> | null {
        try {
            const response = this.makeCognitoIdpRequest("DescribeUserPoolDomain", { Domain: domain });
            const description = response.DomainDescription as Record<string, unknown> | undefined;
            if (!description || !description.Domain) return null;
            return description;
        } catch (error) {
            if (isNotFound(error)) return null;
            throw error;
        }
    }

    /**
     * Validate domain format according to AWS Cognito requirements
     */
    private validateDomainFormat(domain: string): void {
        if (!domain || domain.length === 0) {
            throw new Error('Domain cannot be empty');
        }
        
        // Check if it's a custom domain (contains dots)
        if (domain.includes('.')) {
            // Custom domain validation
            if (domain.length > 63) {
                throw new Error('Custom domain name cannot exceed 63 characters');
            }
            // Basic domain format validation
            const domainRegex = /^[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(\.[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$/;
            if (!domainRegex.test(domain)) {
                throw new Error(`Invalid custom domain format: ${domain}`);
            }
        } else {
            // Cognito prefix domain validation
            if (domain.length < 1 || domain.length > 63) {
                throw new Error('Cognito domain prefix must be between 1 and 63 characters');
            }
            // Cognito prefix can only contain lowercase letters, numbers, and hyphens
            const prefixRegex = /^[a-z0-9-]+$/;
            if (!prefixRegex.test(domain)) {
                throw new Error(`Invalid Cognito domain prefix: ${domain}. Only lowercase letters, numbers, and hyphens are allowed`);
            }
            // Cannot start or end with hyphen
            if (domain.startsWith('-') || domain.endsWith('-')) {
                throw new Error('Cognito domain prefix cannot start or end with a hyphen');
            }
            // Cannot contain forbidden words
            const forbiddenWords = ['aws', 'amazon', 'cognito'];
            const lowerDomain = domain.toLowerCase();
            for (const word of forbiddenWords) {
                if (lowerDomain.includes(word)) {
                    throw new Error(`Domain prefix cannot contain the word "${word}". AWS restricts the use of aws, amazon, or cognito in domain prefixes.`);
                }
            }
        }
    }
    
    /**
     * Determine if a domain is a custom domain or Cognito prefix
     */
    private isCustomDomain(domain: string): boolean {
        // Custom domains contain dots (e.g., auth.example.com)
        // Cognito prefix domains are just the prefix (e.g., myapp)
        return !!(domain && domain.includes('.'));
    }
    
    /**
     * Get the full domain URL for hosted UI
     */
    private getFullDomainUrl(domain: string): string {
        if (this.isCustomDomain(domain)) {
            return `https://${domain}`;
        } else {
            // Cognito prefix domain
            return `https://${domain}.auth.${this.region}.amazoncognito.com`;
        }
    }
    
    /**
     * Format domain state from AWS API response
     */
    private formatDomainState(domainDescription: Record<string, unknown>, wasPreExisting: boolean = false): UserPoolDomainState {
        const name = domainDescription.Domain as string | undefined;
        const base = name ? this.getFullDomainUrl(name) : undefined;
        return {
            existing: wasPreExisting,
            domain: domainDescription.Domain as string,
            cloudfront_distribution: domainDescription.CloudFrontDistribution as string,
            cloudfront_distribution_arn: domainDescription.CloudFrontDistributionArn as string,
            status: domainDescription.Status as string,
            custom_domain_config: (domainDescription.CustomDomainConfig as Record<string, unknown>) || undefined,
            creation_date: domainDescription.Version as string, // Version contains creation info
            is_custom_domain: this.isCustomDomain(domainDescription.Domain as string),
            user_pool_id: (domainDescription.UserPoolId as string | undefined) || this.definition.user_pool_id,
            hosted_ui_base_url: base,
            token_endpoint: base ? `${base}/oauth2/token` : undefined,
        };
    }
}
