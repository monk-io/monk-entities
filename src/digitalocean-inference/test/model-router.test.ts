// Tests for digitalocean-inference/model-router, run by
// `monk entity test src/digitalocean-inference`, against the fake model
// router API in fake-do-routers.ts.
import { test, expect, Test } from "monk/test";
import { adoptionContract } from "../../monkec/test/adoption.ts";
import { ModelRouter, ModelRouterDefinition } from "../model-router.ts";
import { routers, addRouter, PRESETS, RoutersState } from "./fake-do-routers.ts";

function fake(t: Test) {
    t.provider("digitalocean", { token: "test-token" });
    return t.use(routers);
}

function router(t: Test, def: Partial<ModelRouterDefinition> = {}) {
    return t.entity(ModelRouter, { name: "chat-router", preset: "general", ...def } as any);
}

function named(s: RoutersState, name: string): any[] {
    return [...s.routers.values()].filter((r) => r.name === name);
}

const MANAGED = "inference-router";

test("a model router goes through its lifecycle", (t) => {
    const api = fake(t);
    const r = router(t, { router_description: "chat traffic" });
    r.create();
    const made = named(api.state, "chat-router");
    expect(made).toHaveLength(1);
    expect(r.state.id).toBe(made[0].uuid);
    expect(r.state.existing ?? undefined).toBe(undefined);
    // The preset's configuration is sent; regions (deprecated) are not.
    expect(made[0].config).toEqual(PRESETS[0].config);
    expect(made[0].description).toBe("chat traffic");
    if (!t.exploring) expect("regions" in api.state.bodies[0].body).toBe(false);

    r.waitReady();

    // An update renames it and replaces its configuration, in place.
    r.redefine({
        name: "chat-router-2",
        fallback_models: ["openai-gpt-5.4-mini"],
        policies: [{ task_slug: "summarization", models: ["openai-gpt-5.4-mini"], prefer: "cheapest" }],
    });
    r.update();
    expect(r.state.id).toBe(made[0].uuid);
    expect(r.state.name).toBe("chat-router-2");
    expect(api.state.routers.get(made[0].uuid).config).toEqual({
        fallback_models: ["openai-gpt-5.4-mini"],
        policies: [{ task_slug: "summarization", models: ["openai-gpt-5.4-mini"], selection_policy: { prefer: "cheapest" } }],
    });

    r.waitDeleted();
    expect(r.state.id ?? undefined).toBe(undefined);
    expect([...api.state.routers.values()].map((x) => x.name)).toEqual([MANAGED]);
});

test("fallback_models or policies replace the preset's", (t) => {
    const api = fake(t);
    const r = router(t, { fallback_models: ["kimi-k2.6"] });
    r.create();
    const made = named(api.state, "chat-router")[0];
    expect(made.config.fallback_models).toEqual(["kimi-k2.6"]);
    expect(made.config.policies).toEqual(PRESETS[0].config.policies);
}, { explore: false }); // makes the lifecycle test's requests, explored there

test("a router without a preset needs no preset lookup", (t) => {
    const api = fake(t);
    const r = router(t, {
        preset: undefined,
        fallback_models: ["glm-5.3-flash"],
        policies: [{ custom_task: { name: "Tickets", description: "Sort support tickets" }, models: ["glm-5.3-flash"] }],
    });
    r.create();
    expect(t.http.requests().some((q) => q.includes("/presets"))).toBe(false);
    expect(named(api.state, "chat-router")[0].config.policies).toEqual([
        { custom_task: { name: "Tickets", description: "Sort support tickets" }, models: ["glm-5.3-flash"], selection_policy: { prefer: "none" } },
    ]);
});

test("a definition DigitalOcean would refuse fails before any create", (t) => {
    const api = fake(t);
    expect(() => router(t, { name: "Chat Router" }).create()).toThrow(/lowercase a-z, 0-9 and hyphens/);
    expect(() => router(t, { preset: undefined }).create()).toThrow(/at least one fallback model/);
    expect(() => router(t, { preset: "nope" }).create()).toThrow(/no model router preset nope; there are: general, writing/);
    expect(() => router(t, { policies: [{ task_slug: "summarization", models: [] }] }).create()).toThrow(/policies\[0\] needs at least one model/);
    expect(() => router(t, { policies: [{ models: ["x"] }] }).create()).toThrow(/either task_slug or custom_task/);
    expect(() => router(t, { policies: [{ task_slug: "summarization", models: ["x"], prefer: "best" }] }).create())
        .toThrow(/prefer must be none, cheapest or fastest/);
    expect(api.state.bodies).toHaveLength(0);
}, { explore: false }); // fails before any create

test("the router DigitalOcean manages is refused without adopt: true", (t) => {
    const api = fake(t);
    const managed = named(api.state, MANAGED)[0];
    const r = router(t, { name: MANAGED });
    expect(() => r.create()).toThrow(/adopt: true/);
    expect(r.state.id ?? undefined).toBe(undefined);
    expect(api.state.bodies).toHaveLength(0);
    expect(api.state.routers.get(managed.uuid)).toEqual(managed);
}, { explore: false }); // makes no writes; the lookup is explored in the adopt: true test

test("the router DigitalOcean manages is used as it is with adopt: true, never changed, and left in place", (t) => {
    const api = fake(t);
    const managed = named(api.state, MANAGED)[0];
    const r = router(t, { name: MANAGED, adopt: true });
    r.create();
    expect(r.state.id).toBe(managed.uuid);
    expect(r.state.existing).toBe(true);
    r.waitReady();
    r.redefine({ ...r.definition, fallback_models: ["kimi-k2.6"] });
    r.update();
    expect(r.output.join("\n")).toContain("was adopted (adopt: true); Monk doesn't update it");
    r.delete();
    expect(r.output.join("\n")).toContain("model router inference-router was adopted (adopt: true); Monk doesn't delete it");
    expect(api.state.bodies).toHaveLength(0);
    expect(api.state.routers.get(managed.uuid)).toEqual(managed);
});

test("one that existed before is used with adopt: true, and left in place on delete", (t) => {
    const api = fake(t);
    const other = addRouter(api.state, { name: "chat-router", description: "someone's" });
    const r = router(t, { adopt: true });
    r.create();
    expect(r.state.id).toBe(other.uuid);
    expect(r.state.existing).toBe(true);
    r.waitDeleted();
    expect(api.state.routers.has(other.uuid)).toBe(true);
    expect(api.state.bodies).toHaveLength(0);
}, { explore: false }); // the managed-router test explores the same requests

test("a lost create makes the router once", (t) => {
    const api = fake(t);
    api.fault("POST /gen-ai/models/routers", "lost", { times: 1 });
    const r = router(t);
    r.create();
    r.waitReady();
    expect(named(api.state, "chat-router")).toHaveLength(1);
    expect(r.state.id).toBe(named(api.state, "chat-router")[0].uuid);
    expect(r.state.existing ?? undefined).toBe(undefined);
    r.waitDeleted();
    expect(named(api.state, "chat-router")).toHaveLength(0);
});

test("a create still unknown is found by the readiness check, which never creates", (t) => {
    const api = fake(t);
    // The create is lost, and every look after it fails too (three looks,
    // each tried six times).
    api.fault("POST /gen-ai/models/routers", "lost", { times: 1 });
    api.fault("GET /gen-ai/models/routers", 503, { after: 1, times: 18 });
    const r = router(t);
    r.create();
    expect(r.state.create_sent).toBeDefined();
    expect(r.state.id).toBe(undefined);
    r.waitReady();
    expect(r.state.create_sent ?? undefined).toBe(undefined);
    expect(r.state.id).toBe(named(api.state, "chat-router")[0].uuid);
    expect(r.state.existing ?? undefined).toBe(undefined);
    expect(api.state.bodies.filter((b) => b.route === "POST")).toHaveLength(1);
}, { explore: false }); // pins down one sequence of faults itself

test("a router deleted outside fails the readiness check, and its delete is done", (t) => {
    const api = fake(t);
    const r = router(t);
    r.create();
    api.state.routers.delete(r.state.id!);
    expect(() => r.checkReadiness()).toThrow(/not found/);
    r.delete();
    expect(r.output.join("\n")).toContain("already deleted");
    expect(r.state.id ?? undefined).toBe(undefined);
}, { explore: false }); // deletes the router behind the entity's back

test("get shows the configuration, presets lists both kinds of presets", (t) => {
    fake(t);
    const r = router(t);
    r.create();
    r.do("get");
    const got = r.output.join("\n");
    expect(got).toContain("fallback models: deepseek-v4-flash-0731, glm-5.3-flash");
    expect(got).toContain("task summarization (prefer none): glm-5.3-flash, openai-gpt-5.6-luna");
    r.do("presets");
    const listed = r.output.join("\n");
    expect(listed).toContain("general\tGeneral");
    expect(listed).toContain("translation\tTranslation");
    expect(r.output.join("\n").includes("test-token")).toBe(false);
});

test("a router of the entity's deleted outside is made again by an update", (t) => {
    const api = fake(t);
    const r = router(t);
    r.create();
    const old = r.state.id!;
    api.state.routers.delete(old);
    r.redefine({ ...r.definition, router_description: "changed" });
    r.update();
    expect(r.output.join("\n")).toContain("is gone; creating it again");
    const made = named(api.state, "chat-router");
    expect(made).toHaveLength(1);
    expect(r.state.id).toBe(made[0].uuid);
    expect(r.state.id).not.toBe(old);
    expect(r.state.existing ?? undefined).toBe(undefined);
    r.waitReady();
}, { explore: false }); // deletes the router behind the entity's back

test("a router that existed before and is gone fails update clearly, and isn't made again", (t) => {
    const api = fake(t);
    const other = addRouter(api.state, { name: "chat-router", description: "someone's" });
    const r = router(t, { adopt: true });
    r.create();
    expect(r.state.existing).toBe(true);
    api.state.routers.delete(other.uuid);
    r.redefine({ ...r.definition, router_description: "changed" });
    expect(() => r.update()).toThrow(/existed before Monk and is gone/);
    expect(() => r.checkReadiness()).toThrow(/existed before Monk and is gone/);
    expect(named(api.state, "chat-router")).toHaveLength(0);
    r.delete();
    expect(r.state.id ?? undefined).toBe(undefined);
}, { explore: false }); // deletes the router behind the entity's back

let contractApi: any;
adoptionContract("a model router", {
    entity: ModelRouter,
    definition: { name: "chat-router", preset: "general" } as ModelRouterDefinition,
    setup: (t) => {
        contractApi = fake(t);
    },
    foreign: (_t) => {
        addRouter(contractApi.state, { name: "chat-router", description: "someone's" });
    },
    exists: (_t) => named(contractApi.state, "chat-router").length > 0,
    writes: (t) => t.http.requests().filter((r) => !r.startsWith("GET")).length,
    loseCreate: (_t) => contractApi.fault("POST /gen-ai/models/routers", "lost", { times: 1 }),
});
