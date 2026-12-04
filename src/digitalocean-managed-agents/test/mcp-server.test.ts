// Tests for the MCP server entity, run by `monk entity test src/digitalocean-managed-agents`
// against the fake in fake-do-managed-agents.ts.
import { test, expect, Test } from "monk/test";
import { McpServer } from "../mcp-server.ts";
import { addServer } from "./fake-do-managed-agents.ts";
import { MCP_KEY, MCP_KEY_2, OAUTH_SECRET, PERMITTED, fake, server, routes, expectNoSecrets, expectUnset } from "./gateway.ts";

// ------------------------------------------------------------ mcp-server


test("an MCP server goes through its lifecycle: register, discover, enable tools, delete", (t) => {
    const api = fake(t);
    const m = server(t);
    m.create();
    m.waitReady();
    const made = api.state.mcp.get("docs");
    expect(made._apiKey).toBe(MCP_KEY);
    expect(made.credentialRefSource).toBe("secret");
    expectUnset(m.state.existing);
    expect(m.state.sync_status).toBe("ok");
    expect(m.state.enabled_tools).toEqual(["docs_search"]);
    expect(api.state.catalog.has("docs_search")).toBe(true);
    expectNoSecrets([...m.output, JSON.stringify(m.state)]);

    m.redefine({ ...m.definition, enabled_tools: ["docs_search", "get_page"], server_description: "Docs and runbooks" });
    m.update();
    expect(made.description).toBe("Docs and runbooks");
    expect(m.state.enabled_tools).toEqual(["docs_get_page", "docs_search"]);

    m.redefine({ ...m.definition });
    m.update();
    // A PUT whose answer is lost is sent again (it is idempotent); the rest not.
    if (!t.exploring) expect(routes(api.state, "PUT").length).toBe(2);
    expect(routes(api.state, "PATCH").length).toBe(1);
    expectNoSecrets([...m.output, JSON.stringify(m.state)]);

    m.waitDeleted();
    expect(api.state.mcp.size).toBe(0);
    expectUnset(m.state.server_ref);
});

test("discovery that is still running is waited for by the readiness check", (t) => {
    const api = fake(t);
    api.state.discoveryReads = 3;
    const m = server(t);
    m.create();
    // Left for the readiness check: discovery (or, if its answer was lost, the registration).
    expect(m.state.setup_pending || m.state.create_sent != null).toBe(true);
    expect(api.state.mcp.get("docs")?._tools ?? []).toHaveLength(0);
    m.waitReady();
    expectUnset(m.state.setup_pending);
    expect(m.state.enabled_tools).toEqual(["docs_search"]);
    expect(routes(api.state, "POST /action-gateway/mcp-servers/:ref/resync").length).toBe(1);
});

test("discovery that fails fails the readiness check with the reason", (t) => {
    const api = fake(t);
    api.state.unreachable.add("https://mcp.example.com/mcp");
    const m = server(t);
    m.create();
    expect(m.state.setup_pending).toBe(true);
    expect(() => m.checkReadiness()).toThrow(/failed \(failed\): dial tcp: connection refused/);
}, { explore: false }); // expects the readiness check to throw

test("changing an MCP server's endpoint is refused", (t) => {
    fake(t);
    const m = server(t);
    m.create();
    m.redefine({ ...m.definition, endpoint: "https://other.example.com/mcp" });
    expect(() => m.update()).toThrow(/can't change; delete it and create it again/);
    m.redefine({ ...m.definition, endpoint: "https://mcp.example.com/mcp", server_ref: "docs2" });
    expect(() => m.update()).toThrow(/server_ref can't change/);
    expectNoSecrets(m.output);
}, { explore: false }); // makes the lifecycle test's requests, explored there

test("a rotated MCP server key doesn't fail updates; it says it can't be applied, never the key", (t) => {
    const api = fake(t);
    const m = server(t);
    m.create();
    m.waitReady();
    t.secret("docs-mcp-key", MCP_KEY_2);
    m.update();
    expect(m.output.join("\n")).toContain("can't change the key of a registered MCP server");
    expect(api.state.mcp.get("docs")._apiKey).toBe(MCP_KEY);
    expect(JSON.stringify(m.state).includes(MCP_KEY_2)).toBe(false);
    expectNoSecrets([...m.output, JSON.stringify(m.state)]);
}, { explore: false }); // makes the lifecycle test's requests, explored there

test("a rotated OAuth client secret is rotated in place through the server's OAuth credential", (t) => {
    const api = fake(t);
    api.state.authorizedUsers.add("alice");
    const m = server(t, {
        api_key_secret_ref: undefined, auth: "connection", oauth_client_id: "client-1", oauth_client_secret_ref: "oauth-secret",
        oauth_authorize_url: "https://mcp.example.com/authorize", oauth_token_url: "https://mcp.example.com/token",
        oauth_scopes: ["read"], discovery_user_id: "alice",
    });
    m.create();
    m.waitReady();
    const cred = api.state.credentials.get(api.state.mcp.get("docs").credentialRef);
    expect(cred._clientSecret).toBe(OAUTH_SECRET);
    t.secret("oauth-secret", "oauth-client-secret-rotated-111");
    m.update();
    expect(cred._clientSecret).toBe("oauth-client-secret-rotated-111");
    m.update();
    expect(routes(api.state, "PATCH /action-gateway/provider-credentials").length).toBe(1);
    expectNoSecrets([...m.output, JSON.stringify(m.state)]);
    expect(JSON.stringify(m.state).includes("oauth-client-secret-rotated-111")).toBe(false);
}, { explore: false }); // makes the connection test's requests, explored there

test("an MCP server registration whose answer and lookups are lost is found by the readiness check, as its own", (t) => {
    const api = fake(t);
    api.fault("POST /action-gateway/mcp-servers", "lost", { times: 1 });
    api.fault("GET /action-gateway/mcp-servers/:ref", 400, { times: 3, after: 1 });
    const m = server(t);
    m.create();
    m.waitReady();
    expect(api.state.mcp.size).toBe(1);
    expectUnset(m.state.existing);
    expect(m.state.enabled_tools).toEqual(["docs_search"]);
    m.waitDeleted();
    expect(api.state.mcp.size).toBe(0);
}, { explore: false }); // injects its own faults

test("an MCP server that existed before is used, not changed, and left in place", (t) => {
    const api = fake(t);
    addServer(api.state, "docs", "https://mcp.example.com/mcp", "2026-01-01T00:00:00Z");
    const m = server(t);
    m.create();
    expect(m.state.existing).toBe(true);
    m.waitReady();
    m.redefine({ ...m.definition, server_description: "Mine now", enabled_tools: ["get_page"] });
    m.update();
    expect(routes(api.state, "PATCH").length).toBe(0);
    expect(routes(api.state, "PUT").length).toBe(0);
    expect(routes(api.state, "POST /action-gateway/mcp-servers/:ref/resync").length).toBe(0);
    m.waitDeleted();
    expect(api.state.mcp.has("docs")).toBe(true);
    expectUnset(m.state.existing);
});

test("a lost MCP server registration registers it once", (t) => {
    const api = fake(t);
    api.fault("POST /action-gateway/mcp-servers", "lost", { times: 1 });
    const m = server(t);
    m.create();
    m.waitReady();
    expect(api.state.mcp.size).toBe(1);
    expectUnset(m.state.existing);
    expect(m.state.enabled_tools).toEqual(["docs_search"]);
});

test("an MCP server deleted outside Monk is registered again on update", (t) => {
    const api = fake(t);
    const m = server(t);
    m.create();
    m.waitReady();
    api.state.mcp.delete("docs");
    m.redefine({ ...m.definition, enabled_tools: ["get_page"] });
    m.update();
    m.waitReady();
    expect(api.state.mcp.get("docs")._apiKey).toBe(MCP_KEY);
    expect(m.state.enabled_tools).toEqual(["docs_get_page"]);
});

test("an unknown tool fails clearly, naming the tools the server has", (t) => {
    fake(t);
    const m = server(t, { enabled_tools: ["nope"] });
    m.create();
    expect(m.state.setup_pending).toBe(true);
    expect(() => m.checkReadiness()).toThrow(/has no tools docs_nope \(it has docs_get_page, docs_search\)/);
}, { explore: false }); // expects the readiness check to throw

test("a connection server waits for its discovery user, without printing the consent link", (t) => {
    const api = fake(t);
    const m = server(t, {
        api_key_secret_ref: undefined, auth: "connection", oauth_client_id: "client-1", oauth_client_secret_ref: "oauth-secret",
        oauth_authorize_url: "https://mcp.example.com/authorize", oauth_token_url: "https://mcp.example.com/token",
        oauth_scopes: ["read"], discovery_user_id: "alice",
    });
    m.create();
    expect(api.state.mcp.get("docs")._clientSecret).toBe(OAUTH_SECRET);
    expect(m.state.setup_pending).toBe(true);
    expectNoSecrets([...m.output, JSON.stringify(m.state)]);
    let failure = "";
    try { m.checkReadiness(); } catch (e) { failure = String(e); }
    expect(failure).toContain("has not authorized");
    expectNoSecrets([failure]);
    api.state.authorizedUsers.add("alice");
    m.waitReady();
    expect(m.state.enabled_tools).toEqual(["docs_search"]);
}, { explore: false }); // expects a readiness check to throw until the user authorizes

test("MCP server actions list tools and resync", (t) => {
    const api = fake(t);
    const m = server(t);
    m.create();
    m.waitReady();
    api.state.remoteTools.set("https://mcp.example.com/mcp", ["get_page", "search", "list_spaces"]);
    m.do("resync");
    expect(m.output.join("\n")).toContain("docs_list_spaces\tdisabled");
    m.do("list-tools");
    expect(m.output.join("\n")).toContain("docs_search\tenabled");
    m.do("get");
    expectNoSecrets(m.output);
}, { explore: false }); // a resync in the action is resent by hand if it fails

test("an invalid MCP server fails before anything is sent", (t) => {
    const api = fake(t);
    expect(() => server(t, { server_ref: "Docs" }).create()).toThrow(/server_ref Docs is invalid/);
    expect(() => server(t, { endpoint: "http://mcp.example.com" }).create()).toThrow(/https/);
    expect(() => server(t, { credential_ref: "x/y" }).create()).toThrow(/exactly one of/);
    expect(api.state.bodies.length).toBe(0);
}, { explore: false }); // fails before any request

test("a key changed while a lost registration is pending is said to need a new registration", (t) => {
    const api = fake(t);
    api.fault("POST /action-gateway/mcp-servers", "lost", { times: 1 });
    api.fault("GET /action-gateway/mcp-servers/:ref", 404, { times: 3, after: 1 });
    const m = server(t);
    m.create();
    expect(m.state.create_sent ?? undefined).toBeDefined();
    t.secret("docs-mcp-key", MCP_KEY_2);
    m.update();
    // The server keeps the key the registration sent; the update says so.
    expect(api.state.mcp.get("docs")._apiKey).toBe(MCP_KEY);
    expect(m.output.join("\n")).toContain("still uses the old one");
    expectNoSecrets([...m.output, JSON.stringify(m.state)]);
}, { explore: false }); // injects its own faults

test("an adopted MCP server deleted outside Monk, its registration's answer lost, is the entity's own and deleted", (t) => {
    const api = fake(t);
    addServer(api.state, "docs", "https://mcp.example.com/mcp", "2026-01-01T00:00:00Z");
    const m = server(t);
    m.create();
    expect(m.state.existing).toBe(true);
    api.state.mcp.delete("docs");
    api.fault("POST /action-gateway/mcp-servers", "lost", { times: 1 });
    api.fault("GET /action-gateway/mcp-servers/:ref", 400, { times: 3, after: 2 });
    m.update();
    expect(m.state.create_sent ?? undefined).toBeDefined();
    expectUnset(m.state.existing);
    m.waitDeleted();
    expect(api.state.mcp.size).toBe(0);
}, { explore: false }); // injects its own faults
