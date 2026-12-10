// An HTTP API with a Lambda route, a JWT authorizer, CORS and the Lambda
// permission against the real API Gateway and Lambda APIs, replayed from
// test/recordings/ on plain runs.
//
// The routes need a Lambda function, which this package can't make. Record it
// again with one that answers 200 (any handler returning an object will do):
//   set -a; . <file with AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY>; set +a
//   APIGW_FUNCTION_ARN=arn:aws:lambda:us-east-1:<account>:function:monk-entities-test-apigw-fn \
//     monk entity test --record --run recorded src/aws-api-gateway
// then delete the function and replace the account ID in test/recordings/
// with 123456789012.
import { test, expect, Test, withJson } from "monk/test";
import { APIGateway, APIGatewayDefinition } from "../api-gateway.ts";

const APIGW = "https://apigateway.us-east-1.amazonaws.com";
const LAMBDA = "https://lambda.us-east-1.amazonaws.com";
// AWS reads the issuer's /.well-known/openid-configuration when the authorizer
// is created, so it must be a real OIDC issuer (a Cognito pool's issuer is
// https://cognito-idp.<region>.amazonaws.com/<pool id>).
const ISSUER = "https://accounts.google.com";

function live(t: Test) {
    t.recorded(APIGW);
    t.recorded(LAMBDA);
    t.provider("aws", {
        Access: t.env("AWS_ACCESS_KEY_ID", "AKIAEXAMPLE", { secret: true }),
        Secret: t.env("AWS_SECRET_ACCESS_KEY", "secret", { secret: true }),
    });
}

/**
 * A recording holds what AWS answered, not what it holds: an API made by a
 * create whose response was lost is in no recorded listing. On replays this
 * keeps the APIs creates made and adds them to later listings, as AWS would.
 */
function rememberCreated(t: Test): void {
    if (t.live) return;
    const created: any[] = [];
    t.http.use(`POST ${APIGW}/v2/apis`, (req, next) => {
        const resp = next();
        try {
            const api = JSON.parse(resp.body ?? "");
            if (api?.apiId) created.push({ ...api, tags: req.json().tags ?? {} });
        } catch (_e) {
            // not an API; nothing to remember
        }
        return resp;
    });
    t.http.use(`GET ${APIGW}/v2/apis`, (req, next) =>
        withJson(next(), (body) => {
            const known = new Set((body.items ?? []).map((i: any) => i.apiId));
            body.items = [...(body.items ?? []), ...created.filter((i) => !known.has(i.apiId))];
        }));
}

test("recorded: an HTTP API gets a JWT authorizer, CORS and its Lambda permission, loses the authorizer, and is deleted", (t) => {
    live(t);
    rememberCreated(t);
    const fn = t.env("APIGW_FUNCTION_ARN", "arn:aws:lambda:us-east-1:123456789012:function:monk-entities-test-apigw-fn");
    const cors = {
        allow_origins: ["https://app.example.com"],
        allow_methods: ["GET", "POST", "OPTIONS"],
        allow_headers: ["Authorization", "Content-Type", "Idempotency-Key"],
        expose_headers: ["X-Request-Id"],
        max_age: 300,
        allow_credentials: true,
    };
    const secured: APIGatewayDefinition = {
        region: "us-east-1",
        name: "monk-entities-test-api",
        protocol_type: "HTTP",
        tags: { purpose: "monk-entities-test" },
        authorizers: [{ name: "cognito", issuer: ISSUER, audience: ["monk-test-web-client", "monk-test-mobile-client"] }],
        cors,
        routes: [
            { path: "/hello", method: "GET", integration: { type: "lambda", function: fn } },
            { path: "/orders", method: "POST", integration: { type: "lambda", function: fn }, authorizer: "cognito", authorization_scopes: ["orders/write"] },
        ],
    };
    const a = t.entity(APIGateway, secured);
    a.create();
    a.waitReady(20);
    if (!t.exploring) expect(a.state.existing).toBe(false);
    expect(a.state.api_endpoint).toContain(".execute-api.us-east-1.amazonaws.com");
    expect(a.state.cors_managed).toBe(true);
    expect(a.state.authorizers!.map((x) => x.name)).toEqual(["cognito"]);
    expect(a.state.lambda_permissions).toEqual([{ function_arn: fn, statement_id: `monk-apigw-${a.state.api_id}` }]);

    a.do("list-routes");
    expect(a.output.join("\n")).toContain("POST /orders [JWT cognito]");
    expect(a.output.join("\n")).toContain('"GET /hello"');

    // Reconciling again finds everything as wanted: no changes, and AWS
    // keeps CORS as it was sent. The permission is already there (409).
    const before = t.http.requests().length;
    a.do("sync-routes");
    if (!t.exploring) {
        const made = t.http.requests().slice(before).filter((r) => /^(POST|PATCH|DELETE) /.test(r) && !r.includes("/policy"));
        expect(made).toEqual([]);
    }

    // Without the authorizer the route turns public, and the authorizer can
    // then be deleted (UpdateRoute with authorizationType NONE drops it).
    a.redefine({
        ...secured,
        authorizers: undefined,
        routes: [
            { path: "/hello", method: "GET", integration: { type: "lambda", function: fn } },
            { path: "/orders", method: "POST", integration: { type: "lambda", function: fn } },
        ],
    });
    a.update();
    expect(a.state.authorizers).toEqual([]);
    a.do("list-routes");
    expect(a.output.join("\n")).toContain('"POST /orders"');
    expect(a.output.join("\n")).not.toContain("JWT");

    a.waitDeleted();
});
