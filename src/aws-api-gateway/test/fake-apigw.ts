// A fake API Gateway V2 API (HTTP APIs: integrations, routes, JWT
// authorizers, CORS, stages) and the part of the Lambda API that keeps
// function resource policies, for the aws-api-gateway package's tests.
import { fakeApi, json, Request, Response } from "monk/test";

export const APIGW = "https://apigateway.us-east-1.amazonaws.com";
export const LAMBDA = "https://lambda.us-east-1.amazonaws.com";

export interface FakeApi {
    apiId: string;
    name: string;
    protocolType: string;
    apiEndpoint: string;
    corsConfiguration?: any;
    tags?: Record<string, string>;
    integrations: Map<string, any>;
    routes: Map<string, any>;
    authorizers: Map<string, any>;
    stages: Map<string, any>;
}

export interface APIGWState {
    apis: Map<string, FakeApi>;
    next: number;
    /** every call that changed something: "POST /v2/apis", ... */
    changes: string[];
}

/** Records every call but GETs in changes. */
function counted(changes: string[], routes: Record<string, (req: Request) => Response>): Record<string, (req: Request) => Response> {
    const out: Record<string, (req: Request) => Response> = {};
    for (const k of Object.keys(routes)) {
        const h = routes[k];
        out[k] = k.startsWith("GET ") ? h : (req: Request) => { changes.push(k); return h(req); };
    }
    return out;
}

/** Plants an API someone else made (its owner tag names another entity, or none). */
export function addApi(s: APIGWState, name: string, owner?: string): FakeApi {
    const apiId = id(s, "x");
    const a: FakeApi = {
        apiId, name, protocolType: "HTTP", apiEndpoint: `https://${apiId}.execute-api.us-east-1.amazonaws.com`,
        tags: owner ? { "monk.io/owner": owner } : {},
        integrations: new Map(), routes: new Map(), authorizers: new Map(), stages: new Map(),
    };
    s.apis.set(apiId, a);
    return a;
}

function error(status: number, type: string, message: string): Response {
    return json(status, { message }, { "x-amzn-ErrorType": type });
}

function param(req: Request, name: string): string {
    const v = req.params[name];
    try {
        return decodeURIComponent(v);
    } catch (_e) {
        return v;
    }
}

function id(s: APIGWState, prefix: string): string {
    s.next++;
    return `${prefix}${s.next.toString(36).padStart(6, "0")}`;
}

function view(a: FakeApi): any {
    const out: any = { apiId: a.apiId, name: a.name, protocolType: a.protocolType, apiEndpoint: a.apiEndpoint, tags: a.tags ?? {} };
    if (a.corsConfiguration) out.corsConfiguration = a.corsConfiguration;
    return out;
}

function withApi(s: APIGWState, req: Request, fn: (a: FakeApi) => Response): Response {
    const a = s.apis.get(param(req, "api"));
    if (!a) return error(404, "NotFoundException", "Invalid API identifier specified");
    return fn(a);
}

export const apigw = fakeApi<APIGWState>(APIGW, () => {
    const st: APIGWState = { apis: new Map(), next: 0, changes: [] };
    return { state: st, routes: counted(st.changes, {
        "GET /v2/apis": () => json(200, { items: [...st.apis.values()].map(view) }),
        "POST /v2/apis": (req) => {
            const b = req.json();
            if (!b.name || !b.protocolType) return error(400, "BadRequestException", "name and protocolType are required");
            if (b.corsConfiguration && b.protocolType !== "HTTP") return error(400, "BadRequestException", "CORS is only supported for HTTP APIs");
            const apiId = id(st, "a");
            const a: FakeApi = {
                apiId, name: b.name, protocolType: b.protocolType,
                apiEndpoint: b.protocolType === "HTTP" ? `https://${apiId}.execute-api.us-east-1.amazonaws.com` : `wss://${apiId}.execute-api.us-east-1.amazonaws.com`,
                corsConfiguration: b.corsConfiguration, tags: b.tags,
                integrations: new Map(), routes: new Map(), authorizers: new Map(), stages: new Map(),
            };
            st.apis.set(apiId, a);
            return json(201, view(a));
        },
        "GET /v2/apis/:api": (req) => withApi(st, req, (a) => json(200, view(a))),
        "PATCH /v2/apis/:api": (req) => withApi(st, req, (a) => {
            const b = req.json();
            if (b.corsConfiguration) a.corsConfiguration = b.corsConfiguration;
            if (b.name) a.name = b.name;
            return json(200, view(a));
        }),
        "DELETE /v2/apis/:api": (req) => withApi(st, req, (a) => {
            st.apis.delete(a.apiId);
            return json(204, {});
        }),
        "DELETE /v2/apis/:api/cors": (req) => withApi(st, req, (a) => {
            if (!a.corsConfiguration) return error(404, "NotFoundException", "Unable to find Cors Configuration");
            a.corsConfiguration = undefined;
            return json(204, {});
        }),

        "GET /v2/apis/:api/integrations": (req) => withApi(st, req, (a) => json(200, { items: [...a.integrations.values()] })),
        "POST /v2/apis/:api/integrations": (req) => withApi(st, req, (a) => {
            const b = req.json();
            const integ = { integrationId: id(st, "i"), ...b };
            a.integrations.set(integ.integrationId, integ);
            return json(201, integ);
        }),

        "GET /v2/apis/:api/routes": (req) => withApi(st, req, (a) => json(200, { items: [...a.routes.values()] })),
        "POST /v2/apis/:api/routes": (req) => withApi(st, req, (a) => {
            const b = req.json();
            if ([...a.routes.values()].some((r) => r.routeKey === b.routeKey)) return error(409, "ConflictException", `Unable to create route ${b.routeKey}. A route with that key already exists.`);
            if (b.authorizationType === "JWT" && !a.authorizers.has(b.authorizerId)) return error(400, "BadRequestException", "Invalid authorizer ID specified");
            const r = { routeId: id(st, "r"), apiKeyRequired: false, authorizationType: "NONE", ...b };
            a.routes.set(r.routeId, r);
            return json(201, r);
        }),
        "PATCH /v2/apis/:api/routes/:route": (req) => withApi(st, req, (a) => {
            const r = a.routes.get(param(req, "route"));
            if (!r) return error(404, "NotFoundException", "Invalid Route identifier specified");
            const b = req.json();
            if (b.authorizationType === "NONE" && (r.authorizationScopes ?? []).length > 0 && !(Array.isArray(b.authorizationScopes) && b.authorizationScopes.length === 0)) {
                return error(400, "BadRequestException", "Invalid Route authorization type specified. Authorization Scopes are only valid for COGNITO_USER_POOLS and JWT authorization types");
            }
            Object.assign(r, b);
            if (r.authorizationType === "NONE") {
                delete r.authorizerId;
                delete r.authorizationScopes;
            } else if (!a.authorizers.has(r.authorizerId)) {
                return error(400, "BadRequestException", "Invalid authorizer ID specified");
            }
            return json(200, r);
        }),

        "GET /v2/apis/:api/authorizers": (req) => withApi(st, req, (a) => json(200, { items: [...a.authorizers.values()] })),
        "POST /v2/apis/:api/authorizers": (req) => withApi(st, req, (a) => {
            const b = req.json();
            if (b.authorizerType !== "JWT" || !b.jwtConfiguration?.issuer) return error(400, "BadRequestException", "JWT authorizers need an issuer");
            const auth = { authorizerId: id(st, "z"), ...b };
            a.authorizers.set(auth.authorizerId, auth);
            return json(201, auth);
        }),
        "PATCH /v2/apis/:api/authorizers/:auth": (req) => withApi(st, req, (a) => {
            const auth = a.authorizers.get(param(req, "auth"));
            if (!auth) return error(404, "NotFoundException", "Invalid Authorizer identifier specified");
            Object.assign(auth, req.json());
            return json(200, auth);
        }),
        "DELETE /v2/apis/:api/authorizers/:auth": (req) => withApi(st, req, (a) => {
            const authId = param(req, "auth");
            if (!a.authorizers.has(authId)) return error(404, "NotFoundException", "Invalid Authorizer identifier specified");
            if ([...a.routes.values()].some((r) => r.authorizerId === authId)) return error(409, "ConflictException", "Cannot delete authorizer, is referenced in route");
            a.authorizers.delete(authId);
            return json(204, {});
        }),

        "GET /v2/apis/:api/stages/:stage": (req) => withApi(st, req, (a) => {
            const s = a.stages.get(param(req, "stage"));
            return s ? json(200, s) : error(404, "NotFoundException", "Invalid stage identifier specified");
        }),
        "POST /v2/apis/:api/stages": (req) => withApi(st, req, (a) => {
            const b = req.json();
            if (a.stages.has(b.stageName)) return error(409, "ConflictException", `Stage already exists`);
            a.stages.set(b.stageName, { ...b });
            return json(201, b);
        }),
    }) };
});

export interface PolicyState {
    /** function name -> statements */
    policies: Map<string, any[]>;
    /** functions that exist, by name */
    functions: Set<string>;
    /** every call that changed a policy */
    changes: string[];
}

function fnName(raw: string): string {
    // name, or arn:aws:lambda:<region>:<account>:function:<name>[:qualifier]
    const p = raw.split(":");
    return p.length >= 7 && p[0] === "arn" ? p[6] : raw;
}

export const lambda = fakeApi<PolicyState>(LAMBDA, () => {
    const st: PolicyState = { policies: new Map(), functions: new Set(["orders", "users"]), changes: [] };
    const notFound = (n: string) => error(404, "ResourceNotFoundException", `Function not found: arn:aws:lambda:us-east-1:123456789012:function:${n}`);
    return { state: st, routes: counted(st.changes, {
        "GET /2015-03-31/functions/:fn": (req) => {
            const n = fnName(param(req, "fn"));
            if (!st.functions.has(n)) return notFound(n);
            return json(200, { Configuration: { FunctionName: n, FunctionArn: `arn:aws:lambda:us-east-1:123456789012:function:${n}` } });
        },
        "POST /2015-03-31/functions/:fn/policy": (req) => {
            const n = fnName(param(req, "fn"));
            if (!st.functions.has(n)) return notFound(n);
            const b = req.json();
            const list = st.policies.get(n) ?? [];
            if (list.some((s) => s.Sid === b.StatementId)) {
                return error(409, "ResourceConflictException", `The statement id (${b.StatementId}) provided already exists. Please provide a new statement id, or remove the existing statement.`);
            }
            const s: any = {
                Sid: b.StatementId, Effect: "Allow",
                Principal: { Service: b.Principal }, Action: b.Action,
                Resource: `arn:aws:lambda:us-east-1:123456789012:function:${n}`,
            };
            if (b.SourceArn) s.Condition = { ArnLike: { "AWS:SourceArn": b.SourceArn } };
            list.push(s);
            st.policies.set(n, list);
            return json(201, { Statement: JSON.stringify(s) });
        },
        "DELETE /2015-03-31/functions/:fn/policy/:sid": (req) => {
            const n = fnName(param(req, "fn"));
            if (!st.functions.has(n)) return notFound(n);
            const list = st.policies.get(n) ?? [];
            const sid = param(req, "sid");
            const at = list.findIndex((s) => s.Sid === sid);
            if (at < 0) return error(404, "ResourceNotFoundException", "No policy is associated with the given resource.");
            list.splice(at, 1);
            return json(204, {});
        },
    }) };
});
