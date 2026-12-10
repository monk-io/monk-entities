// What the Action Gateway entities' tests share (mcp-server, toolbelt,
// provider-credential): the fake, secrets, and expectations.
import { expect, Test } from "monk/test";
import { McpServer, McpServerDefinition } from "../mcp-server.ts";
import { managedAgents, ManagedAgentsState } from "./fake-do-managed-agents.ts";
export { expectUnset } from "./harness.ts";

export const MCP_KEY = "mcp-test-key-value-456";
export const MCP_KEY_2 = "mcp-test-key-value-789";
export const OAUTH_SECRET = "oauth-client-secret-value-321";
export const PROVIDER_KEY = "provider-api-key-value-654";
export const PROVIDER_KEY_2 = "provider-api-key-value-987";

export const PERMITTED = { "docs-mcp-key": true, "oauth-secret": true, "exa-key": true, "missing-ref": true };

export function fake(t: Test) {
    t.provider("digitalocean", { token: "test-token" });
    t.secret("docs-mcp-key", MCP_KEY);
    t.secret("oauth-secret", OAUTH_SECRET);
    t.secret("exa-key", PROVIDER_KEY);
    return t.use(managedAgents);
}

export const SECRETS = [MCP_KEY, MCP_KEY_2, OAUTH_SECRET, PROVIDER_KEY, PROVIDER_KEY_2, "fake-consent-token"];

export function expectNoSecrets(texts: string[]) {
    for (const v of SECRETS) for (const text of texts) expect(text.includes(v)).toBe(false);
}

export function routes(s: ManagedAgentsState, prefix: string): any[] {
    return s.bodies.filter((b) => b.route.startsWith(prefix));
}

/** The MCP server most tests register (its tools feed toolbelts). */
export function server(t: Test, extra: Partial<McpServerDefinition> = {}) {
    return t.entity(McpServer, {
        server_ref: "docs", endpoint: "https://mcp.example.com/mcp", api_key_secret_ref: "docs-mcp-key",
        server_description: "Internal docs", enabled_tools: ["search"], ...extra, "permitted-secrets": PERMITTED,
    } as any);
}
