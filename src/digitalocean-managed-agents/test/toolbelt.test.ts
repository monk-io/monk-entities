// Tests for the toolbelt entity, run by `monk entity test src/digitalocean-managed-agents`
// against the fake in fake-do-managed-agents.ts.
import { test, expect, Test } from "monk/test";
import { Toolbelt, ToolbeltDefinition } from "../toolbelt.ts";
import { addToolbelt } from "./fake-do-managed-agents.ts";
import { fake, server, routes, expectUnset } from "./gateway.ts";

// ------------------------------------------------------------ toolbelt

function toolbelt(t: Test, extra: Partial<ToolbeltDefinition> = {}) {
    return t.entity(Toolbelt, { name: "search-tools", display_name: "Search Tools", tools: ["exa_web_search", "exa_web_fetch"], ...extra } as any);
}

test("a toolbelt goes through its lifecycle, each change a new version", (t) => {
    const api = fake(t);
    const b = toolbelt(t);
    b.create();
    b.waitReady();
    expect(b.state.reference).toBe("toolbelt:search-tools@1");
    expect(b.state.tools).toEqual(["exa_web_fetch@1", "exa_web_search@1"]);
    expectUnset(b.state.existing);

    b.redefine({ ...b.definition, tools: ["exa_web_search", "jira_create_issue@2"] });
    b.update();
    // One removal and one addition: two new versions.
    expect(b.state.reference).toBe("toolbelt:search-tools@3");
    expect(b.state.tools).toEqual(["exa_web_search@1", "jira_create_issue@2"]);

    b.redefine({ ...b.definition });
    b.update();
    expect(b.state.reference).toBe("toolbelt:search-tools@3");

    b.waitDeleted();
    expect(api.state.toolbelts.get("search-tools").deleted).toBe(true);
    expectUnset(b.state.reference);
});

test("a toolbelt that existed before is used, not changed, and left in place", (t) => {
    const api = fake(t);
    addToolbelt(api.state, "search-tools", ["exa_web_fetch@1"], "2026-01-01T00:00:00Z");
    const b = toolbelt(t);
    b.create();
    expect(b.state.existing).toBe(true);
    expect(b.state.reference).toBe("toolbelt:search-tools@1");
    b.redefine({ ...b.definition, tools: ["jira_create_issue"] });
    b.update();
    expect(routes(api.state, "POST /action-gateway/toolbelts/:name").length).toBe(0);
    b.waitDeleted();
    expect(api.state.toolbelts.get("search-tools").deleted).toBe(false);
});

test("a lost toolbelt create makes one toolbelt", (t) => {
    const api = fake(t);
    api.fault("POST /action-gateway/toolbelts", "lost", { times: 1 });
    const b = toolbelt(t);
    b.create();
    b.waitReady();
    expectUnset(b.state.existing);
    expect(api.state.toolbelts.get("search-tools").versions).toHaveLength(1);
});

test("a toolbelt deleted outside Monk is made again on update", (t) => {
    const api = fake(t);
    const b = toolbelt(t);
    b.create();
    b.waitReady();
    api.state.toolbelts.get("search-tools").deleted = true;
    b.redefine({ ...b.definition, tools: ["exa_web_search"] });
    b.update();
    b.waitReady();
    expect(api.state.toolbelts.get("search-tools").deleted).toBe(false);
    expect(b.state.tools).toEqual(["exa_web_search@1"]);
    expectUnset(b.state.existing);
});

test("a toolbelt's display name and description can't change", (t) => {
    fake(t);
    const b = toolbelt(t);
    b.create();
    b.redefine({ ...b.definition, display_name: "Other" });
    expect(() => b.update()).toThrow(/display_name can't change/);
    b.redefine({ ...b.definition, display_name: "Search Tools", toolbelt_description: "New" });
    expect(() => b.update()).toThrow(/description can't change/);
    b.redefine({ ...b.definition, toolbelt_description: undefined, name: "renamed" });
    expect(() => b.update()).toThrow(/name can't change/);
}, { explore: false }); // makes the lifecycle test's requests, explored there

test("a pin the API would refuse is refused before the toolbelt changes", (t) => {
    const api = fake(t);
    const b = toolbelt(t);
    b.create();
    b.redefine({ ...b.definition, tools: ["exa_web_search@2", "exa_web_fetch", "jira_create_issue"] });
    expect(() => b.update()).toThrow(/exa_web_search can't be pinned to version 2: .*current released version \(1\)/);
    const tb = api.state.toolbelts.get("search-tools");
    expect(tb.versions).toHaveLength(1);
    expect(tb.versions[0].tools).toEqual(["exa_web_fetch@1", "exa_web_search@1"]);
}, { explore: false }); // fails before changing anything

test("moving a pin to a new release keeps every member", (t) => {
    const api = fake(t);
    const b = toolbelt(t);
    b.create();
    api.state.catalog.set("exa_web_search", 2);
    b.redefine({ ...b.definition, tools: ["exa_web_search@2", "exa_web_fetch"] });
    b.update();
    expect(b.state.tools).toEqual(["exa_web_fetch@1", "exa_web_search@2"]);
    b.update();
    expect(b.output.join("\n")).toContain("up to date");
}, { explore: false }); // makes the lifecycle test's requests, explored there

test("a toolbelt create whose answer and lookups are lost is found by the readiness check, as its own", (t) => {
    const api = fake(t);
    api.fault("POST /action-gateway/toolbelts", "lost", { times: 1 });
    api.fault("GET /action-gateway/toolbelts/:name", 400, { times: 3, after: 1 });
    const b = toolbelt(t);
    b.create();
    b.waitReady();
    expectUnset(b.state.existing);
    expect(b.state.reference).toBe("toolbelt:search-tools@1");
    b.waitDeleted();
    expect(api.state.toolbelts.get("search-tools").deleted).toBe(true);
}, { explore: false }); // injects its own faults

test("a toolbelt holds an MCP server's enabled tools", (t) => {
    const api = fake(t);
    const m = server(t);
    m.create();
    m.waitReady();
    const b = toolbelt(t, { tools: [...m.state.enabled_tools!] });
    b.create();
    expect(b.state.tools).toEqual(["docs_search@1"]);
    expect(api.state.toolbelts.size).toBe(1);
}, { explore: false }); // makes the lifecycle tests' requests, explored there

test("an unknown tool fails the toolbelt create", (t) => {
    const api = fake(t);
    expect(() => toolbelt(t, { tools: ["nope_tool"] }).create()).toThrow(/not an active catalog tool/);
    expect(api.state.toolbelts.size).toBe(0);
    expect(() => toolbelt(t, { name: "search" }).create()).toThrow(/invalid/);
}, { explore: false }); // expects the API's 400

test("a 403 from the action gateway is not retried", (t) => {
    const api = fake(t);
    api.fault("POST /action-gateway/toolbelts", 403, { times: 1, body: { id: "forbidden", message: "You are not authorized to perform this operation" } });
    expect(() => toolbelt(t).create()).toThrow(/403/);
    expect(t.http.requests().filter((r) => /^POST \S*\/action-gateway\/toolbelts /.test(r))).toHaveLength(1);
}, { explore: false }); // expects the create to fail

test("an adopted toolbelt deleted outside Monk, its re-create's answer lost, is the entity's own and deleted", (t) => {
    const api = fake(t);
    addToolbelt(api.state, "search-tools", ["exa_web_fetch@1"], "2026-01-01T00:00:00Z");
    const b = toolbelt(t);
    b.create();
    expect(b.state.existing).toBe(true);
    api.state.toolbelts.get("search-tools").deleted = true;
    api.fault("POST /action-gateway/toolbelts", "lost", { times: 1 });
    api.fault("GET /action-gateway/toolbelts/:name", 400, { times: 3, after: 2 });
    b.update();
    expect(b.state.create_sent ?? undefined).toBeDefined();
    expectUnset(b.state.existing);
    b.waitDeleted();
    expect(api.state.toolbelts.get("search-tools").deleted).toBe(true);
}, { explore: false }); // injects its own faults
