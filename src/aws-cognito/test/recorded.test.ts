// The aws-cognito entities against real AWS, replayed from test/recordings/
// on plain runs. Record again with:
//   set -a; . <file with AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY>; set +a
//   monk entity test --record --run recorded src/aws-cognito
import { test, expect, withJson, Test, Request } from "monk/test";
import { UserPool, type UserPoolDefinition } from "../user-pool.ts";
import { ResourceServer } from "../resource-server.ts";
import { UserPoolClient } from "../user-pool-client.ts";
import { UserPoolDomain } from "../user-pool-domain.ts";

const IDP = "https://cognito-idp.us-east-1.amazonaws.com";
const PRICING = "https://api.pricing.us-east-1.amazonaws.com";

function target(req: Request): string {
    for (const k of Object.keys(req.headers)) {
        if (k.toLowerCase() === "x-amz-target") return req.headers[k].split(".").pop() ?? "";
    }
    return "";
}

/**
 * A recording holds what Cognito answered, not what it holds: a pool or
 * client made by a create whose response was lost is in no recorded list.
 * This keeps what creates made and adds it to later lists, as Cognito would.
 */
function rememberCreated(t: Test): void {
    const pools: any[] = [];
    const clients: any[] = [];
    t.http.use(`POST ${IDP}/`, (req, next) => {
        const action = target(req);
        const resp = next();
        if (resp.status !== 200) return resp;
        if (action === "CreateUserPool" || action === "CreateUserPoolClient") {
            try {
                const body = JSON.parse(resp.body ?? "");
                if (body.UserPool?.Id) pools.push({ Id: body.UserPool.Id, Name: body.UserPool.Name });
                if (body.UserPoolClient?.ClientId) {
                    clients.push({ ClientId: body.UserPoolClient.ClientId, ClientName: body.UserPoolClient.ClientName, UserPoolId: body.UserPoolClient.UserPoolId });
                }
            } catch (_e) {
                // not JSON; nothing to remember
            }
            return resp;
        }
        if (action === "ListUserPools") {
            return withJson(resp, (body) => {
                const known = new Set((body.UserPools ?? []).map((p: any) => p.Id));
                body.UserPools = [...(body.UserPools ?? []), ...pools.filter((p) => !known.has(p.Id))];
            });
        }
        if (action === "ListUserPoolClients") {
            const poolId = req.json().UserPoolId;
            return withJson(resp, (body) => {
                const known = new Set((body.UserPoolClients ?? []).map((c: any) => c.ClientId));
                body.UserPoolClients = [...(body.UserPoolClients ?? []), ...clients.filter((c) => c.UserPoolId === poolId && !known.has(c.ClientId))];
            });
        }
        return resp;
    });
}

/**
 * A replay hands each endpoint's answers out in recorded order: when a fault
 * fails a lookup and the step runs again, the replay answers it with the
 * lookup made after the create, and the resource server, client or domain
 * would look like someone else's. These can't carry an owner tag, so on
 * replays this shows only the ones this run has created.
 */
function onlyCreated(t: Test): void {
    if (t.live) return;
    const servers = new Set<string>();
    const clients = new Set<string>();
    const domains = new Set<string>();
    t.http.use(`POST ${IDP}/`, (req, next) => {
        const action = target(req);
        const resp = next();
        const b = req.json() ?? {};
        if (!(resp.status >= 400)) {
            if (action === "CreateResourceServer") servers.add(b.Identifier);
            if (action === "CreateUserPoolClient") clients.add(b.ClientName);
            if (action === "CreateUserPoolDomain") domains.add(b.Domain);
        }
        if (resp.fault || resp.status !== 200) return resp;
        if (action === "DescribeResourceServer" && !servers.has(b.Identifier)) {
            return { ...resp, status: 400, body: JSON.stringify({ __type: "ResourceNotFoundException", message: `Resource server ${b.Identifier} does not exist.` }) };
        }
        if (action === "ListUserPoolClients") {
            return withJson(resp, (body) => { body.UserPoolClients = (body.UserPoolClients ?? []).filter((c: any) => clients.has(c.ClientName)); });
        }
        if (action === "DescribeUserPoolDomain" && !domains.has(b.Domain)) {
            return withJson(resp, (body) => { body.DomainDescription = {}; });
        }
        return resp;
    });
}

function live(t: Test) {
    t.recorded(IDP);
    t.recorded(PRICING);
    rememberCreated(t);
    onlyCreated(t);
    t.provider("aws", {
        Access: t.env("AWS_ACCESS_KEY_ID", "AKIAEXAMPLE", { secret: true }),
        Secret: t.env("AWS_SECRET_ACCESS_KEY", "secret", { secret: true }),
    });
}

/** The amount a costs action reported. */
function monthly(output: string[]): { amount: string; currency: string; error?: string } {
    const line = output.find((l) => l.trim().startsWith("{"));
    if (!line) throw new Error(`costs printed no JSON: ${output.join("\n")}`);
    return JSON.parse(line).costs.month;
}

const POOL: UserPoolDefinition = {
    region: "us-east-1",
    pool_name: "monk-entities-test-pool",
    mfa_configuration: "OFF",
    username_attributes: ["email"],
    auto_verified_attributes: ["email"],
    password_policy: { MinimumLength: 12 },
    estimated_monthly_active_users: 25000,
    tags: { purpose: "monk-entities-test" },
};

test("recorded: a user pool with a resource server, web and M2M clients and a domain", (t) => {
    live(t);
    const pool = t.entity(UserPool, POOL);
    pool.create();
    pool.waitReady();
    const poolId = pool.state.user_pool_id!;
    expect(pool.state.existing).toBe(false);
    expect(pool.state.user_pool_arn).toBe(`arn:aws:cognito-idp:us-east-1:${pool.state.user_pool_arn!.split(":")[4]}:userpool/${poolId}`);
    expect(pool.state.issuer_url).toBe(`https://cognito-idp.us-east-1.amazonaws.com/${poolId}`);

    pool.redefine({ ...POOL, mfa_configuration: "OPTIONAL", password_policy: { MinimumLength: 10 } });
    pool.update();
    pool.do("get-pool-info");
    expect(pool.output.join("\n")).toContain("Pool ID: " + poolId);

    const server = t.entity(ResourceServer, {
        region: "us-east-1",
        user_pool_id: poolId,
        identifier: "monk-entities-test-api",
        name: "monk-entities-test API",
        scopes: [
            { scope_name: "read", scope_description: "Read access" },
            { scope_name: "write", scope_description: "Write access" },
        ],
    });
    server.create();
    server.waitReady();
    expect(server.state.scope_identifiers).toEqual(["monk-entities-test-api/read", "monk-entities-test-api/write"]);

    const web = t.entity(UserPoolClient, {
        region: "us-east-1",
        user_pool_id: poolId,
        client_name: "monk-entities-test-web",
        generate_secret: false,
        explicit_auth_flows: ["ALLOW_USER_SRP_AUTH", "ALLOW_REFRESH_TOKEN_AUTH"],
        supported_identity_providers: ["COGNITO"],
        callback_urls: ["https://example.com/callback"],
        allowed_oauth_flows: ["code"],
        allowed_oauth_scopes: ["openid", "email"],
    });
    web.create();
    web.waitReady();
    expect(web.state.client_id).toBeTruthy();
    expect(web.state.client_secret_ref).toBeFalsy();

    const m2m = t.entity(UserPoolClient, {
        region: "us-east-1",
        user_pool_id: poolId,
        client_name: "monk-entities-test-m2m",
        generate_secret: true,
        client_secret_ref: "monk-entities-test-m2m-secret",
        allowed_oauth_flows: ["client_credentials"],
        allowed_oauth_scopes: ["monk-entities-test-api/read"],
        allowed_oauth_flows_user_pool_client: true,
        supported_identity_providers: ["COGNITO"],
        estimated_monthly_token_requests: 300000,
    });
    m2m.create();
    m2m.waitReady();
    // A replay answers each endpoint in recorded order: a fault that adds a
    // request to an earlier step hands later steps another step's answers.
    if (!t.exploring) expect(m2m.state.client_secret_ref).toBe("monk-entities-test-m2m-secret");
    expect(Object.keys(m2m.state)).not.toContain("client_secret");

    m2m.redefine({ ...m2m.definition, allowed_oauth_scopes: ["monk-entities-test-api/read", "monk-entities-test-api/write"] });
    if (!t.exploring) {
        m2m.update();
        m2m.do("get-oauth-config");
        expect(m2m.output.join("\n")).toContain("monk-entities-test-api/write");
    } else {
        // When a fault shifts the replay, this client may have been handed
        // the web client's answers (no secret), and update rightly refuses
        // to drop the secret. The fake-API tests cover updates under faults.
        try {
            m2m.update();
        } catch (_e) {
            // replay skew, see above
        }
        m2m.do("get-oauth-config");
    }

    const domain = t.entity(UserPoolDomain, {
        region: "us-east-1",
        user_pool_id: poolId,
        domain: "monk-entities-test-auth",
    });
    domain.create();
    domain.waitReady(60);
    // A lost look-up is retried and replayed with the look-up made after the
    // create, which finds the domain: replay skew, not adoption.
    if (!t.exploring) expect(domain.state.existing).toBe(false);

    // Costs, with prices from the real Price List API.
    pool.do("costs");
    expect(monthly(pool.output)).toEqual({ amount: "225.00", currency: "USD" });
    pool.do("get-cost-estimate");
    if (!t.exploring) expect(pool.output.join("\n")).toContain("Prices: AWS Price List API");
    m2m.do("costs");
    if (!t.exploring) expect(monthly(m2m.output)).toEqual({ amount: "637.50", currency: "USD" });
    web.do("costs");
    expect(monthly(web.output)).toEqual({ amount: "0", currency: "USD" });

    domain.waitDeleted();
    m2m.waitDeleted();
    web.waitDeleted();
    server.waitDeleted();
    pool.waitDeleted();
});
