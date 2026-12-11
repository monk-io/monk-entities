// The adoption rule (doc/resilience.md) for every aws-cognito entity that
// finds existing resources, against the fakes in fake-cognito.ts: someone
// else's resource is refused without adopt: true, used as it is with it, and
// one whose create answer was lost is the entity's own.
//
// User pools and identity pools carry the monk.io/owner tag. Clients,
// resource servers, groups, domains and identity providers can't be tagged:
// for them, anything found before the create is someone else's.
import { Test } from "monk/test";
import { adoptionContract } from "../../monkec/test/adoption.ts";
import { UserPool } from "../user-pool.ts";
import { UserPoolClient } from "../user-pool-client.ts";
import { ResourceServer } from "../resource-server.ts";
import { UserGroup } from "../user-group.ts";
import { UserPoolDomain } from "../user-pool-domain.ts";
import { IdentityProvider } from "../identity-provider.ts";
import { IdentityPool } from "../identity-pool.ts";
import { cognito, identityApi, addIdentityPool, writes } from "./fake-cognito.ts";

const POOL_ID = "us-east-1_Shop00001";

let api: any;
let ids: any;

function aws(t: Test): void {
    t.provider("aws", { Access: "AKIAEXAMPLE", Secret: "secret" });
}

/** The fakes, with a user pool that belongs to someone else (the parent of the pool's parts). */
function setup(t: Test): void {
    aws(t);
    api = t.use(cognito);
    api.state.pools.set(POOL_ID, {
        Id: POOL_ID, Name: "shop-users", Arn: `arn:aws:cognito-idp:us-east-1:123456789012:userpool/${POOL_ID}`,
        LambdaConfig: {}, MfaConfiguration: "OFF", UserPoolTags: { "monk.io/owner": "templates/local/shop/users" },
    });
}

/** Makes the next call of a cognito-idp action go through with its answer lost. */
function loseNext(action: string): (t: Test) => void {
    return (_t) => api.fault("POST /", "lost", { times: 1, when: (req: any) => String(req.headers["X-Amz-Target"] ?? "").endsWith(`.${action}`) });
}

adoptionContract("a User Pool", {
    entity: UserPool,
    definition: { region: "us-east-1", pool_name: "orders-users" },
    setup,
    foreign: (_t) => {
        api.state.pools.set("us-east-1_Theirs001", { Id: "us-east-1_Theirs001", Name: "orders-users", LambdaConfig: {}, MfaConfiguration: "OFF", UserPoolTags: { "monk.io/owner": "someone-else" } });
    },
    exists: (_t) => [...api.state.pools.values()].some((p: any) => p.Name === "orders-users"),
    writes: (_t) => writes(api.state.actions),
    loseCreate: loseNext("CreateUserPool"),
});

adoptionContract("a User Pool Client", {
    entity: UserPoolClient,
    definition: { region: "us-east-1", user_pool_id: POOL_ID, client_name: "shop-web", generate_secret: false },
    setup,
    foreign: (_t) => {
        api.state.clients.set("theirclient0000000001", { UserPoolId: POOL_ID, ClientId: "theirclient0000000001", ClientName: "shop-web" });
    },
    exists: (_t) => [...api.state.clients.values()].some((c: any) => c.ClientName === "shop-web"),
    writes: (_t) => writes(api.state.actions),
    loseCreate: loseNext("CreateUserPoolClient"),
});

adoptionContract("a resource server", {
    entity: ResourceServer,
    definition: { region: "us-east-1", user_pool_id: POOL_ID, identifier: "api", name: "Shop API", scopes: [{ scope_name: "read", scope_description: "Read" }] },
    setup,
    foreign: (_t) => {
        api.state.servers.set(`${POOL_ID}/api`, { UserPoolId: POOL_ID, Identifier: "api", Name: "Their API", Scopes: [] });
    },
    exists: (_t) => api.state.servers.has(`${POOL_ID}/api`),
    writes: (_t) => writes(api.state.actions),
    loseCreate: loseNext("CreateResourceServer"),
});

adoptionContract("a user group", {
    entity: UserGroup,
    definition: { region: "us-east-1", user_pool_id: POOL_ID, group_name: "admin", precedence: 1 },
    setup,
    foreign: (_t) => {
        api.state.groups.set(`${POOL_ID}/admin`, { UserPoolId: POOL_ID, GroupName: "admin", Precedence: 5 });
    },
    exists: (_t) => api.state.groups.has(`${POOL_ID}/admin`),
    writes: (_t) => writes(api.state.actions),
    loseCreate: loseNext("CreateGroup"),
});

adoptionContract("a User Pool domain", {
    entity: UserPoolDomain,
    definition: { region: "us-east-1", user_pool_id: POOL_ID, domain: "shop-auth" },
    setup,
    foreign: (_t) => {
        api.state.domains.set("shop-auth", { Domain: "shop-auth", UserPoolId: POOL_ID, Status: "ACTIVE", Version: "1" });
    },
    exists: (_t) => api.state.domains.has("shop-auth"),
    writes: (_t) => writes(api.state.actions),
    loseCreate: loseNext("CreateUserPoolDomain"),
});

adoptionContract("an identity provider", {
    entity: IdentityProvider,
    definition: {
        region: "us-east-1", user_pool_id: POOL_ID, provider_name: "Google", provider_type: "Google",
        provider_details: { client_id: "google-client", client_secret: "google-secret", authorize_scopes: "openid email" },
    },
    setup,
    foreign: (_t) => {
        api.state.providers.set(`${POOL_ID}/Google`, { UserPoolId: POOL_ID, ProviderName: "Google", ProviderType: "Google", ProviderDetails: { client_id: "theirs" } });
    },
    exists: (_t) => api.state.providers.has(`${POOL_ID}/Google`),
    writes: (_t) => writes(api.state.actions),
    loseCreate: loseNext("CreateIdentityProvider"),
});

adoptionContract("an Identity Pool", {
    entity: IdentityPool,
    definition: { region: "us-east-1", identity_pool_name: "shop-identities", auto_create_roles: false },
    setup: (t) => { aws(t); ids = t.use(identityApi); },
    foreign: (_t) => { addIdentityPool(ids.state, "shop-identities", "someone-else"); },
    exists: (_t) => [...ids.state.pools.values()].some((p: any) => p.IdentityPoolName === "shop-identities"),
    writes: (_t) => writes(ids.state.actions),
    loseCreate: (_t) => ids.fault("POST /", "lost", { times: 1, when: (req: any) => String(req.headers["X-Amz-Target"] ?? "").endsWith(".CreateIdentityPool") }),
});
