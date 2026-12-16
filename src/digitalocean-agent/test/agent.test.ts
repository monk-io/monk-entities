// Tests for the digitalocean-agent entity, run by
// `monk entity test src/digitalocean-agent`, against the fake Agent
// Platform API in fake-do-agents.ts.
import { test, expect, Test } from "monk/test";
import { Agent, DOAgentDefinition, olderVersionKey } from "../agent.ts";
import { agents, addAgent, MODELS, AgentsState } from "./fake-do-agents.ts";

function fake(t: Test) {
    t.provider("digitalocean", { token: "test-token" });
    return t.use(agents);
}

function agent(t: Test, extra: Partial<DOAgentDefinition> = {}) {
    return t.entity(Agent, {
        name: "weather-agent",
        instruction: "be a weather reporter",
        model_id: "OpenAI GPT-oss-120b",
        region: "tor1",
        ...extra,
    });
}

/** The agents in the fake that aren't being deleted. */
function live(s: AgentsState): any[] {
    return [...s.agents.values()].filter((a) => !s.deleting.has(a.uuid));
}

/** Every API key secret the fake handed out. */
function secrets(s: AgentsState): string[] {
    return [...s.keys.values()].flat().map((k) => k.secret_key);
}

function expectNoSecrets(s: AgentsState, texts: string[]) {
    for (const key of secrets(s)) {
        for (const text of texts) expect(text.includes(key)).toBe(false);
    }
}

test("an agent goes through its lifecycle", (t) => {
    const api = fake(t);
    const a = agent(t, { visibility: "public", tags: ["weather"] });
    a.create();
    // The agent is made by create, or, when a create's response is lost,
    // found by the readiness check; the API key likewise.
    a.waitReady();
    expect(a.state.model_uuid).toBe(MODELS[0].uuid);
    expect(live(api.state)).toHaveLength(1);
    const made = live(api.state)[0];
    expect(made.project_id).toBe("proj-default");
    expect(made.tags).toContain("weather");
    expect(made.tags.some((x: string) => x.startsWith("monk:"))).toBe(true);
    expect(a.state.api_key_secret).toBe("weather-agent-agent-api-key");
    expect(api.state.keys.get(made.uuid)).toHaveLength(1);
    // Without api_key_secret_ref the key is in state too, as older versions
    // kept it; nowhere else.
    const { endpoint_api_key, ...rest } = a.state;
    expect(endpoint_api_key).toBe(api.state.keys.get(made.uuid)![0].secret_key);
    expectNoSecrets(api.state, [...a.output, JSON.stringify(rest)]);
    expect(a.state.status).toBe("running");
    expect(a.state.visibility).toBe("public");
    expect(a.state.endpoint).toContain("agents.do-ai.run");

    a.redefine({ ...a.definition, instruction: "be terse", temperature: 0.2, model_id: "llama3.3-70b-instruct" });
    a.update();
    expect(made.instruction).toBe("be terse");
    expect(made.temperature).toBe(0.2);
    expect(made.model.uuid).toBe(MODELS[1].uuid);
    expect(made.tags.some((x: string) => x.startsWith("monk:"))).toBe(true);
    expect(api.state.keys.get(made.uuid)).toHaveLength(1);

    a.waitDeleted();
    expect(api.state.agents.size).toBe(0);
});

test("settings a create doesn't take are set right after it", (t) => {
    const api = fake(t);
    const a = agent(t, { k: 5, temperature: 0.1, top_p: 0.5, max_tokens: 1024, provide_citations: true, retrieval_method: "rewrite" });
    a.create();
    const made = live(api.state)[0];
    expect(made.k).toBe(5);
    expect(made.temperature).toBe(0.1);
    expect(made.top_p).toBe(0.5);
    expect(made.max_tokens).toBe(1024);
    expect(made.provide_citations).toBe(true);
    expect(made.retrieval_method).toBe("RETRIEVAL_METHOD_REWRITE");
}, { explore: false }); // the lifecycle test explores create; this checks what it sends

test("a model is found by its inference name or UUID", (t) => {
    const api = fake(t);
    agent(t, { name: "a1", model_id: "llama3.3-70b-instruct" }).create();
    agent(t, { name: "a2", model_id: undefined, model_uuid: MODELS[1].uuid }).create();
    expect(live(api.state).map((x) => x.model.uuid)).toEqual([MODELS[1].uuid, MODELS[1].uuid]);
}, { explore: false }); // the lifecycle test explores the model lookup

test("an unknown model fails the create clearly", (t) => {
    const api = fake(t);
    const a = agent(t, { model_id: "GPT-9000" });
    expect(() => a.create()).toThrow(/no agent model GPT-9000; some that are: OpenAI GPT-oss-120b/);
    expect(live(api.state)).toHaveLength(0);
}, { explore: false }); // checks an error message, which faults change

/** How many creates of an agent were sent. */
function agentPosts(t: Test): number {
    return t.http.requests().filter((r) => /^POST \S*\/gen-ai\/agents /.test(r)).length;
}

test("a create whose response is lost makes the agent once", (t) => {
    const api = fake(t);
    api.fault("POST /gen-ai/agents", "lost", { times: 1 });
    const a = agent(t);
    a.create();
    a.waitReady();
    expect(live(api.state)).toHaveLength(1);
    expect(a.state.id).toBe(live(api.state)[0].uuid);
});

test("a lost create the listings can't confirm is found by the readiness check, not made again", (t) => {
    const api = fake(t);
    api.fault("POST /gen-ai/agents", "lost", { times: 1 });
    // The create's looks for what it made fail: whether it made one stays unknown.
    api.fault("GET /gen-ai/agents", 500, { times: 18 });
    const a = agent(t);
    a.create(); // doesn't throw: a throwing step keeps no state, marker and all
    expect(a.state.id).toBe(undefined);
    expect(a.state.create_sent ?? undefined).toBeDefined();
    expect(a.output.join("\n")).toContain("the readiness check looks for it");
    a.waitReady();
    expect(live(api.state)).toHaveLength(1);
    expect(a.state.id).toBe(live(api.state)[0].uuid);
    expect(a.state.create_sent ?? undefined).toBe(undefined);
    expect(api.state.keys.get(a.state.id!)).toHaveLength(1);
    // The readiness check only looks; it never sends a create.
    expect(agentPosts(t)).toBe(1);
}, { explore: false }); // the test makes its own faults

test("readiness checks that aren't ready make no agent and no API key secret", (t) => {
    const api = fake(t);
    api.state.deployReads = 6;
    api.fault("POST /gen-ai/agents", "lost", { times: 1 });
    api.fault("GET /gen-ai/agents", 500, { times: 18 });
    const a = agent(t);
    a.create();
    a.waitReady();
    expect(live(api.state)).toHaveLength(1);
    expect(agentPosts(t)).toBe(1);
    expect(api.state.keys.get(a.state.id!)).toHaveLength(1);
    // The key is made once, by the check that is ready, and never given a new secret.
    expect(t.http.requests().filter((r) => /^POST \S*\/api_keys /.test(r))).toHaveLength(1);
    expect(t.http.requests().some((r) => r.includes("/regenerate"))).toBe(false);
    a.waitDeleted();
    expect(api.state.agents.size).toBe(0);
}, { explore: false }); // counts requests, which faults change

test("a create that never reached DigitalOcean while the listings lag makes one agent, deleted with it", (t) => {
    const api = fake(t);
    api.state.listLag = 12; // more than every look
    api.fault("POST /gen-ai/agents", "timeout", { times: 1 });
    const a = agent(t);
    a.create();
    const marker = a.state.marker!;
    a.waitReady();
    expect(live(api.state)).toHaveLength(1);
    expect(live(api.state)[0].tags.some((g: string) => g.endsWith(`:${marker}`))).toBe(true);
    expect(agentPosts(t)).toBe(2); // sent again by create, after its looks found nothing
    a.waitDeleted();
    expect(api.state.agents.size).toBe(0);
}, { explore: false }); // the test makes its own fault; one more on the create sent again leaves it pending, for an update

test("a lost create sent again makes a second agent only when the listings say there is none; delete removes both", (t) => {
    const api = fake(t);
    api.state.listLag = 3; // missed by the create's three looks, listed by the delete
    api.fault("POST /gen-ai/agents", "lost", { times: 1 });
    const a = agent(t);
    a.create();
    a.waitReady();
    // The lost create made one; the create sent again, a second.
    expect(live(api.state)).toHaveLength(2);
    a.waitDeleted();
    // Both are deleted (the second undeploys a while after the wait).
    expect(live(api.state)).toHaveLength(0);
}, { explore: false }); // pins down the one case where a second agent is made

test("deleting while a lost create is unresolved deletes the agent it made", (t) => {
    const api = fake(t);
    api.fault("POST /gen-ai/agents", "lost", { times: 1 });
    api.fault("GET /gen-ai/agents", 500, { times: 18 });
    const a = agent(t);
    a.create();
    expect(a.state.id).toBe(undefined);
    a.waitDeleted();
    expect(api.state.agents.size).toBe(0);
}, { explore: false }); // the test makes its own faults

test("a create DigitalOcean refuses fails", (t) => {
    const api = fake(t);
    api.fault("POST /gen-ai/agents", 400, { times: 1, body: { id: "invalid_argument", message: "bad region" } });
    expect(() => agent(t).create()).toThrow(/bad region/);
    expect(api.state.agents.size).toBe(0);
}, { explore: false }); // the test makes its own fault

test("an agent deleted outside Monk is made again on update", (t) => {
    const api = fake(t);
    const a = agent(t);
    a.create();
    a.waitReady();
    const old = a.state.id!;
    api.state.agents.delete(old);
    a.redefine({ ...a.definition, instruction: "be brief" });
    a.update();
    a.waitReady();
    expect(live(api.state)).toHaveLength(1);
    const made = live(api.state)[0];
    expect(a.state.id).toBe(made.uuid);
    expect(made.uuid).not.toBe(old);
    expect(made.instruction).toBe("be brief");
    expect(api.state.keys.get(made.uuid)).toHaveLength(1);
    expect(a.state.api_key_uuid).toBe(api.state.keys.get(made.uuid)![0].uuid);
});

test("a rate limited create is waited out", (t) => {
    const api = fake(t);
    api.fault("POST /gen-ai/agents", 429, { times: 2, body: { id: "too_many_requests", message: "API Rate limit exceeded." } });
    const a = agent(t);
    a.create();
    expect(live(api.state)).toHaveLength(1);
    expect(t.clock.elapsed).toBeGreaterThan(0);
}, { explore: false }); // the test makes its own fault

test("another agent with the same name is left alone", (t) => {
    const api = fake(t);
    const other = addAgent(api.state, { name: "weather-agent", instruction: "theirs" });
    const a = agent(t);
    a.create();
    expect(a.state.id).not.toBe(other.uuid);
    a.waitDeleted();
    expect(live(api.state).map((x) => x.uuid)).toEqual([other.uuid]);
}, { explore: false }); // same requests as the lifecycle test, which is explored

test("an agent is not ready until its deployment runs", (t) => {
    fake(t);
    const a = agent(t, { visibility: "public" });
    a.create();
    expect(() => a.checkReadiness()).toThrow();
    expect(a.output.join("\n")).toContain("deploying");
    a.waitReady();
    expect(a.state.visibility).toBe("public");
}, { explore: false }); // checks one readiness check's output, which retries change

test("a failed deployment fails the readiness check clearly", (t) => {
    const api = fake(t);
    const a = agent(t);
    a.create();
    live(api.state)[0].deployment.status = "STATUS_FAILED";
    expect(() => a.checkReadiness()).toThrow(/deployment failed/);
}, { explore: false }); // checks an error message, which faults change

test("knowledge bases and guardrails are kept to the defined ones", (t) => {
    const api = fake(t);
    const a = agent(t, { knowledge_base_uuids: ["kb-1", "kb-2"], guardrail_uuids: ["g-1"] });
    a.create();
    const made = live(api.state)[0];
    expect(made.knowledge_bases.map((x: any) => x.uuid)).toEqual(["kb-1", "kb-2"]);
    expect(made.guardrails.map((x: any) => x.guardrail_uuid)).toEqual(["g-1"]);

    a.redefine({ ...a.definition, knowledge_base_uuids: ["kb-2", "kb-3"], guardrail_uuids: ["g-2"] });
    a.update();
    expect(made.knowledge_bases.map((x: any) => x.uuid)).toEqual(["kb-2", "kb-3"]);
    expect(made.guardrails.map((x: any) => x.guardrail_uuid)).toEqual(["g-2"]);
}, { explore: false }); // the lifecycle test explores create and update

test("no API key is made when create_api_key is false", (t) => {
    const api = fake(t);
    const a = agent(t, { create_api_key: false });
    a.create();
    expect(api.state.keys.get(a.state.id!)).toHaveLength(0);
    expect(a.state.api_key_secret).toBe(undefined);
}, { explore: false }); // same requests as the lifecycle test, which is explored

test("the API key goes to the secret named by api_key_secret_ref", (t) => {
    const api = fake(t);
    const a = agent(t, { api_key_secret_ref: "my-agent-key" });
    a.create();
    expect(a.state.api_key_secret).toBe("my-agent-key");
    expect(api.state.keys.get(a.state.id!)!.map((k) => k.name)).toEqual(["my-agent-key"]);
    expect(a.state.endpoint_api_key ?? undefined).toBe(undefined);
    expectNoSecrets(api.state, [...a.output, JSON.stringify(a.state)]);
}, { explore: false }); // same requests as the lifecycle test, which is explored

test("the key is kept in state as older versions did until api_key_secret_ref is set", (t) => {
    const api = fake(t);
    const a = agent(t);
    a.create();
    const secretOf = () => api.state.keys.get(a.state.id!)![0].secret_key;
    expect(a.state.endpoint_api_key).toBe(secretOf());
    // A regenerated key is in state too.
    a.do("regenerate-api-key");
    expect(a.state.endpoint_api_key).toBe(secretOf());
    expectNoSecrets(api.state, a.output);
    // Naming the secret moves the key there and clears it from state.
    a.redefine({ ...a.definition, api_key_secret_ref: "my-agent-key" });
    a.update();
    expect(a.state.api_key_secret).toBe("my-agent-key");
    expect(a.state.endpoint_api_key ?? undefined).toBe(undefined);
    expectNoSecrets(api.state, [...a.output, JSON.stringify(a.state)]);
    // And removing the name again puts it back in state.
    a.redefine({ ...a.definition, api_key_secret_ref: undefined });
    a.update();
    expect(a.state.endpoint_api_key).toBe(secretOf());
    expect(api.state.keys.get(a.state.id!)).toHaveLength(1);
}, { explore: false }); // the lifecycle test explores create and update

test("a lost API key create makes one key, with a fresh secret", (t) => {
    const api = fake(t);
    api.fault("POST /gen-ai/agents/:uuid/api_keys", "lost", { times: 1 });
    const a = agent(t);
    a.create();
    a.waitReady();
    const keys = api.state.keys.get(a.state.id!)!;
    expect(keys).toHaveLength(1);
    expect(a.state.api_key_uuid).toBe(keys[0].uuid);
    expect(t.http.requests().some((r) => r.includes("/regenerate"))).toBe(true);
});

test("a failure after the agent exists is finished by the readiness check", (t) => {
    const api = fake(t);
    api.fault("POST /gen-ai/agents/:uuid/api_keys", 500, { times: 1 });
    const a = agent(t);
    a.create();
    if (!t.exploring) {
        expect(a.state.setup_pending).toBe(true);
        expect(a.output.join("\n")).toContain("the readiness check finishes it");
    }
    a.waitReady();
    expect(a.state.setup_pending ?? undefined).toBe(undefined);
    expect(api.state.keys.get(a.state.id!)).toHaveLength(1);
    expect(live(api.state)).toHaveLength(1);
});

test("get shows the agent without its API key secrets", (t) => {
    const api = fake(t);
    const a = agent(t);
    a.create();
    a.do("get");
    expect(a.output.join("\n")).toContain("(hidden)");
    expectNoSecrets(api.state, a.output);
}, { explore: false }); // checks output, which retries change; exploration checks for leaks elsewhere

test("get hides keys of the agent's functions and child agents too", (t) => {
    const api = fake(t);
    const a = agent(t);
    a.create();
    const made = live(api.state)[0];
    made.functions = [{ uuid: "fn-1", name: "lookup", api_key: "fn-secret-value" }];
    made.child_agents = [{ uuid: "child-1", api_key_infos: [{ uuid: "ck-1", secret_key: "child-secret-value" }] }];
    a.do("get");
    const out = a.output.join("\n");
    expect(out.includes("fn-secret-value")).toBe(false);
    expect(out.includes("child-secret-value")).toBe(false);
    expect(out).toContain("lookup");
}, { explore: false }); // checks output, which retries change; exploration checks for leaks elsewhere

test("a renamed API key secret gets the key", (t) => {
    const api = fake(t);
    const a = agent(t, { api_key_secret_ref: "old-key" });
    a.create();
    const keyUuid = a.state.api_key_uuid;
    a.redefine({ ...a.definition, api_key_secret_ref: "new-key" });
    a.update();
    expect(a.state.api_key_secret).toBe("new-key");
    expect(a.state.api_key_uuid).toBe(keyUuid);
    expect(api.state.keys.get(a.state.id!)).toHaveLength(1);
    expect(t.http.requests().some((r) => r.includes(`/api_keys/${keyUuid}/regenerate`))).toBe(true);
}, { explore: false }); // the lifecycle test explores update

test("two instances' agents carry different marker tags", (t) => {
    const api = fake(t);
    agent(t, { name: "a1" }).create();
    agent(t, { name: "a2" }).create();
    const markers = live(api.state).map((x) => x.tags.find((g: string) => g.startsWith("monk:")));
    expect(markers).toHaveLength(2);
    expect(markers[0] === markers[1]).toBe(false);
    expect(markers.every((m) => /:[a-z0-9]+$/.test(m))).toBe(true);
}, { explore: false }); // the lifecycle test explores create

test("the API key actions never print a key", (t) => {
    const api = fake(t);
    const a = agent(t);
    a.create();
    a.do("regenerate-api-key");
    expectNoSecrets(api.state, a.output);
    a.do("create-api-key", { name: "extra", secret: "extra-key" });
    expectNoSecrets(api.state, a.output);
    a.do("list-api-keys");
    expect(a.output.join("\n")).toContain("extra");
    expectNoSecrets(api.state, a.output);
    expect(api.state.keys.get(a.state.id!)).toHaveLength(2);
}, { explore: false }); // checks output, which retries change; exploration checks for leaks elsewhere

test("an action without its arguments fails", (t) => {
    fake(t);
    const a = agent(t);
    a.create();
    expect(() => a.do("create-api-key", { name: "x" })).toThrow(/Usage/);
    expect(() => a.do("delete-api-key")).toThrow(/Usage/);
}, { explore: false }); // fails before any request

test("deleting an agent that is already gone succeeds", (t) => {
    const api = fake(t);
    const a = agent(t);
    a.create();
    api.state.agents.delete(a.state.id!);
    a.delete();
    expect(a.output.join("\n")).toContain("already deleted");
}, { explore: false }); // checks output, which retries change

test("delete waits for the agent to undeploy", (t) => {
    const api = fake(t);
    const a = agent(t);
    a.create();
    a.delete();
    expect(() => a.checkDeleted()).toThrow();
    expect(a.output.join("\n")).toContain("undeploying");
    a.checkDeleted();
    expect(api.state.agents.size).toBe(0);
}, { explore: false }); // counts deletion checks, which faults change

test("an API key is never written over a secret the entity didn't write", (t) => {
    const api = fake(t);
    const a = agent(t, { api_key_secret_ref: "their-key" });
    a.secret("their-key", "their-value");
    a.create();
    expect(a.output.join("\n")).toContain("Secret their-key exists already, and the entity didn't write it");
    expect(a.state.api_key_secret).toBe(undefined);
    expect(api.state.keys.get(a.state.id!)).toHaveLength(0);
    a.redefine({ ...a.definition, instruction: "be brief" });
    expect(() => a.update()).toThrow(/Secret their-key exists already/);
    // Nor when the secret is renamed to one that is there.
    const b = agent(t, { name: "other-agent", api_key_secret_ref: "mine" });
    b.secret("taken", "their-value");
    b.create();
    b.redefine({ ...b.definition, api_key_secret_ref: "taken" });
    expect(() => b.update()).toThrow(/Secret taken exists already/);
    expect(b.state.api_key_secret).toBe("mine");
    expect(t.http.requests().some((r) => r.includes("/regenerate"))).toBe(false);
}, { explore: false }); // checks an error message, which faults change

test("a secret an earlier try wrote is written again", (t) => {
    const api = fake(t);
    // Create leaves the API key to the readiness check.
    api.fault("POST /gen-ai/agents/:uuid/api_keys", 500, { times: 1 });
    const a = agent(t);
    a.create();
    expect(a.state.setup_pending).toBe(true);
    // A check that writes the key's secret but isn't ready (no endpoint
    // yet) keeps no state: the next check finds the secret there.
    const made = live(api.state)[0];
    made.deployment.status = "STATUS_RUNNING";
    made.deployment.url = "";
    expect(() => a.checkReadiness()).toThrow(/not ready/);
    expect(api.state.keys.get(made.uuid)).toHaveLength(1);
    expect(a.state.api_key_secret ?? undefined).toBe(undefined);
    made.deployment.url = "https://agent.agents.do-ai.run";
    a.checkReadiness();
    expect(a.state.api_key_secret).toBe("weather-agent-agent-api-key");
    expect(api.state.keys.get(made.uuid)).toHaveLength(1);
    expect(a.state.api_key_uuid).toBe(api.state.keys.get(made.uuid)![0].uuid);
}, { explore: false }); // the test makes its own fault

test("the API key an older version made is found as the entity's", (_t) => {
    // The test API can't seed state (an older version's endpoint_api_key),
    // so the choice is checked on its own.
    expect(olderVersionKey([{ uuid: "k1", name: "default-key" }, { uuid: "k2", name: "ci" }])).toBe("k1");
    expect(olderVersionKey([{ uuid: "k1", name: "ci" }])).toBe(undefined);
    expect(olderVersionKey([{ uuid: "k1", name: "default-key" }, { uuid: "k2", name: "default-key" }])).toBe(undefined);
}, { explore: false }); // no requests

test("an update leaves attached knowledge bases and guardrails alone", (t) => {
    fake(t);
    const a = agent(t, { knowledge_base_uuids: ["kb-1"], guardrail_uuids: ["g-1"] });
    a.create();
    a.redefine({ ...a.definition, instruction: "be brief" });
    const before = t.http.requests().length;
    a.update();
    const sent = t.http.requests().slice(before);
    expect(sent.filter((r) => /\/(knowledge_bases|guardrails)/.test(r) && !r.startsWith("GET"))).toEqual([]);
}, { explore: false }); // the lifecycle test explores update

test("an agent on a model DigitalOcean no longer offers is updated, keeping its model; changing to one fails", (t) => {
    const api = fake(t);
    const a = agent(t);
    a.create();
    a.waitReady();
    const model = api.state.agents.get(a.state.id!)!.model;
    api.state.retired.add(model.uuid);
    a.redefine({ ...a.definition, instruction: "be brief" });
    a.update();
    expect(api.state.agents.get(a.state.id!)!.instruction).toBe("be brief");
    expect(api.state.agents.get(a.state.id!)!.model.uuid).toBe(model.uuid);
    expect(a.output.join("\n")).toContain("no longer offered for agents");
    a.redefine({ ...a.definition, model_id: "no-such-model" });
    expect(() => a.update()).toThrow(/no agent model no-such-model/);
}, { explore: false }); // the lifecycle test explores update

/** The requests that change something on DigitalOcean. */
function writes(t: Test): string[] {
    return t.http.requests().filter((r) => !r.startsWith("GET "));
}

test("adoption: an agent someone else made is used as it is with adopt: true", (t) => {
    const api = fake(t);
    const other = addAgent(api.state, { name: "weather-agent", instruction: "theirs", tags: ["their-tag"] });
    const a = agent(t, { adopt: true, visibility: "public", temperature: 0.1, guardrail_uuids: ["g-1"] });
    a.create();
    expect(a.state.existing).toBe(true);
    expect(a.state.id).toBe(other.uuid);
    a.waitReady();
    expect(a.state.endpoint).toContain("agents.do-ai.run");
    expect(() => a.do("create-api-key", { name: "x", secret: "x" })).toThrow(/was adopted/);
    expect(() => a.do("delete-api-key", { api_key_uuid: "k" })).toThrow(/was adopted/);
    a.redefine({ ...a.definition, instruction: "be brief" });
    a.update();
    a.waitDeleted();
    expect(writes(t)).toEqual([]);
    expect(live(api.state).map((x) => x.uuid)).toEqual([other.uuid]);
    expect(other.instruction).toBe("theirs");
    expect(other.tags).toEqual(["their-tag"]);
    expect(other.deployment.visibility).toBe("VISIBILITY_PRIVATE");
    expect(api.state.keys.get(other.uuid)).toHaveLength(0);
    expect(a.state.endpoint_api_key ?? undefined).toBe(undefined);
}, { explore: false }); // pins down that nothing is written; the lifecycle test explores create

test("adoption: adopt: true with no agent of that name makes the entity's own", (t) => {
    const api = fake(t);
    const a = agent(t, { adopt: true });
    a.create();
    expect(a.state.existing ?? false).toBe(false);
    a.waitReady();
    expect(api.state.keys.get(a.state.id!)).toHaveLength(1);
    a.waitDeleted();
    expect(api.state.agents.size).toBe(0);
}, { explore: false }); // same requests as the lifecycle test, which is explored

test("adoption: adopt: true refuses to pick among agents with the same name", (t) => {
    const api = fake(t);
    addAgent(api.state, { name: "weather-agent" });
    addAgent(api.state, { name: "weather-agent" });
    expect(() => agent(t, { adopt: true }).create()).toThrow(/2 agents are named weather-agent/);
    expect(writes(t)).toEqual([]);
}, { explore: false }); // checks an error message, which faults change

test("adoption: an agent whose create answer was lost is the entity's, not adopted", (t) => {
    const api = fake(t);
    api.fault("POST /gen-ai/agents", "lost", { times: 1 });
    const a = agent(t, { adopt: true });
    a.create();
    a.waitReady();
    expect(a.state.existing ?? false).toBe(false);
    expect(live(api.state)).toHaveLength(1);
    a.waitDeleted();
    expect(api.state.agents.size).toBe(0);
}, { explore: false }); // the test makes its own fault

test("publish and public_endpoint leave an agent private", (t) => {
    fake(t);
    const a = agent(t, { publish: true, public_endpoint: true });
    a.create();
    a.waitReady();
    a.update();
    expect(t.http.requests().some((r) => r.includes("/deployment_visibility"))).toBe(false);
    expect(a.state.visibility).not.toBe("public");
});
