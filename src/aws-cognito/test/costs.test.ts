// Tests for the aws-cognito cost actions (get-cost-estimate, costs), against
// the fake Cognito API and a fake AWS Price List API.
import { test, expect, Test } from "monk/test";
import { UserPool, type UserPoolDefinition } from "../user-pool.ts";
import { UserPoolClient } from "../user-pool-client.ts";
import { ResourceServer } from "../resource-server.ts";
import { cognito } from "./fake-cognito.ts";
import { pricing } from "./fake-pricing.ts";

const POOL: UserPoolDefinition = { region: "us-east-1", pool_name: "shop-users" };

function aws(t: Test) {
    t.provider("aws", { Access: "AKIAEXAMPLE", Secret: "secret" });
}

/** The amount the costs action reported. */
function monthly(output: string[]): { amount: string; currency: string; error?: string } {
    const line = output.find((l) => l.trim().startsWith("{"));
    if (!line) throw new Error(`costs printed no JSON: ${output.join("\n")}`);
    return JSON.parse(line).costs.month;
}

/** A pool whose live record is changed by set, as AWS would report it. */
function poolWith(t: Test, def: UserPoolDefinition, set: (pool: any) => void) {
    const api = t.use(cognito);
    const p = t.entity(UserPool, def);
    p.create();
    set(api.state.pools.get(p.state.user_pool_id!));
    return p;
}

test("an Essentials pool is billed for MAUs above the free tier", (t) => {
    aws(t);
    const prices = t.use(pricing);
    const p = poolWith(t, { ...POOL, estimated_monthly_active_users: 25000 }, () => {});
    p.do("costs");
    // 15,000 billable MAUs at $0.015
    expect(monthly(p.output)).toEqual({ amount: "225.00", currency: "USD" });
    if (!t.exploring) expect(prices.state.requests).toEqual(["CognitoEssentialsOperation"]);

    p.do("get-cost-estimate");
    const text = p.output.join("\n");
    expect(text).toContain("Feature plan: ESSENTIALS");
    if (!t.exploring) expect(text).toContain("Prices: AWS Price List API");
    expect(text).toContain("ESTIMATED MONTHLY COST: $225.00");
    expect(text).toContain("per AWS account, not per pool");
});

test("a Lite pool adds tiered MAUs, SAML/OIDC users and advanced security", (t) => {
    aws(t);
    t.use(pricing);
    const p = poolWith(t, { ...POOL, estimated_monthly_active_users: 150000, estimated_monthly_federated_users: 200 }, (pool) => {
        pool.UserPoolTier = "LITE";
        pool.UserPoolAddOns = { AdvancedSecurityMode: "ENFORCED" };
    });
    p.do("costs");
    // MAUs: 90,000 x 0.0055 + 50,000 x 0.0046 = 725
    // SAML/OIDC: 150 x 0.015 = 2.25
    // Advanced security on 150,200: 50,000 x 0.05 + 50,000 x 0.035 + 50,200 x 0.02 = 5,254
    expect(monthly(p.output).amount).toBe("5981.25");
});

test("an older Lite pool keeps 50,000 free MAUs, and without an estimate all users count", (t) => {
    aws(t);
    t.use(pricing);
    const p = poolWith(t, POOL, (pool) => {
        pool.UserPoolTier = "LITE";
        pool.CreationDate = 1704067200; // 2024-01-01
        pool.EstimatedNumberOfUsers = 60000;
    });
    p.do("costs");
    expect(monthly(p.output).amount).toBe("55.00"); // 10,000 x 0.0055
    p.do("get-cost-estimate");
    expect(p.output.join("\n")).toContain("legacy pricing");
    expect(p.output.join("\n")).toContain("an upper bound");
});

test("a Plus pool has no free tier and includes advanced security", (t) => {
    aws(t);
    t.use(pricing);
    const p = poolWith(t, { ...POOL, estimated_monthly_active_users: 1000 }, (pool) => {
        pool.UserPoolTier = "PLUS";
        pool.UserPoolAddOns = { AdvancedSecurityMode: "ENFORCED" };
    });
    p.do("costs");
    expect(monthly(p.output).amount).toBe("20.00");
});

test("the free tier can be left out for pools sharing an account", (t) => {
    aws(t);
    t.use(pricing);
    const p = poolWith(t, { ...POOL, estimated_monthly_active_users: 25000, apply_free_tier: false }, () => {});
    p.do("costs");
    expect(monthly(p.output).amount).toBe("375.00");
});

test("built-in prices stand in when the Price List API fails", (t) => {
    aws(t);
    const prices = t.use(pricing);
    prices.fault("POST /", 500);
    const p = poolWith(t, { ...POOL, estimated_monthly_active_users: 25000 }, () => {});
    p.do("costs");
    expect(monthly(p.output)).toEqual({ amount: "225.00", currency: "USD" });
    p.do("get-cost-estimate");
    expect(p.output.join("\n")).toContain("built-in us-east-1 prices");
}, { explore: false });

test("a pool not created yet costs nothing", (t) => {
    aws(t);
    t.use(cognito);
    const p = t.entity(UserPool, POOL);
    p.do("costs");
    expect(monthly(p.output)).toEqual({ amount: "0", currency: "USD" });
}, { explore: false });

test("a machine-to-machine client is billed per token request; a web client is free", (t) => {
    aws(t);
    t.use(pricing);
    const api = t.use(cognito);
    const p = t.entity(UserPool, POOL);
    p.create();
    const poolId = p.state.user_pool_id!;
    const r = t.entity(ResourceServer, { region: "us-east-1", user_pool_id: poolId, identifier: "api", name: "API", scopes: [{ scope_name: "read", scope_description: "Read" }] });
    r.create();

    const m2m = t.entity(UserPoolClient, {
        region: "us-east-1",
        user_pool_id: poolId,
        client_name: "backend",
        generate_secret: true,
        allowed_oauth_flows: ["client_credentials"],
        allowed_oauth_scopes: ["api/read"],
        estimated_monthly_token_requests: 300000,
    });
    m2m.create();
    m2m.do("costs");
    // 250,000 x 0.00225 + 50,000 x 0.0015
    expect(monthly(m2m.output)).toEqual({ amount: "637.50", currency: "USD" });
    m2m.do("get-cost-estimate");
    expect(m2m.output.join("\n")).toContain("ESTIMATED MONTHLY COST: $637.50");
    const secretValue = api.state.clients.get(m2m.state.client_id!).ClientSecret;
    expect(m2m.output.join("\n")).not.toContain(secretValue);

    const web = t.entity(UserPoolClient, { region: "us-east-1", user_pool_id: poolId, client_name: "web", allowed_oauth_flows: ["code"], allowed_oauth_scopes: ["openid"] });
    web.create();
    web.do("costs");
    expect(monthly(web.output)).toEqual({ amount: "0", currency: "USD" });
});
