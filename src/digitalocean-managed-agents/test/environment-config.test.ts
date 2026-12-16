// Tests for the Environment Config entity, run by `monk entity test src/digitalocean-managed-agents`
// against the fake in fake-do-managed-agents.ts.
import { test, expect, Test } from "monk/test";
import { addConfig, ManagedAgentsState } from "./fake-do-managed-agents.ts";
import { OPENAI, MANIFEST, PERMITTED, DIGEST_KEY, fake, config, active, posts, secretThere, expectNoSecrets, expectUnset } from "./harness.ts";
import { MCP_KEY, PERMITTED as GATEWAY_PERMITTED } from "./gateway.ts";
import { EnvironmentConfig } from "../environment-config.ts";
import { McpServer } from "../mcp-server.ts";

// ------------------------------------------------------------ environment-config

test("an Environment Config goes through its lifecycle, a change making a new config", (t) => {
    const api = fake(t);
    const c = config(t);
    c.create();
    c.waitReady();
    expect(active(api.state)).toHaveLength(1);
    const first = active(api.state)[0];
    expect(c.state.config_id).toBe(first.id);
    expect(c.state.config_name).toBe("support-agent");
    expectUnset(c.state.existing);
    // The secret's value is sent in the manifest, and kept nowhere else.
    expect(api.state.configs.get(first.id).manifest_yaml).toContain(JSON.stringify(OPENAI));
    expectNoSecrets(api.state, [...c.output, JSON.stringify(c.state), JSON.stringify(c.definition)]);

    c.redefine({ ...c.definition, manifest_yaml: MANIFEST.replace("opencode", "claude-code") });
    c.update();
    c.waitReady();
    // Configs can't change: a new one replaces it, and the old is soft-deleted.
    expect(active(api.state)).toHaveLength(1);
    const second = active(api.state)[0];
    expect(second.id === first.id).toBe(false);
    expect(c.state.config_id).toBe(second.id);
    expect(c.state.config_name!.startsWith("support-agent--r")).toBe(true);
    expect(api.state.configs.get(first.id).deleted).toBe(true);
    expectUnset(c.state.retired_config_ids);

    c.redefine({ ...c.definition, manifest_yaml: MANIFEST });
    c.update();
    c.waitReady();
    // The next revision takes the defined name again.
    expect(c.state.config_name).toBe("support-agent");
    expect(active(api.state)).toHaveLength(1);
    expectNoSecrets(api.state, [...c.output, JSON.stringify(c.state)]);

    c.waitDeleted();
    expect(active(api.state)).toHaveLength(0);
    expectUnset(c.state.config_id);
});

test("an update that changes nothing makes no config", (t) => {
    const api = fake(t);
    const c = config(t);
    c.create();
    c.redefine({ ...c.definition, insights_logs: undefined });
    c.update();
    expect(posts(api.state, "POST /harness-runtime/configs").length).toBe(1);
    expect(c.output.join("\n")).toContain("up to date");
}, { explore: false }); // makes the lifecycle test's requests, explored there

test("an Environment Config someone else made is refused, and with adopt: true used, not changed, and left in place", (t) => {
    const api = fake(t);
    const other = addConfig(api.state, "support-agent", "runtime: {adapter: opencode}\n", "2026-01-01T00:00:00Z");
    expect(() => config(t).create()).toThrow(/Environment Config support-agent exists already and was not created by this entity; set adopt: true/);
    const c = config(t, { adopt: true });
    c.create();
    expect(c.state.config_id).toBe(other.id);
    expect(c.state.existing).toBe(true);
    c.redefine({ ...c.definition, manifest_yaml: MANIFEST.replace("opencode", "codex") });
    c.update();
    expect(posts(api.state, "POST /harness-runtime/configs").length).toBe(0);
    expect(c.output.join("\n")).toContain("was adopted (adopt: true); Monk doesn't update it");
    c.waitDeleted();
    expect(active(api.state).map((x) => x.id)).toEqual([other.id]);
    expectUnset(c.state.existing);
});

test("a lost create makes one config, and takes it as its own", (t) => {
    const api = fake(t);
    api.fault("POST /harness-runtime/configs", "lost", { times: 1 });
    const c = config(t);
    c.create();
    c.waitReady();
    expect(active(api.state)).toHaveLength(1);
    expectUnset(c.state.existing);
    expect(c.state.config_id).toBe(active(api.state)[0].id);
});

test("a lost revision create makes one new config", (t) => {
    const api = fake(t);
    const c = config(t);
    c.create();
    api.fault("POST /harness-runtime/configs", "lost", { times: 1 });
    c.redefine({ ...c.definition, insights_traces: true });
    c.update();
    expect(active(api.state)).toHaveLength(1);
    expect(c.state.config_id).toBe(active(api.state)[0].id);
    expect(active(api.state)[0].insights).toEqual({ traces: true });
}, { explore: false }); // injects its own fault on the revision create; a second one on top is the lifecycle test's

test("a config deleted outside Monk is made again by an update of the same definition", (t) => {
    const api = fake(t);
    const c = config(t);
    c.create();
    c.waitReady();
    const old = c.state.config_id!;
    api.state.configs.get(old).deleted = true;
    c.update();
    c.waitReady();
    expect(active(api.state)).toHaveLength(1);
    expect(c.state.config_id === old).toBe(false);
    expect(c.state.config_name).toBe("support-agent");
    expectUnset(c.state.existing);
});

test("a config with active sessions is replaced, kept until they end, and its delete says why", (t) => {
    const api = fake(t);
    const c = config(t);
    c.create();
    const first = c.state.config_id!;
    c.do("start-session", { name: "demo-session" });
    expect(c.output.join("\n")).toContain("Started session");
    c.redefine({ ...c.definition, insights_logs: false });
    c.update();
    expect(c.state.config_id === first).toBe(false);
    expect(c.state.retired_config_ids).toBe(first);
    expect(c.output.join("\n")).toContain("still has active sessions");
    expect(() => c.delete()).toThrow(/still has active sessions/);
    for (const x of api.state.sessions.values()) x.status = "SESSION_STATUS_DESTROYED";
    c.checkReadiness();
    expectUnset(c.state.retired_config_ids);
    c.waitDeleted();
    expect(active(api.state)).toHaveLength(0);
}, { explore: false }); // expects a delete to fail on the API's 409; the lifecycle test explores the same requests

test("a missing secret fails before anything is sent, naming the secret", (t) => {
    const api = fake(t);
    const c = config(t, { manifest_yaml: MANIFEST.replace("openai-key", "missing-key") });
    expect(() => c.create()).toThrow(/Secret missing-key/);
    expect(api.state.bodies.length).toBe(0);
}, { explore: false }); // fails before any request

test("a config is found by name across pages", (t) => {
    const api = fake(t);
    for (let i = 0; i < 130; i++) addConfig(api.state, `support-agent-${i}`, "x: 1\n");
    const other = addConfig(api.state, "Support-Agent", "x: 1\n", "2026-01-01T00:00:00Z");
    const c = config(t, { adopt: true });
    c.create();
    expect(c.state.config_id).toBe(other.id);
    expect(c.state.existing).toBe(true);
}, { explore: false }); // only reads; the lifecycle test explores the same list

test("a changed secret value alone makes a new config, the definition the same", (t) => {
    const api = fake(t);
    const c = config(t);
    c.create();
    const first = c.state.config_id!;
    t.secret("openai-key", "sk-test-openai-value-rotated");
    c.update();
    expect(c.state.config_id === first).toBe(false);
    expect(api.state.configs.get(c.state.config_id!).manifest_yaml).toContain(JSON.stringify("sk-test-openai-value-rotated"));
    expect(api.state.configs.get(first).deleted).toBe(true);
    expect(JSON.stringify(c.state).includes("sk-test-openai-value-rotated")).toBe(false);
}, { explore: false }); // makes the lifecycle test's requests, explored there

test("a second revision while the first config keeps its sessions takes a free name, and never deletes the current one", (t) => {
    const api = fake(t);
    const c = config(t);
    c.create();
    const first = c.state.config_id!;
    c.do("start-session", { name: "s1" });
    c.redefine({ ...c.definition, insights_logs: false });
    c.update();
    const second = c.state.config_id!;
    expect(c.state.config_name).toBe("support-agent--r2");
    c.redefine({ ...c.definition, insights_logs: true });
    c.update();
    const third = c.state.config_id!;
    // Not the first config (which still holds support-agent), made anew.
    expect([first, second].includes(third)).toBe(false);
    expect(c.state.config_name).toBe("support-agent--r3");
    expect(api.state.configs.get(third).config.insights).toEqual({ logs: true });
    expect(api.state.configs.get(second).deleted).toBe(true);
    expect(c.state.retired_config_ids).toBe(first);
    for (const x of api.state.sessions.values()) x.status = "SESSION_STATUS_DESTROYED";
    c.waitReady();
    expect(api.state.configs.get(first).deleted).toBe(true);
    expect(api.state.configs.get(third).deleted).toBe(false);
    expect(c.state.config_id).toBe(third);
    expectUnset(c.state.retired_config_ids);
}, { explore: false }); // starts a session in an action, which isn't recovered by design

test("a create whose answer and lookups are lost is found by the readiness check, as its own", (t) => {
    const api = fake(t);
    api.fault("POST /harness-runtime/configs", "lost", { times: 1 });
    api.fault("GET /harness-runtime/configs", 400, { times: 3, after: 1 });
    const c = config(t);
    c.create(); // doesn't throw: that would lose the state that says a create was sent
    expect(c.state.create_sent ?? undefined).toBeDefined();
    c.waitReady();
    expect(active(api.state)).toHaveLength(1);
    expect(c.state.config_id).toBe(active(api.state)[0].id);
    expectUnset(c.state.existing);
    expectUnset(c.state.create_sent);
    c.waitDeleted();
    expect(active(api.state)).toHaveLength(0);
}, { explore: false }); // injects its own faults

test("a long name's revision isn't made again by an update that changes nothing", (t) => {
    const api = fake(t);
    const long = "a".repeat(60);
    const c = config(t, { name: long });
    c.create();
    c.redefine({ ...c.definition, insights_logs: false });
    c.update();
    expect(c.state.config_name).toBe(`${"a".repeat(56)}--r2`);
    c.update();
    expect(posts(api.state, "POST /harness-runtime/configs").length).toBe(2);
    expect(c.output.join("\n")).toContain("up to date");
}, { explore: false }); // makes the lifecycle test's requests, explored there

test("a placeholder inside a quoted string is refused, naming it and not its value", (t) => {
    const api = fake(t);
    const c = config(t, { manifest_yaml: MANIFEST.replace("value: ${secret:openai-key}", 'value: "Bearer ${secret:openai-key}"') });
    expect(() => c.create()).toThrow(/\$\{secret:openai-key\} on line 9 of manifest_yaml must be a whole value/);
    const block = config(t, { manifest_yaml: MANIFEST.replace("value: ${secret:openai-key}", "value: |\n        token ${secret:openai-key}") });
    expect(() => block.create()).toThrow(/must be a whole value/);
    expect(api.state.bodies.length).toBe(0);
}, { explore: false }); // fails before any request

test("a secret value with quotes, colons and line breaks is sent as one YAML scalar", (t) => {
    const api = fake(t);
    const tricky = 'sk-"tricky": value\n# not a comment \\ end';
    t.secret("openai-key", tricky);
    const c = config(t);
    c.create();
    const sent: string = posts(api.state, "POST /harness-runtime/configs")[0].manifest_yaml;
    expect(sent.split("\n").filter((l) => l.includes("value:"))).toEqual([`      value: ${JSON.stringify(tricky)}`]);
}, { explore: false }); // makes the lifecycle test's requests, explored there

test("an API error that quotes the manifest hides the secret's value", (t) => {
    const api = fake(t);
    const c = config(t, { manifest_yaml: MANIFEST.replace("adapter: opencode", "adapter: broken") });
    let failure = "";
    try { c.create(); } catch (e) { failure = String(e); }
    expect(failure).toContain("unknown adapter");
    expect(failure).toContain("(hidden)");
    expectNoSecrets(api.state, [failure, ...c.output]);
}, { explore: false }); // expects the API's 400

test("configs' digests are keyed: the same manifest digests differently in two entities", (t) => {
    fake(t);
    const a = config(t);
    a.create();
    const b = config(t, { name: "support-agent-b" });
    b.create();
    expect(a.state.manifest_digest === b.state.manifest_digest).toBe(false);
}, { explore: false }); // makes the lifecycle test's requests, explored there

test("config actions list sessions, regions and sandbox sizes, and start a session", (t) => {
    const api = fake(t);
    const c = config(t);
    c.create();
    c.do("start-session", { name: "run-1" });
    expect([...api.state.sessions.values()][0].config_id).toBe(c.state.config_id);
    c.do("list-sessions");
    expect(c.output.join("\n")).toContain("run-1");
    c.do("regions");
    expect(c.output.join("\n")).toContain("ric1\t(default)");
    c.do("sandbox-sizes");
    expect(c.output.join("\n")).toContain("mars-2vcpu-4gb");
    c.do("get");
    expectNoSecrets(api.state, c.output);
    expect(() => c.do("start-session")).toThrow(/Usage/);
}, { explore: false }); // a lost session create in the action isn't recovered, by design (it is not the entity's resource)

// ------------------------------------------------------------ lost creates, names, placeholders (regressions)

test("a change made while a lost create is pending is applied once the create is found", (t) => {
    const api = fake(t);
    api.fault("POST /harness-runtime/configs", "lost", { times: 1 });
    api.fault("GET /harness-runtime/configs", 400, { times: 3, after: 1 });
    const c = config(t);
    c.create();
    expect(c.state.create_sent ?? undefined).toBeDefined();
    c.redefine({ ...c.definition, manifest_yaml: MANIFEST.replace("opencode", "claude-code") });
    c.update();
    c.update();
    // The found config was made from what was sent, not from the definition as it is now.
    expect(active(api.state).map((x: any) => api.state.configs.get(x.id).manifest_yaml.includes("claude-code"))).toEqual([true]);
    expect(c.output.join("\n")).toContain("up to date");
}, { explore: false }); // injects its own faults

test("a readiness check only looks for a pending create; an update sends it again", (t) => {
    const api = fake(t);
    // Sent, looked for, sent once more within the create: both never arrive.
    api.fault("POST /harness-runtime/configs", "timeout", { times: 2 });
    const c = config(t);
    c.create();
    expect(c.state.create_sent ?? undefined).toBeDefined();
    for (let i = 0; i < 5; i++) expect(() => c.checkReadiness()).toThrow();
    const sent = () => t.http.requests().filter((r) => String(r).startsWith("POST https://api.digitalocean.com/v2/harness-runtime/configs ")).length;
    expect(sent()).toBe(2);
    c.update();
    expect(sent()).toBe(3);
    expect(active(api.state)).toHaveLength(1);
    expect(c.state.config_id).toBe(active(api.state)[0].id);
    expectUnset(c.state.create_sent);
}, { explore: false }); // injects its own fault

test("an entity named like another's revision makes its own config, and a name ending in --r<n> is refused", (t) => {
    const api = fake(t);
    const a = config(t);
    a.create();
    a.redefine({ ...a.definition, manifest_yaml: MANIFEST.replace("opencode", "claude-code") });
    a.update();
    expect(a.state.config_name).toBe("support-agent--r2");
    const b = config(t, { name: "support-agent-2", manifest_yaml: MANIFEST.replace("opencode", "codex") });
    b.create();
    expect([b.state.config_id === a.state.config_id, b.state.existing ?? false]).toEqual([false, false]);
    const c = config(t, { name: "support-agent--r2" });
    expect(() => c.create()).toThrow(/ending in --r<n> is a revision's/);
    expect(active(api.state)).toHaveLength(2);
}, { explore: false }); // makes the lifecycle test's requests, explored there

test("a pending revision is found, not leaked, when the config it replaces is deleted outside Monk", (t) => {
    const api = fake(t);
    const c = config(t);
    c.create();
    api.fault("POST /harness-runtime/configs", "lost", { times: 1 });
    api.fault("GET /harness-runtime/configs", 400, { times: 3, after: 1 });
    c.redefine({ ...c.definition, manifest_yaml: MANIFEST.replace("opencode", "claude-code") });
    c.update();
    expect(c.state.create_sent ?? undefined).toBeDefined();
    api.state.configs.get(c.state.config_id!).deleted = true;
    c.update();
    expect(active(api.state)).toHaveLength(1);
    expect(c.state.config_id).toBe(active(api.state)[0].id);
    c.waitDeleted();
    expect(active(api.state)).toHaveLength(0);
}, { explore: false }); // injects its own faults

test("a lost create listed only after a while is still deleted", (t) => {
    const api = fake(t);
    api.fault("POST /harness-runtime/configs", "lost", { times: 1 });
    api.fault("GET /harness-runtime/configs", 400, { times: 3, after: 1 });
    const c = config(t);
    c.create();
    expect(c.state.create_sent ?? undefined).toBeDefined();
    api.fault("GET /harness-runtime/configs", 400, { times: 6 });
    c.waitDeleted();
    expect(active(api.state)).toHaveLength(0);
}, { explore: false }); // injects its own faults

test("a retried request's message hides the secret values the API quotes", (t) => {
    const api = fake(t);
    api.fault("POST /harness-runtime/configs", 503, { times: 1, body: JSON.stringify({ id: "unavailable", message: `busy with value: ${OPENAI}` }) });
    const c = config(t);
    c.create();
    expect(active(api.state)).toHaveLength(1);
    expect(c.output.join("\n")).toContain("(hidden)");
    expectNoSecrets(api.state, c.output);
}, { explore: false }); // injects its own fault

function refuses(t: Test, api: { state: ManagedAgentsState }, manifest: string) {
    expect(() => config(t, { manifest_yaml: manifest }).create()).toThrow(/\$\{secret:openai-key\} on line \d+ of manifest_yaml must be a whole value/);
    expect(posts(api.state, "POST /harness-runtime/configs")).toHaveLength(0);
}

test("a placeholder in a quoted string over several lines is refused", (t) => {
    const api = fake(t);
    refuses(t, api, `kind: Agent\nspec:\n  note: "first line\n    token: \${secret:openai-key}\n    end"\n`);
    refuses(t, api, `kind: Agent\nspec:\n  note: 'it''s\n    \${secret:openai-key}'\n`);
    refuses(t, api, `kind: Agent\nspec:\n  - "a\n    - \${secret:openai-key}"\n`);
}, { explore: false }); // fails before any request

test("a placeholder in a tagged or anchored block scalar is refused", (t) => {
    const api = fake(t);
    refuses(t, api, `kind: Agent\nspec:\n  file: !!str |\n    token: \${secret:openai-key}\n`);
    refuses(t, api, `kind: Agent\nspec:\n  file: &a >-\n    \${secret:openai-key}\n`);
    refuses(t, api, `kind: Agent\nspec:\n  - !!str &b |\n    - \${secret:openai-key}\n`);
}, { explore: false }); // fails before any request

test("a placeholder in a plain scalar over several lines is refused", (t) => {
    const api = fake(t);
    refuses(t, api, `kind: Agent\nspec:\n  note: first line\n    - \${secret:openai-key}\n`);
    refuses(t, api, `kind: Agent\nspec:\n  value: \${secret:openai-key}\n    and more\n`);
    refuses(t, api, `kind: Agent\nspec:\n  - first\n\n    \${secret:openai-key}\n`);
}, { explore: false }); // fails before any request

test("placeholders after quoted, plain and block values over several lines are put in", (t) => {
    const api = fake(t);
    const manifest = `kind: Agent\nspec:\n  note: "first\n    second"\n  other: 'it''s'\n  plain: one\n    two\n  "quoted key": it's fine\n` +
        `  file: !!str |\n    text\n  list:\n    - \${secret:openai-key}\n  value: \${secret:openai-key} # the key\n`;
    const c = config(t, { manifest_yaml: manifest });
    c.create();
    const sent: string = posts(api.state, "POST /harness-runtime/configs")[0].manifest_yaml;
    expect(sent.split(JSON.stringify(OPENAI)).length).toBe(3);
}, { explore: false }); // makes the lifecycle test's requests, explored there

const REFUSED = { id: "forbidden", message: "You are not authorized to perform this operation" };

test("the harness runtime's passing 403s are retried: the config is made once", (t) => {
    const api = fake(t);
    // Seen live: about one request in six answered 403, and the next one not.
    api.fault("GET /harness-runtime/configs", 403, { times: 1, body: REFUSED });
    api.fault("POST /harness-runtime/configs", 403, { times: 2, body: REFUSED });
    const c = config(t);
    c.create();
    c.waitReady();
    expect([...api.state.configs.values()].filter((x: any) => !x.deleted)).toHaveLength(1);
    c.waitDeleted();
}, { explore: false }); // injects its own faults

test("a 403 that stays fails the create, after the retries", (t) => {
    const api = fake(t);
    api.fault("POST /harness-runtime/configs", 403, { times: 100, body: REFUSED });
    const c = config(t);
    expect(() => c.create()).toThrow(/403.*not authorized to perform this operation/);
    expect(api.state.configs.size).toBe(0);
    expect(t.http.requests().filter((r) => /^POST \S*\/harness-runtime\/configs /.test(r))).toHaveLength(6);
}, { explore: false }); // expects the create to fail

test("an adopted config deleted outside Monk isn't made again: it was never the entity's", (t) => {
    const api = fake(t);
    const other = addConfig(api.state, "support-agent", "runtime: {adapter: opencode}\n", "2026-01-01T00:00:00Z");
    const c = config(t, { adopt: true });
    c.create();
    expect(c.state.existing).toBe(true);
    api.state.configs.get(other.id).deleted = true;
    c.update();
    expect(posts(api.state, "POST /harness-runtime/configs")).toHaveLength(0);
    expect(c.state.existing).toBe(true);
    c.delete();
    expect(t.http.requests().filter((r) => /^(POST|PUT|PATCH|DELETE) /.test(r))).toHaveLength(0);
}, { explore: false }); // only reads

test("digest_key_secret_ref keeps the digest key out of state for configs and MCP servers, and changes are still found", (t) => {
    const api = fake(t);
    const permitted = { ...PERMITTED, ...GATEWAY_PERMITTED, [DIGEST_KEY]: true };
    const c = t.entity(EnvironmentConfig, { name: "support-agent", manifest_yaml: MANIFEST, digest_key_secret_ref: DIGEST_KEY, "permitted-secrets": permitted } as any);
    c.create();
    c.waitReady();
    const first = c.state.config_id!;
    expectUnset(c.state.digest_key);
    expect(c.state.digest_key_secret).toBe(DIGEST_KEY);
    c.update();
    expect(c.state.config_id).toBe(first);
    // A changed secret value alone is still found: a new config replaces it.
    t.secret("openai-key", "sk-test-openai-value-rotated");
    c.update();
    expect(c.state.config_id === first).toBe(false);
    expectUnset(c.state.digest_key);

    // An MCP server with its own key secret: nothing in state, nothing sent again.
    t.secret("docs-mcp-key", MCP_KEY);
    const m = t.entity(McpServer, {
        server_ref: "docs", endpoint: "https://mcp.example.com/mcp", api_key_secret_ref: "docs-mcp-key",
        server_description: "Internal docs", enabled_tools: ["search"],
        digest_key_secret_ref: "mcp-digest-key", "permitted-secrets": { ...permitted, "mcp-digest-key": true },
    } as any);
    m.create();
    m.waitReady();
    expectUnset(m.state.digest_key);
    expect(m.state.digest_key_secret).toBe("mcp-digest-key");
    const sent = api.state.bodies.length;
    m.update();
    if (!t.exploring) expect(api.state.bodies.length).toBe(sent);

    m.waitDeleted();
    c.waitDeleted();
    expect(secretThere(t, "mcp-digest-key")).toBe(false);
    expect(secretThere(t, DIGEST_KEY)).toBe(false);
});
