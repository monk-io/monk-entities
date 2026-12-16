// Recorded tests for digitalocean-managed-agents, run by
// `monk entity test src/digitalocean-managed-agents`.
//
// Recordings of live runs against DigitalOcean's Managed Agents preview:
// each makes one kind of resource, changes it, reads it and deletes it.
// The OpenAI key in the manifests is made up: DigitalOcean only stores it.
// The MCP server is DeepWiki's public one (https://mcp.deepwiki.com/mcp),
// which takes no key. To record them again:
//
//   DIGITALOCEAN_TOKEN=... DO_TEST_NAME=monk-qa-<something> DO_TEST_TOOL=exa_web_search DO_TEST_TOOL2=exa_web_fetch \
//   DO_TEST_MCP_TOOL=read_wiki_structure DO_TEST_IMAGE=docker.io/library/debian:bookworm-slim \
//     monk entity test --record --run 'on DigitalOcean' src/digitalocean-managed-agents
//
// Neither the token nor a secret is written to the recordings.
import { test, expect, Test } from "monk/test";
import { EnvironmentConfig } from "../environment-config.ts";
import { Trigger } from "../trigger.ts";
import { McpServer } from "../mcp-server.ts";
import { Toolbelt } from "../toolbelt.ts";
import { ProviderCredential } from "../provider-credential.ts";
import { Template } from "../template.ts";
import { MANIFEST, PERMITTED } from "./harness.ts";

const API = "https://api.digitalocean.com/v2";

/**
 * A trigger's session runs unattended, so DigitalOcean wants its manifest to
 * say what the agent may do: it can't ask anyone (seen live). This one lets
 * it do nothing.
 */
const HEADLESS = MANIFEST.replace("  runtime:", "  permissions:\n    defaultAction: deny\n  runtime:");

/** Points t at DigitalOcean, or at the recording of the test it runs in. */
function digitalocean(t: Test) {
    t.recorded(API);
    t.provider("digitalocean", { token: t.env("DIGITALOCEAN_TOKEN", "test-token", { secret: true }) });
    t.secret("openai-key", "sk-monk-qa-not-a-real-key");
    return t.env("DO_TEST_NAME", "monk-qa-ma");
}

test("an environment config goes through its lifecycle on DigitalOcean", (t) => {
    const name = digitalocean(t);
    const c = t.entity(EnvironmentConfig, { name: `${name}-env`, manifest_yaml: MANIFEST, "permitted-secrets": PERMITTED } as any);
    c.create();
    expect(c.state.existing ?? undefined).toBe(undefined);
    c.waitReady();
    c.redefine({ ...c.definition, insights_logs: true });
    c.update();
    c.do("get");
    c.do("regions");
    c.do("sandbox-sizes");
    c.waitDeleted();
}, { explore: false }); // a replay answers every look the way it was recorded, so it can't show what a lost request did; faults are explored on the fake API in environment-config.test.ts

test("a cron trigger goes through its lifecycle on DigitalOcean", (t) => {
    const name = digitalocean(t);
    const tr = t.entity(Trigger, {
        name: `${name}-cron`,
        kind: "cron",
        cron_expr: "0 9 1 1 *",
        timezone: "UTC",
        session_template: HEADLESS,
        prompt_template: "Say hello.",
        paused: true,
        "permitted-secrets": PERMITTED,
    } as any);
    tr.create();
    tr.waitReady();
    tr.redefine({ ...tr.definition, prompt_template: "Say goodbye." });
    tr.update();
    tr.do("get");
    tr.do("list-executions");
    tr.waitDeleted();
}, { explore: false }); // a replay answers every look the way it was recorded, so it can't show what a lost request did; faults are explored on the fake API in trigger.test.ts

test("an MCP server goes through its lifecycle on DigitalOcean", (t) => {
    const name = digitalocean(t);
    const m = t.entity(McpServer, {
        server_ref: `${name}-wiki`,
        endpoint: "https://mcp.deepwiki.com/mcp",
        server_description: "DeepWiki, public",
    } as any);
    m.create();
    expect(m.state.existing ?? undefined).toBe(undefined);
    m.waitReady();
    m.do("list-tools");
    m.do("get");
    m.waitDeleted();
}, { explore: false }); // a replay answers every look the way it was recorded, so it can't show what a lost request did; faults are explored on the fake API in mcp-server.test.ts

test("a provider credential for an MCP server goes through its lifecycle on DigitalOcean", (t) => {
    const name = digitalocean(t);
    // A credential of kind none is for a registered MCP server that takes
    // no key (seen live); catalog providers take an API key or OAuth client.
    const m = t.entity(McpServer, { server_ref: `${name}-cred`, endpoint: "https://mcp.deepwiki.com/mcp" } as any);
    m.create();
    m.waitReady();
    const p = t.entity(ProviderCredential, {
        provider: `${name}-cred`,
        display_name: `${name} key`,
        kind: "none",
    } as any);
    p.create();
    expect(p.state.existing ?? undefined).toBe(undefined);
    // DigitalOcean names it after the MCP server, whatever is sent.
    expect(p.output.join("\n")).toContain(`listed as ${name}-cred`);
    expect(p.state.display_name).toBe(`${name}-cred`);
    p.waitReady();
    p.update();
    expect(p.output.join("\n")).toContain("is up to date");
    p.do("get");
    p.waitDeleted();
    m.waitDeleted();
}, { explore: false }); // a replay answers every look the way it was recorded, so it can't show what a lost request did; faults are explored on the fake API in provider-credential.test.ts

test("a toolbelt goes through its lifecycle on DigitalOcean", (t) => {
    const name = digitalocean(t);
    const b = t.entity(Toolbelt, {
        name: `${name}-tools`,
        display_name: "monk qa tools",
        tools: [t.env("DO_TEST_TOOL", "exa_web_search")],
    } as any);
    b.create();
    b.waitReady();
    b.redefine({ ...b.definition, tools: [...b.definition.tools!, t.env("DO_TEST_TOOL2", "exa_web_fetch")] });
    b.update();
    b.do("get");
    b.waitDeleted();
}, { explore: false }); // a replay answers every look the way it was recorded, so it can't show what a lost request did; faults are explored on the fake API in toolbelt.test.ts

test("a webhook trigger goes through its lifecycle, and its secret is rotated, on DigitalOcean", (t) => {
    const name = digitalocean(t);
    const hook = `${name}-hook`;
    const ref = `${hook}-trigger-webhook-secret`;
    const tr = t.entity(Trigger, {
        name: hook,
        kind: "webhook",
        webhook_provider: "github",
        session_template: HEADLESS,
        prompt_template: "Summarize the push.",
        paused: true,
        "permitted-secrets": { ...PERMITTED, [ref]: true },
    } as any);
    tr.create();
    expect(tr.state.webhook_url ?? undefined).toBeDefined();
    tr.waitReady();
    tr.do("rotate-secret", { grace_period_seconds: "0" });
    tr.redefine({ ...tr.definition, prompt_template: "Summarize the push in one line." });
    tr.update();
    tr.do("get");
    tr.waitDeleted();
}, { explore: false }); // a replay answers every look the way it was recorded, so it can't show what a lost request did; faults are explored on the fake API in trigger.test.ts

test("an MCP server with a key goes through its lifecycle on DigitalOcean", (t) => {
    const name = digitalocean(t);
    // DeepWiki takes no key: DigitalOcean only stores the one sent.
    t.secret("wiki-key", "monk-qa-not-a-real-key");
    const m = t.entity(McpServer, {
        server_ref: `${name}-keyed`,
        endpoint: "https://mcp.deepwiki.com/mcp",
        api_key_secret_ref: "wiki-key",
        enabled_tools: [t.env("DO_TEST_MCP_TOOL", "read_wiki_structure")],
        "permitted-secrets": { "wiki-key": true },
    } as any);
    m.create();
    m.waitReady();
    m.do("list-tools");
    m.redefine({ ...m.definition, server_description: "DeepWiki, with a key" });
    m.update();
    m.do("resync");
    m.do("get");
    m.waitDeleted();
}, { explore: false }); // a replay answers every look the way it was recorded, so it can't show what a lost request did; faults are explored on the fake API in mcp-server.test.ts

/** Like waitReady, for a build that takes minutes: live, waitReady doesn't wait between checks. */
function waitLong(o: { waitReady(attempts?: number): void }, rounds: number) {
    for (let i = 1; ; i++) {
        try {
            o.waitReady(90);
            return;
        } catch (e) {
            if (i >= rounds || !/not ready/.test(String(e))) throw e;
        }
    }
}

test("a template is built from a public image, and deleted, on DigitalOcean", (t) => {
    const name = digitalocean(t);
    const tp = t.entity(Template, {
        name: `${name}-tpl`,
        base_template: "coding-base",
        source_oci_ref: t.env("DO_TEST_IMAGE", "docker.io/library/debian:bookworm-slim"),
    } as any);
    tp.create();
    expect(tp.state.existing ?? undefined).toBe(undefined);
    waitLong(tp, 200); // a build takes minutes
    tp.do("get");
    tp.do("list-builds");
    tp.waitDeleted();
}, { explore: false }); // a replay answers every look the way it was recorded, so it can't show what a lost request did; faults are explored on the fake API in template.test.ts
