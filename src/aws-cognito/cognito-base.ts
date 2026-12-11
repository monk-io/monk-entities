import { MonkEntity } from "monkec/base";
import { retry, isRetryable, httpFailure } from "monkec/resilience";
import aws from "cloud/aws";

export interface AWSCognitoDefinition {
    /** @description AWS region where the Cognito resources will be managed */
    region: string;
}

export interface AWSCognitoState {
    /** @description Someone else made the resource and the definition adopts it (adopt: true): Monk never changes or deletes it */
    existing?: boolean;
}

// AWS Cognito Identity Provider API response interfaces
export interface CognitoUserPoolResponse {
    UserPool?: {
        Id?: string;
        Name?: string;
        Arn?: string;
        Status?: string;
        CreationDate?: number;
        LastModifiedDate?: number;
        MfaConfiguration?: string;
        EstimatedNumberOfUsers?: number;
        LambdaConfig?: Record<string, unknown>;
        Domain?: string;
        CustomDomain?: string;
        [key: string]: unknown;
    };
}

export interface CognitoIdentityPoolResponse {
    IdentityPoolId?: string;
    IdentityPoolName?: string;
    AllowUnauthenticatedIdentities?: boolean;
    AllowClassicFlow?: boolean;
    SupportedLoginProviders?: Record<string, string>;
    DeveloperProviderName?: string;
    OpenIdConnectProviderARNs?: string[];
    CognitoIdentityProviders?: Array<{
        ProviderName?: string;
        ClientId?: string;
        ServerSideTokenCheck?: boolean;
    }>;
    SamlProviderArns?: string[];
    IdentityPoolTags?: Record<string, string>;
}

/**
 * The AWS error type of a failed Cognito request, e.g.
 * ResourceNotFoundException; undefined for anything else.
 */
export function cognitoErrorType(err: unknown): string | undefined {
    const code = (err as { code?: unknown } | null)?.code;
    return typeof code === "string" ? code : undefined;
}

/** A Cognito timestamp (seconds since the epoch) as an ISO 8601 date. */
export function isoDate(v: unknown): string | undefined {
    if (typeof v === "number") return new Date(v * 1000).toISOString();
    if (typeof v === "string") return v;
    return undefined;
}

/** Whether err says the thing asked for does not exist. */
export function isNotFound(err: unknown): boolean {
    return cognitoErrorType(err) === "ResourceNotFoundException" || httpFailure(err)?.status === 404;
}

/**
 * How a Cognito action may be sent again after a failure that leaves
 * unknown whether it was carried out: reads, updates (which replace the
 * whole configuration) and deletes are harmless to repeat; creates are not.
 */
function methodFor(action: string): string {
    if (/^(Describe|List|Get)/.test(action)) return "GET";
    if (/^(Update|Set|Add|Tag|Untag)/.test(action)) return "PUT";
    if (/^Delete/.test(action)) return "DELETE";
    return "POST";
}

/** One band of a tiered price: units from begin to end cost price each. */
export interface PriceTier {
    begin: number;
    end: number;
    price: number;
}

/** Tiered prices and where they came from. */
export interface PriceTiers {
    tiers: PriceTier[];
    source: string;
}

/**
 * Cognito prices (USD, us-east-1) used when the AWS Price List API cannot be
 * read. From the public price list for AmazonCognito
 * (pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AmazonCognito/current/us-east-1/index.json)
 * and https://aws.amazon.com/cognito/pricing/, both read 2026-12-10. Bands
 * count billable units, i.e. after the free tier: CognitoLiteOperation's
 * first band (0-90,000) is MAUs 10,001-100,000.
 */
export const FALLBACK_PRICES: Record<string, PriceTier[]> = {
    CognitoLiteOperation: [
        { begin: 0, end: 90000, price: 0.0055 },
        { begin: 90000, end: 990000, price: 0.0046 },
        { begin: 990000, end: 9990000, price: 0.00325 },
        { begin: 9990000, end: Infinity, price: 0.0025 },
    ],
    // Lite pricing for pools created before the 2024-11-22 tiers (50,000 free MAUs).
    CognitoUserPoolsOperation: [
        { begin: 0, end: 50000, price: 0.0055 },
        { begin: 50000, end: 950000, price: 0.0046 },
        { begin: 950000, end: 9950000, price: 0.00325 },
        { begin: 9950000, end: Infinity, price: 0.0025 },
    ],
    CognitoEssentialsOperation: [{ begin: 0, end: Infinity, price: 0.015 }],
    CognitoPlusOperation: [{ begin: 0, end: Infinity, price: 0.02 }],
    // SAML/OIDC federated MAUs on Lite, after 50 free.
    CognitoEnterpriseOperation: [{ begin: 0, end: Infinity, price: 0.015 }],
    // Advanced security features (threat protection add-on); no free tier.
    CognitoASFOperation: [
        { begin: 0, end: 50000, price: 0.05 },
        { begin: 50000, end: 100000, price: 0.035 },
        { begin: 100000, end: 1000000, price: 0.02 },
        { begin: 1000000, end: 10000000, price: 0.015 },
        { begin: 10000000, end: Infinity, price: 0.01 },
    ],
    // Client credentials (M2M) token requests; no free tier.
    CognitoUserPoolsM2MTokenOp: [
        { begin: 0, end: 250000, price: 0.00225 },
        { begin: 250000, end: 5000000, price: 0.0015 },
        { begin: 5000000, end: Infinity, price: 0.001125 },
    ],
};

/** The cost of units under tiered prices. */
export function tieredCost(units: number, tiers: PriceTier[]): number {
    let cost = 0;
    for (const t of tiers) {
        if (units <= t.begin) break;
        cost += (Math.min(units, t.end) - t.begin) * t.price;
    }
    return cost;
}

/** The OnDemand price bands of a Price List API GetProducts answer. */
export function parsePriceTiers(body: string): PriceTier[] {
    const data = JSON.parse(body);
    const tiers: PriceTier[] = [];
    for (const item of data.PriceList ?? []) {
        const product = typeof item === "string" ? JSON.parse(item) : item;
        const terms = product?.terms?.OnDemand ?? {};
        for (const term of Object.values(terms) as { priceDimensions?: Record<string, any> }[]) {
            for (const dim of Object.values(term.priceDimensions ?? {})) {
                const price = parseFloat(dim.pricePerUnit?.USD ?? "");
                const begin = parseFloat(dim.beginRange ?? "0");
                const end = dim.endRange === "Inf" || dim.endRange === undefined ? Infinity : parseFloat(dim.endRange);
                if (isNaN(price) || isNaN(begin) || isNaN(end)) continue;
                tiers.push({ begin, end, price });
            }
        }
    }
    tiers.sort((a, b) => a.begin - b.begin);
    return tiers;
}

function failure(message: string, kind: string, status: number, url: string, body: string, headers: Record<string, string>, code?: string): Error {
    const err = new Error(message) as Error & Record<string, unknown>;
    err.kind = kind;
    err.status = status;
    err.method = "POST";
    err.url = url;
    err.body = body;
    err.headers = headers;
    if (code) err.code = code;
    return err;
}

export abstract class AWSCognitoEntity<
    TDefinition extends AWSCognitoDefinition,
    TState extends AWSCognitoState
> extends MonkEntity<TDefinition, TState> {

    protected region!: string;

    protected override before(): void {
        // AWS credentials are already injected into the aws built-in module
        this.region = this.definition.region;
    }

    /**
     * Sends one request to a Cognito JSON API and returns its JSON. A
     * failure is thrown as an Error that monkec/resilience understands,
     * with the AWS error type as code (and in the message).
     */
    protected cognitoRequest(service: "cognito-idp" | "cognito-identity", target: string, action: string, body: Record<string, unknown>): Record<string, unknown> {
        if (!this.region) throw new Error("region is required");
        const url = `https://${service}.${this.region}.amazonaws.com/`;
        const response = aws.post(url, {
            service,
            region: this.region,
            headers: {
                "Content-Type": "application/x-amz-json-1.1",
                "X-Amz-Target": `${target}.${action}`,
            },
            body: JSON.stringify(body ?? {}),
            timeout: 30000,
        });
        if (!response.statusCode) {
            throw failure(`${service} ${action} failed: ${response.error || "no response"}`, "transport", 0, url, "", {});
        }
        const headers = (response.headers ?? {}) as Record<string, string>;
        if (response.statusCode >= 300) {
            let type: string | undefined;
            let message = "";
            try {
                const parsed = JSON.parse(response.body || "{}");
                type = parsed.__type;
                message = parsed.message ?? parsed.Message ?? "";
            } catch (_e) {
                message = (response.body || "").slice(0, 200);
            }
            if (typeof type === "string" && type.indexOf("#") >= 0) type = type.slice(type.indexOf("#") + 1);
            const text = `${service} ${action} failed: ${response.statusCode}${type ? ` ${type}` : ""}${message ? `: ${message}` : ""}`;
            throw failure(text, "status", response.statusCode, url, response.body ?? "", headers, type);
        }
        if (!response.body) return {};
        try {
            const parsed = JSON.parse(response.body);
            if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
            return parsed as Record<string, unknown>;
        } catch (_e) {
            throw failure(`${service} ${action} answered with a body that is not JSON`, "malformed", response.statusCode, url, response.body, headers);
        }
    }

    /**
     * Sends a Cognito action, retrying what is safe to retry: throttling
     * always, and failures that may have gone through for actions that are
     * harmless to repeat.
     */
    private sendWithRetry(service: "cognito-idp" | "cognito-identity", target: string, action: string, body: Record<string, unknown>): Record<string, unknown> {
        const method = methodFor(action);
        return retry(() => this.cognitoRequest(service, target, action, body), {
            when: (e) => isRetryable(e, method) || cognitoErrorType(e) === "TooManyRequestsException",
            what: `${service} ${action}`,
            budgetMs: 20000,
        });
    }

    /** Makes a request to the Cognito Identity Provider API (user pools). */
    protected makeCognitoIdpRequest(action: string, body: Record<string, unknown> = {}): Record<string, unknown> {
        return this.sendWithRetry("cognito-idp", "AWSCognitoIdentityProviderService", action, body);
    }

    /** Makes a request to the Cognito Identity API (identity pools). */
    protected makeCognitoIdentityRequest(action: string, body: Record<string, unknown> = {}): Record<string, unknown> {
        return this.sendWithRetry("cognito-identity", "AWSCognitoIdentityService", action, body);
    }

    /**
     * The price bands of a Cognito operation (a Price List "operation"
     * attribute, e.g. CognitoEssentialsOperation) in this region, from the
     * AWS Price List API; FALLBACK_PRICES (us-east-1) when it cannot be read.
     */
    protected priceTiers(operation: string, extra: Record<string, string> = {}): PriceTiers {
        const fallback = (why: string): PriceTiers => ({
            tiers: FALLBACK_PRICES[operation] ?? [],
            source: `built-in us-east-1 prices from aws.amazon.com/cognito/pricing, 2026-12-10 (${why})`,
        });
        const filters = [
            { Type: "TERM_MATCH", Field: "serviceCode", Value: "AmazonCognito" },
            { Type: "TERM_MATCH", Field: "regionCode", Value: this.region },
            { Type: "TERM_MATCH", Field: "operation", Value: operation },
        ];
        for (const [field, value] of Object.entries(extra)) filters.push({ Type: "TERM_MATCH", Field: field, Value: value });
        try {
            const response = aws.post("https://api.pricing.us-east-1.amazonaws.com/", {
                service: "pricing",
                region: "us-east-1",
                headers: {
                    "Content-Type": "application/x-amz-json-1.1",
                    "X-Amz-Target": "AWSPriceListService.GetProducts",
                },
                body: JSON.stringify({ ServiceCode: "AmazonCognito", Filters: filters, MaxResults: 10 }),
                timeout: 30000,
            });
            if (response.statusCode !== 200) return fallback(`Price List API answered ${response.statusCode || response.error || "nothing"}`);
            const tiers = parsePriceTiers(response.body || "{}");
            if (tiers.length === 0 || !tiers.some((t) => t.price > 0)) return fallback(`Price List API has no ${operation} price for ${this.region}`);
            return { tiers, source: "AWS Price List API" };
        } catch (_e) {
            return fallback("Price List API answer could not be read");
        }
    }

    /** Finds a User Pool by name, following ListUserPools pages. */
    protected checkUserPoolExists(poolName: string): CognitoUserPoolResponse | null {
        let nextToken: string | undefined = undefined;
        do {
            const body: Record<string, unknown> = { MaxResults: 60 };
            if (nextToken) body.NextToken = nextToken;
            const response = this.makeCognitoIdpRequest("ListUserPools", body) as { UserPools?: { Name?: string; Id?: string }[]; NextToken?: string };
            for (const pool of response.UserPools ?? []) {
                if (pool.Name === poolName && pool.Id) {
                    const found = this.checkUserPoolExistsById(pool.Id);
                    if (found) return found;
                }
            }
            nextToken = response.NextToken;
        } while (nextToken);
        return null;
    }

    /** Describes a User Pool by ID; null when it does not exist. */
    protected checkUserPoolExistsById(userPoolId: string): CognitoUserPoolResponse | null {
        try {
            const response = this.makeCognitoIdpRequest("DescribeUserPool", { UserPoolId: userPoolId }) as CognitoUserPoolResponse;
            return response.UserPool ? response : null;
        } catch (error) {
            if (isNotFound(error)) return null;
            throw error;
        }
    }

    /** Finds an Identity Pool by name. */
    protected checkIdentityPoolExists(poolName: string): CognitoIdentityPoolResponse | null {
        let nextToken: string | undefined = undefined;
        do {
            const body: Record<string, unknown> = { MaxResults: 60 };
            if (nextToken) body.NextToken = nextToken;
            const response = this.makeCognitoIdentityRequest("ListIdentityPools", body) as { IdentityPools?: { IdentityPoolName?: string; IdentityPoolId?: string }[]; NextToken?: string };
            for (const pool of response.IdentityPools ?? []) {
                if (pool.IdentityPoolName === poolName) {
                    return this.makeCognitoIdentityRequest("DescribeIdentityPool", { IdentityPoolId: pool.IdentityPoolId }) as CognitoIdentityPoolResponse;
                }
            }
            nextToken = response.NextToken;
        } while (nextToken);
        return null;
    }

    /**
     * Deletes a User Pool (only if we created it). A pool that is already
     * gone counts as deleted.
     */
    protected deleteUserPool(userPoolId: string): void {
        if (this.state.existing) {
            return;
        }
        try {
            this.makeCognitoIdpRequest("DeleteUserPool", { UserPoolId: userPoolId });
        } catch (error) {
            if (isNotFound(error)) return;
            throw error;
        }
    }

    /**
     * Deletes an Identity Pool (only if we created it). A pool that is
     * already gone counts as deleted.
     */
    protected deleteIdentityPool(identityPoolId: string): void {
        if (this.state.existing) {
            return;
        }
        try {
            this.makeCognitoIdentityRequest("DeleteIdentityPool", { IdentityPoolId: identityPoolId });
        } catch (error) {
            if (isNotFound(error)) return;
            throw error;
        }
    }
}
