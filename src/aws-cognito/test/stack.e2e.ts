// End-to-end: app auth run by Monk from e2e/stack.yaml: a user pool, a
// resource server with scopes, a public web client, a machine-to-machine
// client whose secret goes to a Monk secret, a hosted domain, and a probe
// container that gets an access token with the M2M client's credentials.
//
//   monk entity test --e2e src/aws-cognito
import { e2e, expect } from "monk/e2e";
import { UserPool } from "../user-pool.ts";
import { ResourceServer } from "../resource-server.ts";
import { UserPoolClient } from "../user-pool-client.ts";
import { UserPoolDomain } from "../user-pool-domain.ts";

e2e("a user pool with clients, scopes and a domain issues M2M tokens", (c) => {
    c.load("e2e/stack.yaml");
    c.run("aws-cognito-e2e/stack", { wait: false });
    c.waitReady("aws-cognito-e2e/stack", { timeout: 900 });

    const pool = c.entity(UserPool, "aws-cognito-e2e/user-pool");
    expect(pool.ready).toBe(true);
    expect(pool.state.existing ?? false).toBe(false);
    expect(pool.state.user_pool_name).toBe(`monk-entities-test-${c.id}`);
    const poolId = pool.state.user_pool_id!;
    expect(poolId).toMatch(/^us-east-1_/);
    expect(pool.state.issuer_url).toBe(`https://cognito-idp.us-east-1.amazonaws.com/${poolId}`);

    const api = c.entity(ResourceServer, "aws-cognito-e2e/api");
    expect(api.state.user_pool_id).toBe(poolId);
    expect(api.state.scope_identifiers).toEqual(["monk-entities-test-api/read", "monk-entities-test-api/write"]);

    const web = c.entity(UserPoolClient, "aws-cognito-e2e/web-client");
    expect(web.state.user_pool_id).toBe(poolId);
    expect(web.state.client_id).toBeTruthy();
    expect(web.state.client_secret_ref ?? undefined).toBeUndefined();

    // The M2M client's secret is in the Monk secret it names, never in state.
    const m2m = c.entity(UserPoolClient, "aws-cognito-e2e/m2m-client");
    expect(m2m.state.user_pool_id).toBe(poolId);
    expect(m2m.state.client_secret_ref).toBe(`monk-entities-test-m2m-${c.id}`);
    const m2mState = JSON.stringify(m2m.state);
    expect(m2mState).not.toContain("ClientSecret");
    expect(m2mState).not.toContain("client_secret\"");

    const domain = c.entity(UserPoolDomain, "aws-cognito-e2e/domain");
    expect(domain.state.status).toBe("ACTIVE");
    expect(domain.state.user_pool_id).toBe(poolId);
    expect(domain.state.token_endpoint).toBe(`https://monk-entities-test-${c.id}.auth.us-east-1.amazoncognito.com/oauth2/token`);

    // A backend gets a token with the client's id and the secret from Monk.
    c.waitLogs("aws-cognito-e2e/token-probe", "token-ok", { timeout: 600 });

    c.do("aws-cognito-e2e/user-pool", "get-pool-info");
    c.do("aws-cognito-e2e/user-pool", "get-cost-estimate");
    c.do("aws-cognito-e2e/user-pool", "costs");
    c.do("aws-cognito-e2e/m2m-client", "get-client-info");
    c.do("aws-cognito-e2e/m2m-client", "get-cost-estimate");
    c.do("aws-cognito-e2e/m2m-client", "costs");
    c.do("aws-cognito-e2e/api", "get-resource-server");
    c.do("aws-cognito-e2e/domain", "get-domain-info");
});
