import { AWSAPIGatewayEntity, AWSAPIGatewayDefinition, AWSAPIGatewayState } from "./api-gateway-base.ts";
import { action } from "monkec/base";
import { ensureCreated, ensureOwned, leaveAdopted, OWNER_TAG, deleteIfExists, httpFailure } from "monkec/resilience";
import cli from "cli";
import aws from "cloud/aws";

/**
 * A JWT authorizer of an HTTP API, e.g. one that accepts tokens issued by a
 * Cognito user pool to some of its app clients.
 * @interface JwtAuthorizerDefinition
 */
export interface JwtAuthorizerDefinition {
    /**
     * @description Authorizer name, unique within the API; routes refer to it by this name
     */
    name: string;
    /**
     * @description Token issuer URL, e.g. https://cognito-idp.us-east-1.amazonaws.com/us-east-1_AbCdEf123
     */
    issuer: string;
    /**
     * @description Accepted audiences: a token passes if its `aud` (or Cognito access token `client_id`) claim is one of these, e.g. Cognito app client IDs
     */
    audience: string[];
    /**
     * @description Where the token is read from
     * @default "$request.header.Authorization"
     */
    identity_source?: string;
}

/**
 * CORS configuration of an HTTP API. API Gateway then answers preflight
 * (OPTIONS) requests itself and adds the CORS headers to responses.
 * @interface CorsDefinition
 */
export interface CorsDefinition {
    /**
     * @description Allowed origins, e.g. https://app.example.com; "*" allows any
     */
    allow_origins?: string[];
    /**
     * @description Allowed methods, e.g. GET, POST; "*" allows any
     */
    allow_methods?: string[];
    /**
     * @description Allowed request headers, including custom ones such as Idempotency-Key; "*" allows any
     */
    allow_headers?: string[];
    /**
     * @description Response headers the browser may read
     */
    expose_headers?: string[];
    /**
     * @description How long, in seconds, browsers may cache a preflight response
     */
    max_age?: number;
    /**
     * @description Whether requests may carry credentials (cookies, Authorization); not allowed with origin "*"
     */
    allow_credentials?: boolean;
}

/**
 * Definition interface for AWS API Gateway entity.
 * Configures API properties including protocol type (HTTP/WebSocket) and routes.
 * @interface APIGatewayDefinition
 */
export interface APIGatewayDefinition extends AWSAPIGatewayDefinition {
    /** @description API name. An API with this name that someone else made is refused unless `adopt` is set */
    name: string;
    /** @description Protocol type */
    protocol_type: "HTTP" | "WEBSOCKET";
    /**
     * @description Routes, each `{ path, method, integration: { type: lambda, function: <function ARN> } }`,
     * optionally with `authorizer` (name of an entry in `authorizers`), `authorization_scopes` (list of scopes
     * the token must have one of) and `authorization_type` (`NONE` keeps the route public, `JWT` needs `authorizer`).
     * Routes without an authorizer are public.
     */
    routes?: any;
    /** @description Tags for the API */
    tags?: Record<string, string>;
    /**
     * @description JWT authorizers (HTTP APIs only). Routes use one by naming it in their `authorizer` field.
     */
    authorizers?: JwtAuthorizerDefinition[];
    /**
     * @description CORS configuration (HTTP APIs only). Removing it later removes the API's CORS configuration.
     */
    cors?: CorsDefinition;
    /**
     * @description Whether to allow API Gateway to invoke the routes' Lambda functions (adds a resource policy statement to each function, removed on delete)
     * @default true
     */
    manage_lambda_permissions?: boolean;
    /**
     * @description Use an API of this name that someone else made, as it is: Monk never changes its routes, CORS, authorizers or stages, or deletes it. Without it, such an API is refused
     */
    adopt?: boolean;
}

/**
 * An authorizer this entity manages.
 * @interface AuthorizerRef
 */
export interface AuthorizerRef {
    /** @description Authorizer name */
    name: string;
    /** @description Authorizer ID */
    authorizer_id: string;
}

/**
 * A Lambda resource policy statement this entity added.
 * @interface LambdaPermissionRef
 */
export interface LambdaPermissionRef {
    /** @description Function ARN */
    function_arn: string;
    /** @description Statement ID in the function's resource policy */
    statement_id: string;
}

/**
 * State interface for AWS API Gateway entity.
 * Contains runtime information about the created API.
 * @interface APIGatewayState
 */
export interface APIGatewayState extends AWSAPIGatewayState {
    /** @description API name */
    name?: string;
    /** @description Protocol type (HTTP or WEBSOCKET) */
    protocol_type?: string;
    /** @description JWT authorizers managed by this entity */
    authorizers?: AuthorizerRef[];
    /** @description Whether this entity set the API's CORS configuration */
    cors_managed?: boolean;
    /** @description Lambda permissions added so that API Gateway may invoke the routes' functions */
    lambda_permissions?: LambdaPermissionRef[];
}

interface RouteDef {
    path: string;
    method: string;
    integration: { type: string; function: string };
    authorizer?: string;
    authorization_scopes?: string[];
    authorization_type?: string;
}

const DEFAULT_IDENTITY_SOURCE = "$request.header.Authorization";

function sameSet(a: string[] | undefined, b: string[] | undefined, fold = false): boolean {
    const norm = (l: string[] | undefined) => [...(l ?? [])].map((v) => (fold ? String(v).toLowerCase() : String(v))).sort();
    const x = norm(a);
    const y = norm(b);
    return x.length === y.length && x.every((v, i) => v === y[i]);
}

function stringList(v: unknown): string[] | undefined {
    if (v === undefined || v === null) return undefined;
    if (Array.isArray(v)) return v.map((x) => String(x));
    if (typeof v === "object") return Object.values(v as Record<string, unknown>).map((x) => String(x));
    return [String(v)];
}

/** Lambda function ARN parts: arn:<partition>:lambda:<region>:<account>:function:<name>[:qualifier] */
function parseFunctionArn(arn: string): { partition: string; region: string; account: string } | null {
    const p = arn.split(":");
    if (p.length < 7 || p[0] !== "arn" || p[2] !== "lambda" || p[5] !== "function") return null;
    return { partition: p[1], region: p[3], account: p[4] };
}

/**
 * @description AWS API Gateway entity.
 * Creates and manages Amazon API Gateway HTTP APIs and WebSocket APIs.
 * Supports Lambda integrations with automatic route configuration and auto-deploy stages,
 * JWT authorizers (e.g. Cognito user pools) per route, CORS, and the Lambda permissions
 * API Gateway needs to invoke the routes' functions.
 *
 * ## Secrets
 * - Reads: none (authenticated via AWS provider)
 * - Writes: none
 *
 * ## State Fields for Composition
 * - `state.api_id` - API ID for management operations
 * - `state.api_endpoint` - Invoke URL for API requests
 * - `state.name` - API name
 *
 * ## Composing with Other Entities
 * Works with:
 * - `aws-lambda/lambda-function` - Backend integrations for API routes
 * - `aws-cognito/user-pool` - JWT authorizers for authentication (issuer + app client IDs)
 * - `aws-iam/role` - IAM authorization for API access
 */
export class APIGateway extends AWSAPIGatewayEntity<APIGatewayDefinition, APIGatewayState> {

    protected getApiName(): string {
        return this.definition.name;
    }

    private isHttp(): boolean {
        return String(this.definition.protocol_type).toUpperCase() !== "WEBSOCKET";
    }

    private getConfiguredRoutes(): RouteDef[] {
        const defAny: any = this.definition as any;
        const raw: any = defAny?.routes;

        const list: any[] = [];
        // 1) If routes is present, accept array or object map
        if (raw) {
            if (Array.isArray(raw)) {
                list.push(...raw);
            } else if (typeof raw === "object") {
                list.push(...Object.values(raw));
            }
        }

        // 2) Also accept top-level marshalled keys: routes!0, routes!1, ...
        if (defAny && typeof defAny === "object") {
            const routeKeys = Object.keys(defAny)
                .filter(k => /^routes!\d+$/.test(k))
                .sort((a, b) => parseInt(a.split("!")[1]) - parseInt(b.split("!")[1]));
            for (const k of routeKeys) {
                list.push(defAny[k]);
            }
        }

        const normalized: RouteDef[] = [];
        for (const item of list) {
            if (!item || typeof item !== "object") continue;

            const path = item.path ?? item.Path ?? item.route ?? item.Route ?? item.uri;
            const method = item.method ?? item.Method ?? item.httpMethod ?? item.verb;
            const integration = item.integration ?? item.Integration ?? item.target;
            const integrationFunction = integration?.function ?? integration?.Function ?? integration?.lambdaArn ?? integration?.lambda ?? integration?.arn;

            if (typeof path === "string" && path && typeof method === "string" && integrationFunction) {
                const authorizer = item.authorizer ?? item.authorizer_name;
                const authType = item.authorization_type ?? item.authorizationType;
                normalized.push({
                    path: path,
                    method: String(method).toUpperCase(),
                    integration: { type: "lambda", function: String(integrationFunction) },
                    authorizer: authorizer ? String(authorizer) : undefined,
                    authorization_scopes: stringList(item.authorization_scopes ?? item.authorizationScopes),
                    authorization_type: authType ? String(authType).toUpperCase() : undefined,
                });
            }
        }

        cli.output(`[aws-api-gateway] configured routes count: ${normalized.length}`);
        return normalized;
    }

    private configuredAuthorizers(): JwtAuthorizerDefinition[] {
        return (this.definition.authorizers ?? []) as JwtAuthorizerDefinition[];
    }

    /** Refuses a definition the API would refuse, before anything is changed. */
    private validate(routes: RouteDef[]): void {
        const authorizers = this.configuredAuthorizers();
        if (!this.isHttp()) {
            if (this.definition.cors) throw new Error("cors is only supported for HTTP APIs");
            if (authorizers.length > 0) throw new Error("JWT authorizers are only supported for HTTP APIs");
        }
        const names = new Set<string>();
        for (const a of authorizers) {
            if (!a.name) throw new Error("every authorizer needs a name");
            if (names.has(a.name)) throw new Error(`authorizer ${a.name} is defined twice`);
            names.add(a.name);
            if (!a.issuer) throw new Error(`authorizer ${a.name} needs an issuer`);
            if (!a.audience || a.audience.length === 0) throw new Error(`authorizer ${a.name} needs at least one audience`);
        }
        for (const r of routes) {
            const key = `${r.method} ${r.path}`;
            if (r.authorization_type && r.authorization_type !== "NONE" && r.authorization_type !== "JWT") {
                throw new Error(`route ${key}: authorization_type must be NONE or JWT`);
            }
            if (r.authorization_type === "JWT" && !r.authorizer) {
                throw new Error(`route ${key}: authorization_type JWT needs an authorizer`);
            }
            if (r.authorizer && r.authorization_type !== "NONE" && !names.has(r.authorizer)) {
                throw new Error(`route ${key}: authorizer ${r.authorizer} is not in authorizers`);
            }
        }
    }

    private findApiByName(name: string): Record<string, any> | null {
        const items = this.v2List("/v2/apis");
        return items.find(i => (i.Name || i.name) === name) ?? null;
    }

    private corsBody(): Record<string, any> | undefined {
        const c = this.definition.cors;
        if (!c) return undefined;
        const body: Record<string, any> = {};
        if (c.allow_origins) body.allowOrigins = [...c.allow_origins];
        if (c.allow_methods) body.allowMethods = [...c.allow_methods];
        if (c.allow_headers) body.allowHeaders = [...c.allow_headers];
        if (c.expose_headers) body.exposeHeaders = [...c.expose_headers];
        if (c.max_age !== undefined) body.maxAge = Number(c.max_age);
        if (c.allow_credentials !== undefined) body.allowCredentials = !!c.allow_credentials;
        return body;
    }

    private createApi(): Record<string, any> {
        // API Gateway v2 CreateApi:
        // - HTTP: requires Name, ProtocolType only (no RouteSelectionExpression, no Protocol)
        // - WEBSOCKET: requires RouteSelectionExpression
        const body: Record<string, any> = {
            name: this.definition.name,
            protocolType: String(this.definition.protocol_type).toUpperCase(),
        };
        const tags: Record<string, string> = { ...(this.definition.tags ?? {}) };
        // Says which entity made the API, so a create step that fails after
        // the API was made knows it as its own on the next run.
        if (this.path) tags[OWNER_TAG] = this.path;
        if (Object.keys(tags).length > 0) {
            body.tags = tags;
        }
        if (!this.isHttp()) {
            body.routeSelectionExpression = "$request.body.action";
        }
        const cors = this.corsBody();
        if (cors) body.corsConfiguration = cors;
        const res = this.v2("POST", "/v2/apis", body);
        if (!(res.ApiId ?? res.apiId)) {
            throw new Error("[aws-api-gateway] CreateApi did not return ApiId");
        }
        return res;
    }

    // ==================== CORS ====================

    private reconcileCors(apiId: string): void {
        const desired = this.corsBody();
        if (desired) {
            const api = this.v2("GET", `/v2/apis/${encodeURIComponent(apiId)}`);
            const cur = api.corsConfiguration ?? api.CorsConfiguration ?? {};
            const same = sameSet(cur.allowOrigins, desired.allowOrigins)
                && sameSet(cur.allowMethods, desired.allowMethods, true)
                && sameSet(cur.allowHeaders, desired.allowHeaders, true)
                && sameSet(cur.exposeHeaders, desired.exposeHeaders, true)
                && (cur.maxAge ?? undefined) === desired.maxAge
                && (cur.allowCredentials ?? undefined) === desired.allowCredentials;
            if (!same) {
                cli.output(`[aws-api-gateway] setting CORS configuration`);
                this.v2("PATCH", `/v2/apis/${encodeURIComponent(apiId)}`, { corsConfiguration: desired });
            }
            this.state.cors_managed = true;
        } else if (this.state.cors_managed) {
            cli.output(`[aws-api-gateway] removing CORS configuration`);
            deleteIfExists(() => { this.v2("DELETE", `/v2/apis/${encodeURIComponent(apiId)}/cors`); });
            this.state.cors_managed = false;
        }
    }

    // ==================== AUTHORIZERS ====================

    private authorizerBody(a: JwtAuthorizerDefinition): Record<string, any> {
        return {
            name: a.name,
            authorizerType: "JWT",
            identitySource: [a.identity_source || DEFAULT_IDENTITY_SOURCE],
            jwtConfiguration: { issuer: a.issuer, audience: [...a.audience] },
        };
    }

    /** Creates or updates the configured authorizers; returns their IDs by name. */
    private ensureAuthorizers(apiId: string): Map<string, string> {
        const ids = new Map<string, string>();
        const desired = this.configuredAuthorizers();
        const path = `/v2/apis/${encodeURIComponent(apiId)}/authorizers`;
        const refs: AuthorizerRef[] = [];
        if (desired.length > 0 || (this.state.authorizers ?? []).length > 0) {
            const existing = this.v2List(path);
            for (const a of desired) {
                const body = this.authorizerBody(a);
                const found = existing.find((i) => (i.name ?? i.Name) === a.name);
                let id: string;
                if (found) {
                    id = String(found.authorizerId ?? found.AuthorizerId);
                    const jwt = found.jwtConfiguration ?? found.JwtConfiguration ?? {};
                    const same = (found.authorizerType ?? found.AuthorizerType) === "JWT"
                        && jwt.issuer === a.issuer
                        && sameSet(jwt.audience, a.audience)
                        && sameSet(found.identitySource ?? found.IdentitySource, body.identitySource);
                    if (!same) {
                        cli.output(`[aws-api-gateway] updating authorizer ${a.name}`);
                        this.v2("PATCH", `${path}/${encodeURIComponent(id)}`, body);
                    }
                } else {
                    const { resource } = ensureCreated({  // adoption: ok inside this entity's own API: an adopted API is never reconciled
                        find: () => this.v2List(path).find((i) => (i.name ?? i.Name) === a.name),
                        create: () => this.v2("POST", path, body),
                        what: `authorizer ${a.name}`,
                    });
                    id = String(resource.authorizerId ?? resource.AuthorizerId);
                    cli.output(`[aws-api-gateway] authorizer ${a.name}: ${id}`);
                }
                ids.set(a.name, id);
                refs.push({ name: a.name, authorizer_id: id });
            }
        }
        this.state.authorizers = refs;
        return ids;
    }

    /** Deletes authorizers this entity made that are no longer configured. */
    private removeStaleAuthorizers(apiId: string, previous: AuthorizerRef[]): void {
        const keep = new Set((this.state.authorizers ?? []).map((a) => a.authorizer_id));
        for (const old of previous) {
            if (keep.has(old.authorizer_id)) continue;
            cli.output(`[aws-api-gateway] deleting authorizer ${old.name}`);
            deleteIfExists(() => { this.v2("DELETE", `/v2/apis/${encodeURIComponent(apiId)}/authorizers/${encodeURIComponent(old.authorizer_id)}`); });
        }
    }

    // ==================== ROUTES ====================

    private resolveFunctionArn(fn: string, cache: Map<string, string>): string {
        if (fn.startsWith("arn:")) return fn;
        const hit = cache.get(fn);
        if (hit) return hit;
        const res = this.lambda("GET", `/2015-03-31/functions/${encodeURIComponent(fn)}`);
        const arn = res?.Configuration?.FunctionArn ?? res?.FunctionArn;
        if (!arn) throw new Error(`[aws-api-gateway] could not find the ARN of Lambda function ${fn}`);
        cache.set(fn, String(arn));
        return String(arn);
    }

    private ensureIntegration(apiId: string, integrationUri: string, integrations: Array<Record<string, any>>): string {
        const path = `/v2/apis/${encodeURIComponent(apiId)}/integrations`;
        const byUri = (items: Array<Record<string, any>>) => items.find(i => (i.IntegrationUri || i.integrationUri) === integrationUri);
        const found = byUri(integrations);
        if (found) {
            return String(found.IntegrationId || found.integrationId);
        }
        cli.output(`[aws-api-gateway] creating integration for ${integrationUri}`);
        const { resource } = ensureCreated({  // adoption: ok inside this entity's own API: an adopted API is never reconciled
            find: () => byUri(this.v2List(path)),
            create: () => this.v2("POST", path, {
                integrationType: "AWS_PROXY",
                integrationUri: integrationUri,
                payloadFormatVersion: "2.0",
                integrationMethod: "POST",
            }),
            what: `integration ${integrationUri}`,
        });
        integrations.push(resource);
        return String(resource.IntegrationId || resource.integrationId);
    }

    private ensureRoute(apiId: string, route: RouteDef, integrationId: string, authorizerIds: Map<string, string>, routes: Array<Record<string, any>>): void {
        const routeKey = `${route.method} ${route.path}`;
        const path = `/v2/apis/${encodeURIComponent(apiId)}/routes`;
        const target = `integrations/${integrationId}`;
        const jwt = route.authorizer !== undefined && route.authorization_type !== "NONE";
        const authorizerId = jwt ? authorizerIds.get(route.authorizer!) : undefined;
        const scopes = jwt ? (route.authorization_scopes ?? []) : [];

        const byKey = (items: Array<Record<string, any>>) => items.find(i => (i.RouteKey || i.routeKey) === routeKey);
        const found = byKey(routes);
        if (!found) {
            const body: Record<string, any> = { routeKey, target, authorizationType: jwt ? "JWT" : "NONE" };
            if (jwt) {
                body.authorizerId = authorizerId;
                if (scopes.length > 0) body.authorizationScopes = scopes;
            }
            cli.output(`[aws-api-gateway] creating route '${routeKey}' -> ${target}${jwt ? ` (JWT ${route.authorizer})` : ""}`);
            const { resource } = ensureCreated({  // adoption: ok inside this entity's own API: an adopted API is never reconciled
                find: () => byKey(this.v2List(path)),
                create: () => this.v2("POST", path, body),
                what: `route ${routeKey}`,
            });
            routes.push(resource);
            return;
        }

        const routeId = String(found.RouteId ?? found.routeId);
        const patch: Record<string, any> = {};
        if ((found.target ?? found.Target) !== target) patch.target = target;
        const curType = found.authorizationType ?? found.AuthorizationType ?? "NONE";
        if (jwt) {
            if (curType !== "JWT") patch.authorizationType = "JWT";
            if ((found.authorizerId ?? found.AuthorizerId) !== authorizerId) patch.authorizerId = authorizerId;
            if (!sameSet(found.authorizationScopes ?? found.AuthorizationScopes, scopes)) patch.authorizationScopes = scopes;
            if (Object.keys(patch).some((k) => k !== "target")) {
                patch.authorizationType = "JWT";
                patch.authorizerId = authorizerId;
            }
        } else if (curType !== "NONE") {
            patch.authorizationType = "NONE";
            // AWS refuses NONE while the route still has scopes.
            if ((found.authorizationScopes ?? found.AuthorizationScopes ?? []).length > 0) patch.authorizationScopes = [];
        }
        if (Object.keys(patch).length === 0) {
            cli.output(`[aws-api-gateway] route already up to date: ${routeKey}`);
            return;
        }
        cli.output(`[aws-api-gateway] updating route '${routeKey}': ${Object.keys(patch).join(", ")}`);
        const updated = this.v2("PATCH", `${path}/${encodeURIComponent(routeId)}`, patch);
        routes.splice(routes.indexOf(found), 1, { ...found, ...updated });
    }

    // ==================== LAMBDA PERMISSIONS ====================

    private statementId(apiId: string): string {
        return `monk-apigw-${apiId}`;
    }

    private addLambdaPermission(apiId: string, functionArn: string): LambdaPermissionRef {
        const arn = parseFunctionArn(functionArn);
        if (!arn) throw new Error(`[aws-api-gateway] not a Lambda function ARN: ${functionArn}`);
        const statementId = this.statementId(apiId);
        const sourceArn = `arn:${arn.partition}:execute-api:${this.region}:${arn.account}:${apiId}/*/*`;
        try {
            // A statement with the same ID makes AWS answer 409, which counts
            // as done, so sending it again is harmless.
            this.lambda("POST", `/2015-03-31/functions/${encodeURIComponent(functionArn)}/policy`, {
                StatementId: statementId,
                Action: "lambda:InvokeFunction",
                Principal: "apigateway.amazonaws.com",
                SourceArn: sourceArn,
            }, true, arn.region);
            cli.output(`[aws-api-gateway] allowed API Gateway to invoke ${functionArn}`);
        } catch (err) {
            // Lambda answers 409 (ResourceConflictException) for a statement ID in use.
            if (httpFailure(err)?.status !== 409 || !/already exists/i.test(String((err as Error).message))) throw err;
            cli.output(`[aws-api-gateway] API Gateway may already invoke ${functionArn}`);
        }
        return { function_arn: functionArn, statement_id: statementId };
    }

    private removeLambdaPermission(p: LambdaPermissionRef): void {
        const arn = parseFunctionArn(p.function_arn);
        const gone = !deleteIfExists(() => {
            this.lambda("DELETE", `/2015-03-31/functions/${encodeURIComponent(p.function_arn)}/policy/${encodeURIComponent(p.statement_id)}`, undefined, false, arn?.region);
        });
        cli.output(`[aws-api-gateway] ${gone ? "permission already gone" : "removed permission"} ${p.statement_id} on ${p.function_arn}`);
    }

    private reconcileLambdaPermissions(apiId: string, functionArns: string[]): void {
        const previous = this.state.lambda_permissions ?? [];
        const manage = this.definition.manage_lambda_permissions !== false;
        const current: LambdaPermissionRef[] = [];
        if (manage) {
            for (const fn of functionArns) current.push(this.addLambdaPermission(apiId, fn));
        }
        const keep = new Set(current.map((p) => `${p.function_arn} ${p.statement_id}`));
        for (const p of previous) {
            if (!keep.has(`${p.function_arn} ${p.statement_id}`)) this.removeLambdaPermission(p);
        }
        this.state.lambda_permissions = current;
    }

    // ==================== STAGE ====================

    private ensureDefaultStage(apiId: string): void {
        // Ensure default "$default" stage exists and auto-deploy enabled
        // self, not this, in arrow functions here: on the Goja in Monk 4.0.3 a
        // method like this one hands its catch this instead of the error.
        const self = this;
        const path = `/v2/apis/${encodeURIComponent(apiId)}/stages`;
        const find = () => self.v2Find(`${path}/${encodeURIComponent("$default")}`);
        try {
            ensureCreated({  // adoption: ok inside this entity's own API: an adopted API is never reconciled
                find,
                create: () => self.v2("POST", path, { stageName: "$default", autoDeploy: true }),
                what: "stage $default",
            });
        } catch (err) {
            // Someone made it meanwhile
            if (httpFailure(err)?.status !== 409) throw err;
        }
    }

    // ==================== RECONCILE ====================

    /** Brings the API's CORS, authorizers, routes, permissions and stage in line with the definition. */
    private reconcile(apiId: string, context: string): void {
        const routes = this.getConfiguredRoutes();
        this.validate(routes);
        const previousAuthorizers = [...(this.state.authorizers ?? [])];

        if (this.isHttp()) this.reconcileCors(apiId);
        const authorizerIds = this.ensureAuthorizers(apiId);

        const arns = new Map<string, string>();
        const functionArns: string[] = [];
        if (routes.length > 0) {
            const integrations = this.v2List(`/v2/apis/${encodeURIComponent(apiId)}/integrations`);
            const existingRoutes = this.v2List(`/v2/apis/${encodeURIComponent(apiId)}/routes`);
            for (const r of routes) {
                if (r.integration.type !== "lambda") continue;
                const fnArn = this.resolveFunctionArn(r.integration.function, arns);
                if (functionArns.indexOf(fnArn) < 0) functionArns.push(fnArn);
                const integrationUri = `arn:aws:apigateway:${this.definition.region}:lambda:path/2015-03-31/functions/${fnArn}/invocations`;
                const integrationId = this.ensureIntegration(apiId, integrationUri, integrations);
                this.ensureRoute(apiId, r, integrationId, authorizerIds, existingRoutes);
            }
            cli.output(`[aws-api-gateway] routes (${context}): ${JSON.stringify(existingRoutes.map(i => i.RouteKey || i.routeKey))}`);
        }

        this.removeStaleAuthorizers(apiId, previousAuthorizers);
        this.reconcileLambdaPermissions(apiId, functionArns);
        this.ensureDefaultStage(apiId);
    }

    override create(): void {
        this.validate(this.getConfiguredRoutes());
        // An API of this name is this entity's if its owner tag says so (a
        // create that failed partway); someone else's is refused unless the
        // definition adopts it, and then it is only read.
        const { resource, existing } = ensureOwned<Record<string, any>>({
            find: () => this.findApiByName(this.getApiName()),
            create: () => this.createApi(),
            ownerOf: (api) => (api.tags ?? api.Tags ?? {})[OWNER_TAG],
            owner: this.path,
            adopt: this.definition.adopt,
            ownedBefore: !!this.state.api_id && !this.state.existing,
            what: `API ${this.getApiName()}`,
        });
        this.state.existing = existing;
        this.state.api_id = String(resource.ApiId ?? resource.apiId);
        const endpoint = resource.ApiEndpoint ?? resource.apiEndpoint;
        if (endpoint) this.state.api_endpoint = String(endpoint);
        this.state.name = this.definition.name;
        this.state.protocol_type = this.definition.protocol_type;
        if (existing) return;
        this.reconcile(this.state.api_id, "after-create");
    }

    @action("sync-routes")
    syncRoutes(): void {
        if (!this.state.api_id) {
            return;
        }
        if (this.state.existing) {
            throw new Error(`API ${this.state.name ?? this.definition.name} was adopted (adopt: true); Monk doesn't change its routes`);
        }
        this.reconcile(this.state.api_id, "after-sync");
    }

    override start(): void {
        if (!this.state.api_id || this.state.existing) {
            return;
        }
        this.reconcile(this.state.api_id, "after-start");
    }

    override stop(): void {
        // No-op
    }

    override update(): void {
        if (leaveAdopted(this.state.existing, `API ${this.state.name ?? this.definition.name}`, "update")) return;
        if (!this.state.api_id) {
            this.create();
            return;
        }
        this.reconcile(this.state.api_id, "after-update");
    }

    override delete(): void {
        if (leaveAdopted(this.state.existing, `API ${this.state.name ?? this.definition.name}`, "delete")) return;
        if (!this.state.api_id && !this.adoptOwnLeftover()) return;
        for (const p of this.state.lambda_permissions ?? []) {
            this.removeLambdaPermission(p);
        }
        this.state.lambda_permissions = [];
        const apiId = this.state.api_id!;
        if (!deleteIfExists(() => { this.v2("DELETE", `/v2/apis/${encodeURIComponent(apiId)}`); })) {
            cli.output(`[aws-api-gateway] API ${apiId} already deleted`);
        }
        this.state.api_id = undefined;
        this.state.api_endpoint = undefined;
        this.state.existing = false;
        this.state.authorizers = [];
        this.state.cors_managed = false;
    }

    /**
     * A create that failed after making the API keeps no state, so delete
     * would leave the API behind. This finds an API this entity made (its
     * owner tag says so) by name, with the permissions it would have added.
     */
    private adoptOwnLeftover(): boolean {
        if (!this.path) return false;
        const found = this.findApiByName(this.getApiName());
        const tags = found?.tags ?? found?.Tags ?? {};
        if (!found || tags[OWNER_TAG] !== this.path) return false;
        const apiId = String(found.ApiId ?? found.apiId);
        cli.output(`[aws-api-gateway] deleting API ${apiId}, left by a create that failed`);
        this.state.api_id = apiId;
        const arns = new Set<string>();
        for (const r of this.getConfiguredRoutes()) {
            if (r.integration.function.startsWith("arn:")) arns.add(r.integration.function);
        }
        this.state.lambda_permissions = [...arns].map((a) => ({ function_arn: a, statement_id: this.statementId(apiId) }));
        return true;
    }

    override checkReadiness(): boolean {
        if (!this.state.api_id) return false;
        try {
            const res = this.v2("GET", `/v2/apis/${encodeURIComponent(this.state.api_id)}`);
            const endpoint = res.ApiEndpoint ?? res.apiEndpoint;
            if (endpoint) this.state.api_endpoint = String(endpoint);
            return !!endpoint;
        } catch (_e) {
            return false;
        }
    }

    checkLiveness(): boolean {
        const id = this.state.api_id;
        if (!id) {
            throw new Error("API ID is missing");
        }
        const res = this.v2("GET", `/v2/apis/${encodeURIComponent(id)}`);
        const endpoint = (res as any).ApiEndpoint ?? (res as any).apiEndpoint;
        if (!endpoint) {
            throw new Error(`API ${id} has no endpoint yet`);
        }
        return true;
    }

    @action("get-endpoint")
    getEndpoint(): void {
        cli.output(this.state.api_endpoint ?? "");
    }

    @action("list-routes")
    listRoutes(): void {
        if (!this.state.api_id) {
            cli.output("[aws-api-gateway] no api_id in state");
            return;
        }
        const items = this.v2List(`/v2/apis/${encodeURIComponent(this.state.api_id)}/routes`);
        const names = new Map((this.state.authorizers ?? []).map((a) => [a.authorizer_id, a.name] as [string, string]));
        const keys = items.map(i => {
            const key = i.RouteKey || i.routeKey;
            const type = i.authorizationType ?? i.AuthorizationType ?? "NONE";
            if (type === "NONE") return key;
            const id = i.authorizerId ?? i.AuthorizerId;
            return `${key} [${type}${id ? ` ${names.get(id) ?? id}` : ""}]`;
        });
        cli.output(`[aws-api-gateway] routes (${this.state.api_id}): ${items.length}`);
        cli.output(JSON.stringify(keys, null, 2));
    }

    // ==================== COST ESTIMATION ====================

    /**
     * Parse pricing response from AWS Price List API
     */
    private parsePricingResponse(responseBody: string): number {
        try {
            const data = JSON.parse(responseBody);
            if (!data.PriceList || data.PriceList.length === 0) {
                return 0;
            }

            for (const priceItem of data.PriceList) {
                const product = typeof priceItem === 'string' ? JSON.parse(priceItem) : priceItem;
                const terms = product.terms?.OnDemand;
                if (!terms) continue;

                for (const termKey of Object.keys(terms)) {
                    const priceDimensions = terms[termKey].priceDimensions;
                    for (const dimKey of Object.keys(priceDimensions)) {
                        const pricePerUnit = parseFloat(priceDimensions[dimKey].pricePerUnit?.USD || '0');
                        if (pricePerUnit > 0) {
                            return pricePerUnit;
                        }
                    }
                }
            }
        } catch (error) {
            cli.output(`Warning: Failed to parse pricing: ${(error as Error).message}`);
        }
        return 0;
    }

    /**
     * Extract the unitOfMeasure string from the price dimension that carries a
     * non-zero price in an AWS Price List API response body. Returns a lower-cased
     * string so callers can check for keywords like "million" or "request".
     *
     * The AWS Price List API stores pricing in two ways depending on the service:
     *   - Per individual unit: pricePerUnit = 0.000001, unit = "per request"
     *   - Per bulk quantity:   pricePerUnit = 1.00,     unit = "per 1 million requests"
     *
     * Reading the unit field prevents applying a bulk-quantity multiplier when the
     * API has already expressed the price at that scale.
     *
     * Iterates all PriceList items (not just PriceList[0]) and returns the unit from
     * the same dimension that has a non-zero price, ensuring the unit always matches
     * the price returned by parsePricingResponse for the same response body.
     */
    private parsePricingUnit(responseBody: string): string {
        try {
            const data = JSON.parse(responseBody);
            if (!data.PriceList || data.PriceList.length === 0) return '';
            for (const priceItem of data.PriceList) {
                const product = typeof priceItem === 'string' ? JSON.parse(priceItem) : priceItem;
                const terms = product.terms?.OnDemand;
                if (!terms) continue;
                for (const termKey of Object.keys(terms)) {
                    const priceDimensions = terms[termKey].priceDimensions;
                    for (const dimKey of Object.keys(priceDimensions)) {
                        const dim = priceDimensions[dimKey];
                        const price = parseFloat(dim.pricePerUnit?.USD || '0');
                        if (price > 0) {
                            return (dim.unit || '').toLowerCase();
                        }
                    }
                }
            }
        } catch {
            // Ignore parse errors — caller will use the safe default (per-unit)
        }
        return '';
    }

    /**
     * Map AWS region codes to location names for Pricing API
     */
    private getRegionToLocationMap(): Record<string, string> {
        return {
            'us-east-1': 'US East (N. Virginia)',
            'us-east-2': 'US East (Ohio)',
            'us-west-1': 'US West (N. California)',
            'us-west-2': 'US West (Oregon)',
            'af-south-1': 'Africa (Cape Town)',
            'ap-east-1': 'Asia Pacific (Hong Kong)',
            'ap-south-1': 'Asia Pacific (Mumbai)',
            'ap-south-2': 'Asia Pacific (Hyderabad)',
            'ap-southeast-1': 'Asia Pacific (Singapore)',
            'ap-southeast-2': 'Asia Pacific (Sydney)',
            'ap-southeast-3': 'Asia Pacific (Jakarta)',
            'ap-southeast-4': 'Asia Pacific (Melbourne)',
            'ap-northeast-1': 'Asia Pacific (Tokyo)',
            'ap-northeast-2': 'Asia Pacific (Seoul)',
            'ap-northeast-3': 'Asia Pacific (Osaka)',
            'ca-central-1': 'Canada (Central)',
            'eu-central-1': 'EU (Frankfurt)',
            'eu-central-2': 'EU (Zurich)',
            'eu-west-1': 'EU (Ireland)',
            'eu-west-2': 'EU (London)',
            'eu-west-3': 'EU (Paris)',
            'eu-south-1': 'EU (Milan)',
            'eu-south-2': 'EU (Spain)',
            'eu-north-1': 'EU (Stockholm)',
            'il-central-1': 'Israel (Tel Aviv)',
            'me-south-1': 'Middle East (Bahrain)',
            'me-central-1': 'Middle East (UAE)',
            'sa-east-1': 'South America (Sao Paulo)'
        };
    }

    /**
     * Fetch API Gateway pricing from AWS Price List API
     */
    private fetchAPIGatewayPricing(): {
        requestPerMillion: number;
        connectionMinutePerMillion: number;
        source: string;
    } {
        const pricingRegion = 'us-east-1';
        const url = `https://api.pricing.${pricingRegion}.amazonaws.com/`;
        const location = this.getRegionToLocationMap()[this.region];
        if (!location) {
            throw new Error(`Unsupported region for API Gateway pricing: ${this.region}`);
        }

        const filters = [
            { Type: 'TERM_MATCH', Field: 'serviceCode', Value: 'AmazonApiGateway' },
            { Type: 'TERM_MATCH', Field: 'location', Value: location }
        ];

        const response = aws.post(url, {
            service: 'pricing',
            region: pricingRegion,
            headers: {
                'Content-Type': 'application/x-amz-json-1.1',
                'X-Amz-Target': 'AWSPriceListService.GetProducts'
            },
            body: JSON.stringify({
                ServiceCode: 'AmazonApiGateway',
                Filters: filters,
                MaxResults: 100
            })
        });

        if (response.statusCode !== 200) {
            throw new Error(`AWS Pricing API returned status ${response.statusCode} for API Gateway pricing`);
        }

        let requestPerMillion = 0;
        let connectionMinutePerMillion = 0;

        try {
            const data = JSON.parse(response.body);
            if (data.PriceList && data.PriceList.length > 0) {
                for (const priceItem of data.PriceList) {
                    const product = typeof priceItem === 'string' ? JSON.parse(priceItem) : priceItem;
                    const attributes = product.product?.attributes || {};
                    const usageType = (attributes.usagetype || '').toLowerCase();
                    const group = (attributes.group || '').toLowerCase();
                    const terms = product.terms?.OnDemand;
                    if (!terms) continue;

                    let pricePerUnit = 0;
                    let itemUnit = '';
                    for (const termKey of Object.keys(terms)) {
                        const priceDimensions = terms[termKey].priceDimensions;
                        for (const dimKey of Object.keys(priceDimensions)) {
                            const dim = priceDimensions[dimKey];
                            const p = parseFloat(dim.pricePerUnit?.USD || '0');
                            if (p > 0) {
                                pricePerUnit = p;
                                itemUnit = (dim.unit || '').toLowerCase();
                                break;
                            }
                        }
                        if (pricePerUnit > 0) break;
                    }

                    if (pricePerUnit <= 0) continue;

                    // The AWS Price List API returns pricePerUnit as the price for one unit.
                    // The unit field (unitOfMeasure) tells us what "one unit" is for THIS item.
                    // For API Gateway: unit is typically "per request" (individual request),
                    // so we multiply by 1,000,000 to get the per-million rate.
                    // Guard: if the unit already expresses a bulk quantity (e.g. "per 1 million"),
                    // use the price as-is to avoid a 1,000,000× overcharge.
                    const perMillionFactor = itemUnit.includes('million') ? 1 : 1_000_000;

                    // Match WebSocket connection minutes
                    if (usageType.includes('connectionminute') || group.includes('websocket-connection')) {
                        connectionMinutePerMillion = pricePerUnit * perMillionFactor;
                    }
                    // Match API requests (HTTP or WebSocket messages)
                    else if (requestPerMillion === 0 && (usageType.includes('apirequest') || usageType.includes('message') || group.includes('api-request'))) {
                        requestPerMillion = pricePerUnit * perMillionFactor;
                    }
                }
            }
        } catch {
            // Fall through to error check below
        }

        if (requestPerMillion <= 0) {
            // Fallback to the simpler parser
            const perRequest = this.parsePricingResponse(response.body);
            if (perRequest <= 0) {
                throw new Error('Could not parse API Gateway pricing from AWS Price List API response');
            }
            // parsePricingResponse returns raw pricePerUnit; apply the same unit-aware conversion.
            const fallbackUnit = this.parsePricingUnit(response.body);
            const perMillionFactor = fallbackUnit.includes('million') ? 1 : 1_000_000;
            requestPerMillion = perRequest * perMillionFactor;
        }

        return {
            requestPerMillion,
            connectionMinutePerMillion,
            source: 'AWS Price List API'
        };
    }

    /**
     * Get CloudWatch metrics for API Gateway (last 30 days)
     */
    private getAPIGatewayCloudWatchMetrics(): {
        totalRequests: number;
        connectionMinutes?: number;
    } | null {
        if (!this.state.api_id) return null;

        try {
            const endTime = new Date().toISOString();
            const startTime = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();

            const queryParams = [
                'Action=GetMetricStatistics',
                'Version=2010-08-01',
                'Namespace=AWS%2FApiGateway',
                'MetricName=Count',
                `StartTime=${encodeURIComponent(startTime)}`,
                `EndTime=${encodeURIComponent(endTime)}`,
                'Period=2592000',
                'Statistics.member.1=Sum',
                'Dimensions.member.1.Name=ApiId',
                `Dimensions.member.1.Value=${encodeURIComponent(this.state.api_id)}`
            ];

            const cwUrl = `https://monitoring.${this.region}.amazonaws.com/?${queryParams.join('&')}`;
            const response = aws.get(cwUrl, {
                service: 'monitoring',
                region: this.region
            });

            let totalRequests = 0;
            if (response.statusCode === 200) {
                const sumMatch = response.body.match(/<Sum>([\d.]+)<\/Sum>/);
                totalRequests = sumMatch ? parseFloat(sumMatch[1]) : 0;
            }

            // For WebSocket APIs, estimate connection minutes from ConnectCount × assumed
            // average session duration.
            //
            // **Known platform limitation**: AWS CloudWatch does not expose a direct
            // "connection duration" or "connection minutes" metric for API Gateway WebSocket
            // APIs.  IntegrationLatency (backend response time, typically milliseconds) was
            // previously used as a proxy, but it measures per-message latency, not session
            // lifetime — WebSocket connections typically stay open for minutes to hours, so
            // that approach underestimated connection minutes by several orders of magnitude.
            //
            // The current approach uses ConnectCount × AVG_SESSION_MINUTES (10 minutes),
            // which is a rough but order-of-magnitude-correct estimate for most workloads.
            // Users with known session durations should treat this as an approximation.
            const AVG_WEBSOCKET_SESSION_MINUTES = 10;
            const isWebSocket = String(this.state.protocol_type || this.definition.protocol_type).toUpperCase() === 'WEBSOCKET';
            let connectionMinutes: number | undefined;

            if (isWebSocket) {
                try {
                    // Fetch ConnectCount metric
                    const connectParams = [
                        'Action=GetMetricStatistics',
                        'Version=2010-08-01',
                        'Namespace=AWS%2FApiGateway',
                        'MetricName=ConnectCount',
                        `StartTime=${encodeURIComponent(startTime)}`,
                        `EndTime=${encodeURIComponent(endTime)}`,
                        'Period=2592000',
                        'Statistics.member.1=Sum',
                        'Dimensions.member.1.Name=ApiId',
                        `Dimensions.member.1.Value=${encodeURIComponent(this.state.api_id)}`
                    ];

                    const connectUrl = `https://monitoring.${this.region}.amazonaws.com/?${connectParams.join('&')}`;
                    const connectResponse = aws.get(connectUrl, {
                        service: 'monitoring',
                        region: this.region
                    });

                    if (connectResponse.statusCode === 200) {
                        const connectMatch = connectResponse.body.match(/<Sum>([\d.]+)<\/Sum>/);
                        const connectCount = connectMatch ? parseFloat(connectMatch[1]) : 0;
                        if (connectCount > 0) {
                            connectionMinutes = connectCount * AVG_WEBSOCKET_SESSION_MINUTES;
                        }
                    }
                } catch {
                    // Connection minutes not available
                }
            }

            return { totalRequests, connectionMinutes };
        } catch (error) {
            return null;
        }
    }

    /**
     * Get detailed cost estimate for the API Gateway
     */
    @action("get-cost-estimate")
    getCostEstimate(): void {
        if (!this.state.api_id) {
            throw new Error("API Gateway not created yet");
        }
        if (this.state.existing) {
            cli.output(`API ${this.state.name} was adopted (adopt: true): someone else made it and pays for it, so this entity's cost is $0.00 per month`);
            return;
        }

        const pricing = this.fetchAPIGatewayPricing();
        const isHttp = String(this.state.protocol_type || this.definition.protocol_type).toUpperCase() !== 'WEBSOCKET';

        cli.output(`\n💰 Cost Estimate for API Gateway: ${this.state.name}`);
        cli.output(`${'='.repeat(60)}`);

        cli.output(`\n📊 API Configuration:`);
        cli.output(`   API Name: ${this.state.name}`);
        cli.output(`   API ID: ${this.state.api_id}`);
        cli.output(`   Protocol: ${isHttp ? 'HTTP' : 'WebSocket'}`);
        cli.output(`   Endpoint: ${this.state.api_endpoint || 'N/A'}`);
        cli.output(`   Region: ${this.region}`);

        cli.output(`\n💵 Pricing (${pricing.source}):`);
        cli.output(`   Requests: $${pricing.requestPerMillion.toFixed(2)} per million`);
        if (!isHttp) {
            if (pricing.connectionMinutePerMillion > 0) {
                cli.output(`   Connection Minutes: $${pricing.connectionMinutePerMillion.toFixed(2)} per million`);
            } else {
                cli.output(`   Connection Minutes: Rate not available from API`);
            }
        }
        cli.output(`   First 1 million requests/month: Free (free tier, first 12 months)`);

        const metrics = this.getAPIGatewayCloudWatchMetrics();
        let totalMonthlyCost = 0;

        if (metrics) {
            const requestCost = (metrics.totalRequests / 1000000) * pricing.requestPerMillion;
            totalMonthlyCost += requestCost;

            cli.output(`\n📈 Usage (Last 30 Days from CloudWatch):`);
            cli.output(`   Total Requests: ${metrics.totalRequests.toLocaleString()}`);

            cli.output(`\n💵 Cost Breakdown:`);
            cli.output(`   Request Costs: $${requestCost.toFixed(4)}`);

            // WebSocket connection-minute cost
            if (!isHttp && pricing.connectionMinutePerMillion > 0 && metrics.connectionMinutes !== undefined && metrics.connectionMinutes > 0) {
                const connectionCost = (metrics.connectionMinutes / 1000000) * pricing.connectionMinutePerMillion;
                totalMonthlyCost += connectionCost;
                cli.output(`   Connection Minutes: ${metrics.connectionMinutes.toLocaleString()} (estimated: ConnectCount × 10 min avg session) × $${pricing.connectionMinutePerMillion.toFixed(2)}/M = $${connectionCost.toFixed(4)}`);
            } else if (!isHttp) {
                cli.output(`   Connection Minutes: Not measured from CloudWatch`);
            }
        } else {
            cli.output(`\n⚠️ CloudWatch metrics unavailable - usage costs not included`);
        }

        cli.output(`\n${'='.repeat(60)}`);
        cli.output(`💰 ESTIMATED MONTHLY COST: $${totalMonthlyCost.toFixed(2)}`);
        cli.output(`${'='.repeat(60)}`);

        cli.output(`\n📝 Notes:`);
        cli.output(`   - API Gateway is purely usage-based (no fixed monthly cost)`);
        cli.output(`   - Does not include: Data transfer, caching, custom domain names`);
    }

    /**
     * Returns cost information in standardized format for Monk's billing system.
     */
    @action("costs")
    costs(): void {
        if (!this.state.api_id || this.state.existing) {
            const result = {
                type: "aws-api-gateway",
                costs: { month: { amount: "0", currency: "USD" } }
            };
            cli.output(JSON.stringify(result));
            return;
        }

        try {
            const pricing = this.fetchAPIGatewayPricing();
            let totalMonthlyCost = 0;

            const metrics = this.getAPIGatewayCloudWatchMetrics();
            if (metrics) {
                totalMonthlyCost += (metrics.totalRequests / 1000000) * pricing.requestPerMillion;

                // WebSocket connection-minute cost
                if (metrics.connectionMinutes !== undefined && metrics.connectionMinutes > 0 && pricing.connectionMinutePerMillion > 0) {
                    totalMonthlyCost += (metrics.connectionMinutes / 1000000) * pricing.connectionMinutePerMillion;
                }
            }

            const result = {
                type: "aws-api-gateway",
                costs: { month: { amount: totalMonthlyCost.toFixed(2), currency: "USD" } }
            };
            cli.output(JSON.stringify(result));
        } catch (error) {
            const result = {
                type: "aws-api-gateway",
                costs: { month: { amount: "0", currency: "USD", error: (error as Error).message } }
            };
            cli.output(JSON.stringify(result));
        }
    }
}


