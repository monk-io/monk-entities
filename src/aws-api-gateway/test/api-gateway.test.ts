// Tests for the aws-api-gateway entity, run by `monk entity test
// src/aws-api-gateway`, against the fakes in fake-apigw.ts.
import { test, expect, Test } from "monk/test";
import { APIGateway, APIGatewayDefinition, CorsDefinition } from "../api-gateway.ts";
import { adoptionContract } from "../../monkec/test/adoption.ts";
import { apigw, lambda, addApi } from "./fake-apigw.ts";

const ORDERS = "arn:aws:lambda:us-east-1:123456789012:function:orders";
const USERS = "arn:aws:lambda:us-east-1:123456789012:function:users";
const ISSUER = "https://cognito-idp.us-east-1.amazonaws.com/us-east-1_AbCdEf123";

const BASIC: APIGatewayDefinition = {
    region: "us-east-1",
    name: "shop-api",
    protocol_type: "HTTP",
    routes: [
        { path: "/orders", method: "ANY", integration: { type: "lambda", function: ORDERS } },
    ],
};

const SECURED: APIGatewayDefinition & { cors: CorsDefinition } = {
    region: "us-east-1",
    name: "shop-api",
    protocol_type: "HTTP",
    authorizers: [
        { name: "cognito", issuer: ISSUER, audience: ["web-client", "mobile-client"] },
    ],
    cors: {
        allow_origins: ["https://shop.example.com"],
        allow_methods: ["GET", "POST", "OPTIONS"],
        allow_headers: ["Authorization", "Content-Type", "Idempotency-Key"],
        expose_headers: ["X-Request-Id"],
        max_age: 600,
        allow_credentials: true,
    },
    routes: [
        { path: "/orders", method: "POST", integration: { type: "lambda", function: ORDERS }, authorizer: "cognito", authorization_scopes: ["orders/write"] },
        { path: "/health", method: "GET", integration: { type: "lambda", function: ORDERS } },
        { path: "/users", method: "GET", integration: { type: "lambda", function: USERS }, authorizer: "cognito", authorization_type: "NONE" },
    ],
};

function aws(t: Test) {
    t.provider("aws", { Access: "AKIAEXAMPLE", Secret: "secret" });
}

function routeByKey(api: any, key: string): any {
    return [...api.routes.values()].find((r: any) => r.routeKey === key);
}

test("a basic HTTP API gets its route, stage and permission to invoke the function", (t) => {
    aws(t);
    const gw = t.use(apigw);
    const fns = t.use(lambda);
    const a = t.entity(APIGateway, BASIC);
    a.create();
    a.waitReady();

    expect(gw.state.apis.size).toBe(1);
    const api = gw.state.apis.get(a.state.api_id!)!;
    expect(a.state.api_endpoint).toBe(api.apiEndpoint);
    expect(a.state.existing).toBe(false);
    expect(api.corsConfiguration).toBe(undefined);
    expect(api.integrations.size).toBe(1);
    expect(api.stages.has("$default")).toBe(true);
    const r = routeByKey(api, "ANY /orders");
    expect(r.authorizationType).toBe("NONE");

    const statements = fns.state.policies.get("orders")!;
    expect(statements.length).toBe(1);
    expect(statements[0].Sid).toBe(`monk-apigw-${api.apiId}`);
    expect(statements[0].Principal.Service).toBe("apigateway.amazonaws.com");
    expect(statements[0].Condition.ArnLike["AWS:SourceArn"]).toBe(`arn:aws:execute-api:us-east-1:123456789012:${api.apiId}/*/*`);

    // Reconciling again changes nothing.
    a.start();
    expect(api.integrations.size).toBe(1);
    expect(api.routes.size).toBe(1);
    expect(fns.state.policies.get("orders")!.length).toBe(1);

    a.waitDeleted();
    expect(gw.state.apis.size).toBe(0);
    expect(fns.state.policies.get("orders")!.length).toBe(0);
});

test("JWT authorizers, CORS and per-route authorization are set up", (t) => {
    aws(t);
    const gw = t.use(apigw);
    const fns = t.use(lambda);
    const a = t.entity(APIGateway, SECURED);
    a.create();
    a.waitReady();

    const api = gw.state.apis.get(a.state.api_id!)!;
    expect(api.corsConfiguration).toEqual({
        allowOrigins: ["https://shop.example.com"],
        allowMethods: ["GET", "POST", "OPTIONS"],
        allowHeaders: ["Authorization", "Content-Type", "Idempotency-Key"],
        exposeHeaders: ["X-Request-Id"],
        maxAge: 600,
        allowCredentials: true,
    });
    expect(a.state.cors_managed).toBe(true);

    expect(api.authorizers.size).toBe(1);
    const auth = [...api.authorizers.values()][0];
    expect(auth.name).toBe("cognito");
    expect(auth.authorizerType).toBe("JWT");
    expect(auth.identitySource).toEqual(["$request.header.Authorization"]);
    expect(auth.jwtConfiguration).toEqual({ issuer: ISSUER, audience: ["web-client", "mobile-client"] });
    expect(a.state.authorizers).toEqual([{ name: "cognito", authorizer_id: auth.authorizerId }]);

    const orders = routeByKey(api, "POST /orders");
    expect(orders.authorizationType).toBe("JWT");
    expect(orders.authorizerId).toBe(auth.authorizerId);
    expect(orders.authorizationScopes).toEqual(["orders/write"]);
    expect(routeByKey(api, "GET /health").authorizationType).toBe("NONE");
    expect(routeByKey(api, "GET /users").authorizationType).toBe("NONE");

    // One integration per function, one permission per function.
    expect(api.integrations.size).toBe(2);
    expect(fns.state.policies.get("orders")!.length).toBe(1);
    expect(fns.state.policies.get("users")!.length).toBe(1);
    expect(a.state.lambda_permissions!.length).toBe(2);
});

test("changing authorizers, CORS and routes updates them in place", (t) => {
    aws(t);
    const gw = t.use(apigw);
    t.use(lambda);
    const a = t.entity(APIGateway, SECURED);
    a.create();
    const api = gw.state.apis.get(a.state.api_id!)!;
    const authId = [...api.authorizers.values()][0].authorizerId;

    a.redefine({
        ...SECURED,
        authorizers: [{ name: "cognito", issuer: ISSUER, audience: ["web-client", "mobile-client", "admin-client"] }],
        cors: { ...SECURED.cors, allow_headers: ["Authorization", "Content-Type", "Idempotency-Key", "X-Tenant"] },
        routes: [
            { path: "/orders", method: "POST", integration: { type: "lambda", function: ORDERS }, authorizer: "cognito" },
            { path: "/health", method: "GET", integration: { type: "lambda", function: ORDERS }, authorizer: "cognito" },
            { path: "/users", method: "GET", integration: { type: "lambda", function: USERS } },
        ],
    });
    a.update();

    const auth = api.authorizers.get(authId);
    expect(auth.jwtConfiguration.audience).toEqual(["web-client", "mobile-client", "admin-client"]);
    expect(api.authorizers.size).toBe(1);
    expect(api.corsConfiguration.allowHeaders).toEqual(["Authorization", "Content-Type", "Idempotency-Key", "X-Tenant"]);
    expect(routeByKey(api, "POST /orders").authorizationScopes).toEqual([]);
    expect(routeByKey(api, "GET /health").authorizationType).toBe("JWT");
    expect(routeByKey(api, "GET /health").authorizerId).toBe(authId);
    expect(api.routes.size).toBe(3);
});

test("removing the authorizers and CORS makes the routes public and deletes them", (t) => {
    aws(t);
    const gw = t.use(apigw);
    const fns = t.use(lambda);
    const a = t.entity(APIGateway, SECURED);
    a.create();
    const api = gw.state.apis.get(a.state.api_id!)!;

    a.redefine({
        region: "us-east-1",
        name: "shop-api",
        protocol_type: "HTTP",
        routes: [
            { path: "/orders", method: "POST", integration: { type: "lambda", function: ORDERS } },
        ],
    });
    a.update();

    expect(api.authorizers.size).toBe(0);
    expect(api.corsConfiguration).toBe(undefined);
    expect(a.state.cors_managed).toBe(false);
    expect(routeByKey(api, "POST /orders").authorizationType).toBe("NONE");
    // The users function is no longer behind the API, so its permission goes.
    expect(fns.state.policies.get("users")!.length).toBe(0);
    expect(fns.state.policies.get("orders")!.length).toBe(1);
});

test("an API with the same name someone else made is refused, and with adopt: true used as it is", (t) => {
    aws(t);
    const gw = t.use(apigw);
    const fns = t.use(lambda);
    const first = t.entity(APIGateway, BASIC);
    first.create();
    const routes = gw.state.apis.get(first.state.api_id!)!.routes.size;
    const policies = fns.state.policies.get("orders")!.length;
    const changes = gw.state.changes.length;

    const second = t.entity(APIGateway, SECURED);
    expect(() => second.create()).toThrow(/adopt: true/);

    const third = t.entity(APIGateway, { ...SECURED, adopt: true });
    third.create();
    third.waitReady();
    expect(third.state.existing).toBe(true);
    expect(third.state.api_id).toBe(first.state.api_id);
    third.update();
    expect(() => third.do("sync-routes")).toThrow(/adopted/);
    third.do("costs");
    expect(JSON.parse(third.output[third.output.length - 1]).costs.month.amount).toBe("0");
    third.waitDeleted();

    // Nothing of it was changed: no routes, CORS, authorizers or permissions, and it is still there.
    const api = gw.state.apis.get(first.state.api_id!)!;
    expect(gw.state.apis.size).toBe(1);
    expect(api.routes.size).toBe(routes);
    expect(api.authorizers.size).toBe(0);
    expect(api.corsConfiguration ?? undefined).toBe(undefined);
    expect(fns.state.policies.get("orders")!.length).toBe(policies);
    expect(gw.state.changes.length).toBe(changes);
}, { explore: false });

test("a permission that already exists counts as added", (t) => {
    aws(t);
    t.use(apigw);
    const fns = t.use(lambda);
    const a = t.entity(APIGateway, BASIC);
    a.create();
    // Readd: AddPermission answers 409, which is fine.
    a.update();
    a.do("sync-routes");
    expect(fns.state.policies.get("orders")!.length).toBe(1);
}, { explore: false });

test("permissions can be left to the user", (t) => {
    aws(t);
    t.use(apigw);
    const fns = t.use(lambda);
    const a = t.entity(APIGateway, { ...BASIC, manage_lambda_permissions: false });
    a.create();
    expect(fns.state.policies.get("orders")).toBe(undefined);
    expect(a.state.lambda_permissions).toEqual([]);
}, { explore: false });

test("a function given by name is resolved to its ARN", (t) => {
    aws(t);
    const gw = t.use(apigw);
    const fns = t.use(lambda);
    const a = t.entity(APIGateway, {
        ...BASIC,
        routes: [{ path: "/orders", method: "ANY", integration: { type: "lambda", function: "orders" } }],
    });
    a.create();
    const api = gw.state.apis.get(a.state.api_id!)!;
    expect([...api.integrations.values()][0].integrationUri).toBe(`arn:aws:apigateway:us-east-1:lambda:path/2015-03-31/functions/${ORDERS}/invocations`);
    expect(fns.state.policies.get("orders")!.length).toBe(1);
}, { explore: false });

test("bad definitions are refused before anything is made", (t) => {
    aws(t);
    const gw = t.use(apigw);
    t.use(lambda);
    const unknown = t.entity(APIGateway, {
        ...SECURED,
        routes: [{ path: "/x", method: "GET", integration: { type: "lambda", function: ORDERS }, authorizer: "missing" }],
    });
    expect(() => unknown.create()).toThrow(/authorizer missing is not in authorizers/);

    const ws = t.entity(APIGateway, { region: "us-east-1", name: "ws", protocol_type: "WEBSOCKET", cors: { allow_origins: ["*"] } });
    expect(() => ws.create()).toThrow(/only supported for HTTP APIs/);
    expect(gw.state.apis.size).toBe(0);
}, { explore: false });

test("a WebSocket API without CORS or authorizers still works", (t) => {
    aws(t);
    const gw = t.use(apigw);
    t.use(lambda);
    const ws = t.entity(APIGateway, { region: "us-east-1", name: "ws", protocol_type: "WEBSOCKET" });
    ws.create();
    expect(gw.state.apis.get(ws.state.api_id!)!.protocolType).toBe("WEBSOCKET");
}, { explore: false });

test("deleting an API that is already gone succeeds", (t) => {
    aws(t);
    const gw = t.use(apigw);
    t.use(lambda);
    const a = t.entity(APIGateway, BASIC);
    a.create();
    gw.state.apis.clear();
    a.waitDeleted();
    expect(a.state.api_id ?? undefined).toBe(undefined);
}, { explore: false });

test("an API left by a create that failed is deleted", (t) => {
    aws(t);
    const gw = t.use(apigw);
    const fns = t.use(lambda);
    gw.fault("POST /v2/apis/:api/authorizers", 400, { body: JSON.stringify({ message: "Invalid issuer" }) });
    const a = t.entity(APIGateway, SECURED);
    expect(() => a.create()).toThrow(/400/);
    expect(gw.state.apis.size).toBe(1);
    a.waitDeleted();
    expect(gw.state.apis.size).toBe(0);
    expect(fns.state.policies.get("orders") ?? []).toEqual([]);

    // Someone else's API of the same name is left alone.
    const other = t.entity(APIGateway, BASIC);
    other.create();
    const stranger = t.entity(APIGateway, BASIC);
    stranger.waitDeleted();
    expect(gw.state.apis.size).toBe(1);
}, { explore: false });

// The adoption rule (doc/resilience.md): someone else's API is refused
// without adopt: true, used as it is with it, and an API whose create answer
// was lost is this entity's.
let contractGw: any;
let contractFns: any;
adoptionContract("an HTTP API", {
    entity: APIGateway,
    definition: BASIC,
    setup: (t) => { aws(t); contractGw = t.use(apigw); contractFns = t.use(lambda); },
    foreign: (_t) => { addApi(contractGw.state, "shop-api", "someone-else"); },
    exists: (_t) => [...contractGw.state.apis.values()].some((a: any) => a.name === "shop-api"),
    writes: (_t) => contractGw.state.changes.length + contractFns.state.changes.length,
    loseCreate: (_t) => contractGw.fault("POST /v2/apis", "lost", { times: 1 }),
});
