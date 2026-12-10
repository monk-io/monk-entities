// A fake Cognito Identity Provider API (cognito-idp) for the aws-cognito
// package's tests: user pools, app clients and resource servers. Like the
// real one it is a JSON API that takes every call on one path, told apart
// by the X-Amz-Target header, and answers errors with HTTP 400 and an
// __type. UpdateUserPool and UpdateUserPoolClient reset what they are not
// sent, as AWS does.
import { fakeApi, json, Request, Response } from "monk/test";

export const IDP = "https://cognito-idp.us-east-1.amazonaws.com";
const ACCOUNT = "123456789012";

export interface CognitoState {
    pools: Map<string, any>;
    clients: Map<string, any>; // client ID -> client
    servers: Map<string, any>; // pool ID/identifier -> resource server
    next: number;
    /** The actions called, in order. */
    actions: string[];
}

function error(type: string, message: string, status = 400): Response {
    return json(status, { __type: type, message });
}

function target(req: Request): string {
    for (const k of Object.keys(req.headers)) {
        if (k.toLowerCase() === "x-amz-target") return req.headers[k].split(".").pop() ?? "";
    }
    return "";
}

/** Settings of a pool UpdateUserPool replaces: missing ones are reset. */
const POOL_MUTABLE = [
    "MfaConfiguration", "Policies", "AdminCreateUserConfig", "DeviceConfiguration", "EmailConfiguration",
    "SmsConfiguration", "AutoVerifiedAttributes", "VerificationMessageTemplate", "AccountRecoverySetting",
    "UserPoolAddOns", "UserAttributeUpdateSettings", "LambdaConfig", "UserPoolTags",
];

const CLIENT_MUTABLE = [
    "ClientName", "RefreshTokenValidity", "AccessTokenValidity", "IdTokenValidity", "TokenValidityUnits",
    "ExplicitAuthFlows", "ReadAttributes", "WriteAttributes", "SupportedIdentityProviders", "CallbackURLs",
    "LogoutURLs", "DefaultRedirectURI", "AllowedOAuthFlows", "AllowedOAuthScopes", "AllowedOAuthFlowsUserPoolClient",
    "AnalyticsConfiguration", "PreventUserExistenceErrors", "EnableTokenRevocation",
    "EnablePropagateAdditionalUserContextData", "AuthSessionValidity",
];

const STANDARD_SCOPES = ["openid", "email", "phone", "profile", "aws.cognito.signin.user.admin"];

function poolNotFound(id: string): Response {
    return error("ResourceNotFoundException", `User pool ${id} does not exist.`);
}

/** Checks a client's OAuth settings as Cognito does. */
function checkClient(s: CognitoState, poolId: string, c: any, hasSecret: boolean): Response | undefined {
    const flows: string[] = c.AllowedOAuthFlows ?? [];
    if (flows.indexOf("client_credentials") >= 0) {
        if (flows.length > 1) return error("InvalidOAuthFlowException", "client_credentials flow can not be selected along with code flow or implicit flow.");
        if (!hasSecret) return error("InvalidOAuthFlowException", "client_credentials flow can not be selected if client does not have a client secret.");
    }
    for (const scope of c.AllowedOAuthScopes ?? []) {
        if (STANDARD_SCOPES.indexOf(scope) >= 0) continue;
        const at = scope.lastIndexOf("/");
        const server = at > 0 ? s.servers.get(`${poolId}/${scope.slice(0, at)}`) : undefined;
        if (!server || !(server.Scopes ?? []).some((x: any) => x.ScopeName === scope.slice(at + 1))) {
            return error("ScopeDoesNotExistException", `Invalid scope requested: ${scope}`);
        }
    }
    return undefined;
}

function handle(s: CognitoState, req: Request): Response {
    const action = target(req);
    const b = req.json() ?? {};
    s.actions.push(action);
    const now = 1765000000 + s.next;

    switch (action) {
        case "CreateUserPool": {
            const id = `us-east-1_P${String(++s.next).padStart(7, "0")}`;
            const pool: any = { Id: id, Name: b.PoolName, Arn: `arn:aws:cognito-idp:us-east-1:${ACCOUNT}:userpool/${id}`, CreationDate: now, LastModifiedDate: now, EstimatedNumberOfUsers: 0, LambdaConfig: {}, UserPoolTier: "ESSENTIALS" };
            for (const [k, v] of Object.entries(b)) if (k !== "PoolName") pool[k] = v;
            if (!pool.MfaConfiguration) pool.MfaConfiguration = "OFF";
            s.pools.set(id, pool);
            return json(200, { UserPool: pool });
        }
        case "DescribeUserPool": {
            const pool = s.pools.get(b.UserPoolId);
            return pool ? json(200, { UserPool: pool }) : poolNotFound(b.UserPoolId);
        }
        case "ListUserPools": {
            if (!b.MaxResults) return error("InvalidParameterException", "MaxResults is required");
            return json(200, { UserPools: [...s.pools.values()].map((p) => ({ Id: p.Id, Name: p.Name, LambdaConfig: p.LambdaConfig })) });
        }
        case "UpdateUserPool": {
            const pool = s.pools.get(b.UserPoolId);
            if (!pool) return poolNotFound(b.UserPoolId);
            for (const k of POOL_MUTABLE) delete pool[k];
            for (const [k, v] of Object.entries(b)) if (k !== "UserPoolId") pool[k] = v;
            if (!pool.MfaConfiguration) pool.MfaConfiguration = "OFF";
            if (!pool.LambdaConfig) pool.LambdaConfig = {};
            pool.LastModifiedDate = now;
            return json(200, {});
        }
        case "DeleteUserPool": {
            if (!s.pools.has(b.UserPoolId)) return poolNotFound(b.UserPoolId);
            s.pools.delete(b.UserPoolId);
            for (const [k, c] of [...s.clients.entries()]) if (c.UserPoolId === b.UserPoolId) s.clients.delete(k);
            for (const k of [...s.servers.keys()]) if (k.startsWith(`${b.UserPoolId}/`)) s.servers.delete(k);
            return json(200, {});
        }

        case "CreateUserPoolClient": {
            if (!s.pools.has(b.UserPoolId)) return poolNotFound(b.UserPoolId);
            const bad = checkClient(s, b.UserPoolId, b, b.GenerateSecret === true);
            if (bad) return bad;
            const id = `client${String(++s.next).padStart(20, "0")}`;
            const c: any = { UserPoolId: b.UserPoolId, ClientId: id, CreationDate: now, LastModifiedDate: now };
            for (const [k, v] of Object.entries(b)) if (k !== "UserPoolId" && k !== "GenerateSecret") c[k] = v;
            if (b.GenerateSecret) c.ClientSecret = `fake-client-secret-${id}`;
            s.clients.set(id, c);
            return json(200, { UserPoolClient: c });
        }
        case "DescribeUserPoolClient": {
            const c = s.clients.get(b.ClientId);
            if (!c || c.UserPoolId !== b.UserPoolId) return error("ResourceNotFoundException", `User pool client ${b.ClientId} does not exist.`);
            return json(200, { UserPoolClient: c });
        }
        case "ListUserPoolClients": {
            if (!s.pools.has(b.UserPoolId)) return poolNotFound(b.UserPoolId);
            const list = [...s.clients.values()].filter((c) => c.UserPoolId === b.UserPoolId).map((c) => ({ ClientId: c.ClientId, ClientName: c.ClientName, UserPoolId: c.UserPoolId }));
            return json(200, { UserPoolClients: list });
        }
        case "UpdateUserPoolClient": {
            const c = s.clients.get(b.ClientId);
            if (!c || c.UserPoolId !== b.UserPoolId) return error("ResourceNotFoundException", `User pool client ${b.ClientId} does not exist.`);
            if ("GenerateSecret" in b) return error("InvalidParameterException", "GenerateSecret cannot be updated");
            const bad = checkClient(s, b.UserPoolId, b, !!c.ClientSecret);
            if (bad) return bad;
            for (const k of CLIENT_MUTABLE) delete c[k];
            for (const [k, v] of Object.entries(b)) if (k !== "UserPoolId" && k !== "ClientId") c[k] = v;
            c.LastModifiedDate = now;
            return json(200, { UserPoolClient: c });
        }
        case "DeleteUserPoolClient": {
            const c = s.clients.get(b.ClientId);
            if (!c || c.UserPoolId !== b.UserPoolId) return error("ResourceNotFoundException", `User pool client ${b.ClientId} does not exist.`);
            s.clients.delete(b.ClientId);
            return json(200, {});
        }

        case "CreateResourceServer": {
            if (!s.pools.has(b.UserPoolId)) return poolNotFound(b.UserPoolId);
            const key = `${b.UserPoolId}/${b.Identifier}`;
            if (s.servers.has(key)) return error("InvalidParameterException", `${b.Identifier} already exists in user pool ${b.UserPoolId}.`);
            const server = { UserPoolId: b.UserPoolId, Identifier: b.Identifier, Name: b.Name, Scopes: b.Scopes ?? [] };
            s.servers.set(key, server);
            return json(200, { ResourceServer: server });
        }
        case "DescribeResourceServer": {
            const server = s.servers.get(`${b.UserPoolId}/${b.Identifier}`);
            return server ? json(200, { ResourceServer: server }) : error("ResourceNotFoundException", `${b.Identifier} does not exist in user pool ${b.UserPoolId}.`);
        }
        case "UpdateResourceServer": {
            const server = s.servers.get(`${b.UserPoolId}/${b.Identifier}`);
            if (!server) return error("ResourceNotFoundException", `${b.Identifier} does not exist in user pool ${b.UserPoolId}.`);
            server.Name = b.Name;
            server.Scopes = b.Scopes ?? [];
            return json(200, { ResourceServer: server });
        }
        case "DeleteResourceServer": {
            const key = `${b.UserPoolId}/${b.Identifier}`;
            if (!s.servers.has(key)) return error("ResourceNotFoundException", `${b.Identifier} does not exist in user pool ${b.UserPoolId}.`);
            s.servers.delete(key);
            return json(200, {});
        }
    }
    return error("UnknownOperationException", `unknown action ${action}`);
}

export const cognito = fakeApi(IDP, () => {
    const state: CognitoState = { pools: new Map(), clients: new Map(), servers: new Map(), next: 0, actions: [] };
    return {
        state,
        routes: {
            "POST /": (req: Request) => handle(state, req),
        },
    };
});
