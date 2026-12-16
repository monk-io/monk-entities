// The adoption contract (src/monkec/test/adoption.ts) for every entity in
// the package, run by `monk entity test src/digitalocean-managed-agents`
// against the fake in fake-do-managed-agents.ts. None of these resources
// carries an owner marker, so what tells the entity's own from someone
// else's is its state, and for a create whose answer was lost, when the
// resource was made.
import { Test } from "monk/test";
import { adoptionContract } from "../../monkec/test/adoption.ts";
import { addConfig, addServer, addToolbelt, addCredential } from "./fake-do-managed-agents.ts";
import * as harness from "./harness.ts";
import * as gateway from "./gateway.ts";
import { EnvironmentConfig, EnvironmentConfigDefinition } from "../environment-config.ts";
import { Trigger, TriggerDefinition } from "../trigger.ts";
import { Template, TemplateDefinition } from "../template.ts";
import { McpServer, McpServerDefinition } from "../mcp-server.ts";
import { Toolbelt, ToolbeltDefinition } from "../toolbelt.ts";
import { ProviderCredential, ProviderCredentialDefinition } from "../provider-credential.ts";

/** Requests that change something: every POST, PUT, PATCH and DELETE sent. */
function writes(t: Test): number {
    return t.http.requests().filter((r) => /^(POST|PUT|PATCH|DELETE) /.test(r)).length;
}

let api: any;

adoptionContract("an Environment Config", {
    entity: EnvironmentConfig,
    definition: { name: "support-agent", manifest_yaml: harness.MANIFEST, "permitted-secrets": harness.PERMITTED } as any as EnvironmentConfigDefinition,
    setup: (t) => { api = harness.fake(t); },
    foreign: (_t) => { addConfig(api.state, "support-agent", "runtime: {adapter: opencode}\n", "2026-01-01T00:00:00Z"); },
    exists: (_t) => harness.active(api.state).some((c) => c.name === "support-agent"),
    writes,
    loseCreate: (_t) => api.fault("POST /harness-runtime/configs", "lost", { times: 1 }),
});

const TRIGGER = {
    name: "repo-hook", kind: "webhook", webhook_provider: "github",
    session_template: harness.MANIFEST, prompt_template: "Review the latest push.", "permitted-secrets": harness.PERMITTED,
} as any as TriggerDefinition;

adoptionContract("a trigger", {
    entity: Trigger,
    definition: TRIGGER,
    setup: (t) => { api = harness.fake(t); },
    // Someone else's, made through the API by another instance, with its own secret.
    foreign: (t) => { t.entity(Trigger, { ...TRIGGER, webhook_secret_ref: "my-hook-secret" } as any).create(); },
    exists: (_t) => [...api.state.triggers.values()].some((x: any) => !x._deleted && x.name === "repo-hook"),
    writes,
    loseCreate: (_t) => api.fault("POST /harness-runtime/triggers", "lost", { times: 1 }),
});

const TEMPLATE: TemplateDefinition = {
    name: "agent-base", base_template: "coding-opencode", source_oci_ref: "registry.digitalocean.com/my-team/agent-base:1.0",
};

adoptionContract("a template", {
    entity: Template,
    definition: TEMPLATE,
    setup: (t) => { api = harness.fake(t); },
    foreign: (t) => { t.entity(Template, TEMPLATE).create(); },
    exists: (_t) => [...api.state.templates.values()].some((x: any) => x.name === "agent-base"),
    writes,
    loseCreate: (_t) => api.fault("POST /harness-runtime/templates", "lost", { times: 1 }),
});

adoptionContract("an MCP server", {
    entity: McpServer,
    definition: {
        server_ref: "docs", endpoint: "https://mcp.example.com/mcp", api_key_secret_ref: "docs-mcp-key",
        enabled_tools: ["search"], "permitted-secrets": gateway.PERMITTED,
    } as any as McpServerDefinition,
    setup: (t) => { api = gateway.fake(t); },
    foreign: (_t) => { addServer(api.state, "docs", "https://mcp.example.com/mcp", "2026-01-01T00:00:00Z"); },
    exists: (_t) => api.state.mcp.has("docs"),
    writes,
    loseCreate: (_t) => api.fault("POST /action-gateway/mcp-servers", "lost", { times: 1 }),
});

adoptionContract("a toolbelt", {
    entity: Toolbelt,
    definition: { name: "search-tools", display_name: "Search Tools", tools: ["exa_web_search", "exa_web_fetch"] } as ToolbeltDefinition,
    setup: (t) => { api = gateway.fake(t); },
    foreign: (_t) => { addToolbelt(api.state, "search-tools", ["exa_web_fetch@1"], "2026-01-01T00:00:00Z"); },
    exists: (_t) => api.state.toolbelts.has("search-tools") && !api.state.toolbelts.get("search-tools").deleted,
    writes,
    loseCreate: (_t) => api.fault("POST /action-gateway/toolbelts", "lost", { times: 1 }),
});

adoptionContract("a provider credential", {
    entity: ProviderCredential,
    definition: {
        provider: "exa", display_name: "Production key", kind: "api_key", api_key_secret_ref: "exa-key", "permitted-secrets": gateway.PERMITTED,
    } as any as ProviderCredentialDefinition,
    setup: (t) => { api = gateway.fake(t); },
    foreign: (_t) => { addCredential(api.state, "exa", "PRODUCTION KEY", "2026-01-01T00:00:00Z"); },
    exists: (_t) => [...api.state.credentials.values()].some((c: any) =>
        c.status !== "PROVIDER_CREDENTIAL_STATUS_DELETED" && c.display_name.toLowerCase() === "production key"),
    writes,
    loseCreate: (_t) => api.fault("POST /action-gateway/provider-credentials", "lost", { times: 1 }),
});
