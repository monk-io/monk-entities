// Tests for the registry entity, run by `monk entity test src/aws-glue-schema-registry`,
// against the fake Glue API in fake-glue.ts.
import { test, expect, json, Test } from "monk/test";
import { adoptionContract } from "../../monkec/test/adoption.ts";
import { Registry, RegistryDefinition } from "../registry.ts";
import { glue, preexistingRegistry, isCall, GLUE } from "./fake-glue.ts";

const REGISTRY: RegistryDefinition = {
    region: "us-east-1",
    registry_name: "events",
    registry_description: "event schemas",
    tags: { team: "data" },
};

function aws(t: Test) {
    t.provider("aws", { Access: "AKIAEXAMPLE", Secret: "secret" });
}

test("a registry is created with its description and tags, and becomes ready", (t) => {
    aws(t);
    const api = t.use(glue);
    const r = t.entity(Registry, REGISTRY);
    r.create();
    r.waitReady();
    const live = api.state.registries.get("events");
    expect(live?.description).toBe("event schemas");
    const tags = api.state.tags.get(live!.arn)!;
    expect(tags.team).toBe("data");
    expect(tags["monk.io/owner"]).toContain("registry");
    expect(r.state.registry_arn).toBe("arn:aws:glue:us-east-1:123456789012:registry/events");
    expect(r.state.registry_name).toBe("events");
    expect(r.state.status).toBe("AVAILABLE");
    expect(r.state.existing).toBe(false);
});

test("an invalid registry name is refused before any request", (t) => {
    aws(t);
    t.use(glue);
    const r = t.entity(Registry, { region: "us-east-1", registry_name: "bad name!" });
    expect(() => r.create()).toThrow(/Invalid registry name/);
    expect(t.http.requests().length).toBe(0);
}, { explore: false });

test("update changes only what differs, and keeps the owner tag", (t) => {
    aws(t);
    const api = t.use(glue);
    const r = t.entity(Registry, REGISTRY);
    r.create();
    r.redefine({ ...REGISTRY, registry_description: "all event schemas", tags: { env: "prod" } });
    r.update();
    const live = api.state.registries.get("events")!;
    expect(live.description).toBe("all event schemas");
    const tags = api.state.tags.get(live.arn)!;
    expect(tags.env).toBe("prod");
    expect("team" in tags).toBe(false);
    expect(tags["monk.io/owner"]).toContain("registry");
    if (!t.exploring) {
        expect(api.state.changes).toEqual([
            "CreateRegistry events",
            "UpdateRegistry events",
            "UntagResource team",
            "TagResource env",
        ]);
    }
    const before = api.state.changes.length;
    r.update();
    expect(api.state.changes.length).toBe(before);
});

test("a registry_name change is refused", (t) => {
    aws(t);
    t.use(glue);
    const r = t.entity(Registry, REGISTRY);
    r.create();
    r.redefine({ ...REGISTRY, registry_name: "events-2" });
    expect(() => r.update()).toThrow(/cannot be renamed/);
}, { explore: false });

test("a registry that exists is adopted as it is with adopt: true, and left in place on delete", (t) => {
    aws(t);
    const api = t.use(glue);
    preexistingRegistry(api.state, "events");
    const r = t.entity(Registry, { ...REGISTRY, adopt: true });
    r.create();
    expect(r.state.existing).toBe(true);
    expect(api.state.registries.get("events")?.description).toBe("someone else's");
    r.update();
    expect(api.state.registries.get("events")?.description).toBe("someone else's");
    r.waitDeleted();
    expect(api.state.registries.has("events")).toBe(true);
    if (!t.exploring) expect(api.state.changes).toEqual([]);
});

test("a registry this entity made in a failed earlier step is its own", (t) => {
    aws(t);
    const api = t.use(glue);
    // The create goes through but its answer is lost, and looking for the
    // registry fails until the step gives up.
    api.fault("POST /", "lost", { times: 1, when: (req) => isCall(req, "CreateRegistry") });
    let failing = true;
    api.fault("POST /", 500, { after: 1, times: 100, when: (req) => failing && isCall(req, "GetRegistry") });
    const r = t.entity(Registry, REGISTRY);
    expect(() => r.create()).toThrow();
    expect(api.state.registries.size).toBe(1);
    failing = false;
    r.create();
    expect(r.state.existing).toBe(false);
    r.waitDeleted();
    expect(api.state.registries.has("events")).toBe(false);
}, { explore: false });

test("a registry whose create answer was lost is made once and is the entity's own", (t) => {
    aws(t);
    const api = t.use(glue);
    api.fault("POST /", "lost", { times: 1, when: (req) => isCall(req, "CreateRegistry") });
    const r = t.entity(Registry, REGISTRY);
    r.create();
    expect(api.state.registries.size).toBe(1);
    expect(r.state.existing).toBe(false);
    expect(r.state.registry_arn).toContain(":registry/events");
}, { explore: false });

test("delete removes the registry and waits until it is gone; one gone already counts as deleted", (t) => {
    aws(t);
    const api = t.use(glue);
    const r = t.entity(Registry, REGISTRY);
    r.create();
    r.waitDeleted();
    expect(api.state.registries.size).toBe(0);

    const s = t.entity(Registry, REGISTRY);
    s.create();
    api.state.registries.delete("events");
    s.delete();
    expect(s.output.join("\n")).toContain("gone already");
});

test("delete of a registry never created touches nothing", (t) => {
    aws(t);
    t.use(glue);
    const r = t.entity(Registry, REGISTRY);
    r.waitDeleted();
    expect(t.http.requests().length).toBe(0);
}, { explore: false });

test("update makes a registry deleted outside Monk again", (t) => {
    aws(t);
    const api = t.use(glue);
    const r = t.entity(Registry, REGISTRY);
    r.create();
    api.state.registries.delete("events");
    r.redefine({ ...REGISTRY, registry_description: "again" });
    r.update();
    expect(api.state.registries.has("events")).toBe(true);
    expect(r.state.existing).toBe(false);
});

test("the actions show the registry, its schemas and the region's registries", (t) => {
    aws(t);
    t.use(glue);
    const r = t.entity(Registry, REGISTRY);
    r.create();
    r.do("get-info");
    expect(r.output.join("\n")).toContain("Registry: events");
    expect(r.output.join("\n")).toContain("team: data");
    r.do("list-schemas");
    expect(r.output.join("\n")).toContain("No schemas found");
    r.do("list-registries", { max_results: "10" });
    expect(r.output.join("\n")).toContain("events (current)");
});

test("actions on a registry not created say so", (t) => {
    aws(t);
    t.use(glue);
    const r = t.entity(Registry, REGISTRY);
    expect(() => r.do("get-info")).toThrow(/not created/);
}, { explore: false });

test("an AWS error is reported with its type and message", (t) => {
    aws(t);
    t.use(glue);
    t.http.handle(`POST ${GLUE}/`, () => json(400, { __type: "com.amazonaws.glue#AccessDeniedException", Message: "not allowed" }));
    const r = t.entity(Registry, REGISTRY);
    expect(() => r.create()).toThrow(/400 AccessDeniedException: not allowed/);
}, { explore: false });

// The adoption rule (doc/resilience.md): someone else's registry is refused
// without adopt: true, used as it is with it, and a registry whose create
// answer was lost is this entity's.
let contractApi: any;
adoptionContract("a Glue schema registry", {
    entity: Registry,
    definition: REGISTRY,
    setup: (t) => { aws(t); contractApi = t.use(glue); },
    foreign: (_t) => { preexistingRegistry(contractApi.state, "events"); },
    exists: (_t) => contractApi.state.registries.has("events"),
    writes: (_t) => contractApi.state.changes.length,
    loseCreate: (_t) => contractApi.fault("POST /", "lost", { times: 1, when: (req: any) => isCall(req, "CreateRegistry") }),
});
