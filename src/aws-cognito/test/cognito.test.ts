// Tests for the aws-cognito entities, run by `monk entity test src/aws-cognito`,
// against the fake Cognito API in fake-cognito.ts.
import { test, expect, Test } from "monk/test";
import { UserPool, type UserPoolDefinition } from "../user-pool.ts";
import { ResourceServer } from "../resource-server.ts";
import { UserPoolClient } from "../user-pool-client.ts";
import { cognito } from "./fake-cognito.ts";

const CUSTOM_MESSAGE = "arn:aws:lambda:us-east-1:123456789012:function:custom-message";
const PRE_TOKEN = "arn:aws:lambda:us-east-1:123456789012:function:pre-token";
const POST_CONFIRM = "arn:aws:lambda:us-east-1:123456789012:function:post-confirmation";

const POOL: UserPoolDefinition = {
    region: "us-east-1",
    pool_name: "shop-users",
    mfa_configuration: "OFF",
    auto_verified_attributes: ["email"],
    username_attributes: ["email"],
    password_policy: { MinimumLength: 12 },
    lambda_config: {
        custom_message: CUSTOM_MESSAGE,
        pre_token_generation_config: { lambda_arn: PRE_TOKEN, lambda_version: "V2_0" },
    },
    tags: { team: "shop" },
};

function aws(t: Test) {
    t.provider("aws", { Access: "AKIAEXAMPLE", Secret: "secret" });
}

/** A ready user pool. */
function readyPool(t: Test) {
    const p = t.entity(UserPool, POOL);
    p.create();
    p.waitReady();
    return p;
}

/** A ready resource server "api" with read and write scopes. */
function readyServer(t: Test, poolId: string) {
    const r = t.entity(ResourceServer, {
        region: "us-east-1",
        user_pool_id: poolId,
        identifier: "api",
        name: "Shop API",
        scopes: [
            { scope_name: "read", scope_description: "Read orders" },
            { scope_name: "write", scope_description: "Write orders" },
        ],
    });
    r.create();
    r.waitReady();
    return r;
}

function m2mClient(poolId: string) {
    return {
        region: "us-east-1",
        user_pool_id: poolId,
        client_name: "shop-backend",
        generate_secret: true,
        client_secret_ref: "shop-backend-client-secret",
        allowed_oauth_flows: ["client_credentials"],
        allowed_oauth_scopes: ["api/read"],
        allowed_oauth_flows_user_pool_client: true,
        access_token_validity: 1,
    };
}

test("a user pool with Lambda triggers is created, updated and deleted", (t) => {
    aws(t);
    const api = t.use(cognito);
    const p = t.entity(UserPool, POOL);
    p.create();
    p.waitReady();

    const id = p.state.user_pool_id!;
    const live = api.state.pools.get(id);
    expect(live.LambdaConfig).toEqual({
        CustomMessage: CUSTOM_MESSAGE,
        PreTokenGenerationConfig: { LambdaArn: PRE_TOKEN, LambdaVersion: "V2_0" },
    });
    expect(live.UsernameAttributes).toEqual(["email"]);
    expect(live.Policies.PasswordPolicy.MinimumLength).toBe(12);
    expect(p.state.existing).toBe(false);
    expect(p.state.user_pool_arn).toBe(`arn:aws:cognito-idp:us-east-1:123456789012:userpool/${id}`);
    expect(p.state.issuer_url).toBe(`https://cognito-idp.us-east-1.amazonaws.com/${id}`);
    expect(p.state.jwks_uri).toBe(`https://cognito-idp.us-east-1.amazonaws.com/${id}/.well-known/jwks.json`);

    // A trigger removed from the definition goes; one added comes; the
    // other settings stay, though UpdateUserPool resets what it isn't sent.
    p.redefine({ ...POOL, mfa_configuration: "OPTIONAL", lambda_config: { post_confirmation: POST_CONFIRM, custom_message: CUSTOM_MESSAGE } });
    p.update();
    const updated = api.state.pools.get(id);
    expect(updated.LambdaConfig).toEqual({ CustomMessage: CUSTOM_MESSAGE, PostConfirmation: POST_CONFIRM });
    expect(updated.MfaConfiguration).toBe("OPTIONAL");
    expect(updated.AutoVerifiedAttributes).toEqual(["email"]);
    expect(updated.UserPoolTags).toEqual({ team: "shop", "monk.io/owner": updated.UserPoolTags["monk.io/owner"] });
    expect(updated.UserPoolTags["monk.io/owner"]).toContain("user-pool");

    p.redefine({ ...POOL, lambda_config: undefined });
    p.update();
    expect(api.state.pools.get(id).LambdaConfig).toEqual({});

    p.waitDeleted();
    expect(api.state.pools.size).toBe(0);
    expect(p.state.user_pool_id).toBeFalsy();
});

test("a user pool someone else made is refused, and with adopt: true used as it is and left in place", (t) => {
    aws(t);
    const api = t.use(cognito);
    readyPool(t);
    const refused = t.entity(UserPool, { ...POOL, mfa_configuration: "ON" });
    expect(() => refused.create()).toThrow(/adopt: true/);
    const other = t.entity(UserPool, { ...POOL, mfa_configuration: "ON", adopt: true });
    other.create();
    expect(other.state.existing).toBe(true);
    other.update();
    other.do("costs");
    expect(JSON.parse(other.output[other.output.length - 1]).costs.month.amount).toBe("0");
    other.waitDeleted();
    expect(api.state.pools.size).toBe(1);
    expect([...api.state.pools.values()][0].MfaConfiguration).toBe("OFF");
}, { explore: false });

test("a user pool whose create response was lost is not created twice", (t) => {
    aws(t);
    const api = t.use(cognito);
    api.fault("POST /", "lost", { times: 1, when: (req) => (req.headers["X-Amz-Target"] ?? "").endsWith(".CreateUserPool") });
    const p = t.entity(UserPool, POOL);
    p.create();
    expect(api.state.pools.size).toBe(1);
    expect(p.state.existing).toBe(false);
}, { explore: false });

test("custom sender triggers need a KMS key", (t) => {
    aws(t);
    const api = t.use(cognito);
    const p = t.entity(UserPool, { ...POOL, lambda_config: { custom_email_sender: { lambda_arn: CUSTOM_MESSAGE } } });
    expect(() => p.create()).toThrow(/kms_key_id is required/);
    expect(api.state.pools.size).toBe(0);
}, { explore: false });

test("a resource server is created with its scopes, updated and deleted", (t) => {
    aws(t);
    const api = t.use(cognito);
    const p = readyPool(t);
    const poolId = p.state.user_pool_id!;
    const r = readyServer(t, poolId);
    expect(r.state.identifier).toBe("api");
    expect(r.state.scope_identifiers).toEqual(["api/read", "api/write"]);
    expect(api.state.servers.get(`${poolId}/api`).Scopes).toEqual([
        { ScopeName: "read", ScopeDescription: "Read orders" },
        { ScopeName: "write", ScopeDescription: "Write orders" },
    ]);

    r.redefine({ ...r.definition, name: "Orders API", scopes: [{ scope_name: "read", scope_description: "Read orders" }, { scope_name: "admin", scope_description: "Administer" }] });
    r.update();
    expect(r.state.scope_identifiers).toEqual(["api/read", "api/admin"]);
    expect(api.state.servers.get(`${poolId}/api`).Name).toBe("Orders API");

    r.waitDeleted();
    expect(api.state.servers.size).toBe(0);
});

test("a resource server's identifier cannot be changed", (t) => {
    aws(t);
    const api = t.use(cognito);
    const p = readyPool(t);
    const r = readyServer(t, p.state.user_pool_id!);
    r.redefine({ ...r.definition, identifier: "orders" });
    expect(() => r.update()).toThrow(/identifier and user pool cannot be changed/);
    expect(api.state.servers.size).toBe(1);
}, { explore: false });

test("a machine-to-machine client keeps its secret in a Monk secret, not in state", (t) => {
    aws(t);
    const api = t.use(cognito);
    const p = readyPool(t);
    const poolId = p.state.user_pool_id!;
    readyServer(t, poolId);

    const c = t.entity(UserPoolClient, m2mClient(poolId));
    c.create();
    c.waitReady();

    const live = api.state.clients.get(c.state.client_id!);
    expect(live.AllowedOAuthFlows).toEqual(["client_credentials"]);
    expect(live.AllowedOAuthScopes).toEqual(["api/read"]);
    expect(live.AllowedOAuthFlowsUserPoolClient).toBe(true);
    expect(typeof live.ClientSecret).toBe("string");
    expect(c.state.client_secret_ref).toBe("shop-backend-client-secret");
    expect(c.state.user_pool_id).toBe(poolId);
    expect(JSON.stringify(c.state)).not.toContain(live.ClientSecret);
    expect(c.output.join("\n")).not.toContain(live.ClientSecret);

    c.redefine({ ...m2mClient(poolId), allowed_oauth_scopes: ["api/read", "api/write"] });
    c.update();
    expect(api.state.clients.get(c.state.client_id!).AllowedOAuthScopes).toEqual(["api/read", "api/write"]);
    expect(api.state.clients.get(c.state.client_id!).ClientSecret).toBe(live.ClientSecret);
    expect(c.state.client_secret_ref).toBe("shop-backend-client-secret");

    c.waitDeleted();
    expect(api.state.clients.size).toBe(0);
    expect(c.state.client_secret_ref).toBeFalsy();
});

test("a public web client has no secret", (t) => {
    aws(t);
    const api = t.use(cognito);
    const p = readyPool(t);
    const c = t.entity(UserPoolClient, {
        region: "us-east-1",
        user_pool_id: p.state.user_pool_id!,
        client_name: "shop-web",
        generate_secret: false,
        explicit_auth_flows: ["ALLOW_USER_SRP_AUTH", "ALLOW_REFRESH_TOKEN_AUTH"],
        supported_identity_providers: ["COGNITO"],
        callback_urls: ["https://shop.example.com/callback"],
        allowed_oauth_flows: ["code"],
        allowed_oauth_scopes: ["openid", "email"],
    });
    c.create();
    c.waitReady();
    expect(c.state.client_secret_ref).toBeFalsy();
    const live = api.state.clients.get(c.state.client_id!);
    expect(live.ClientSecret).toBeUndefined();
    // Defaults to true when OAuth flows are set.
    expect(live.AllowedOAuthFlowsUserPoolClient).toBe(true);
});

test("client_credentials without a secret is refused before anything is made", (t) => {
    aws(t);
    const api = t.use(cognito);
    const p = readyPool(t);
    const c = t.entity(UserPoolClient, { ...m2mClient(p.state.user_pool_id!), generate_secret: false });
    expect(() => c.create()).toThrow(/needs generate_secret: true/);
    expect(api.state.clients.size).toBe(0);
}, { explore: false });

test("generate_secret cannot be changed after creation", (t) => {
    aws(t);
    const p = (() => { t.use(cognito); return readyPool(t); })();
    readyServer(t, p.state.user_pool_id!);
    const c = t.entity(UserPoolClient, m2mClient(p.state.user_pool_id!));
    c.create();
    c.redefine({ ...m2mClient(p.state.user_pool_id!), generate_secret: false, allowed_oauth_flows: [], allowed_oauth_scopes: [] });
    expect(() => c.update()).toThrow(/generate_secret cannot be changed/);
}, { explore: false });
