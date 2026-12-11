// Tests for the schema entity, against the fake Glue API in fake-glue.ts.
import { test, expect, Test } from "monk/test";
import { adoptionContract } from "../../monkec/test/adoption.ts";
import { Schema, SchemaDefinition } from "../schema.ts";
import { glue, preexistingRegistry, preexistingSchema, isCall } from "./fake-glue.ts";
import { V1, V2, BAD } from "./defs.ts";

const SCHEMA: SchemaDefinition = {
    region: "us-east-1",
    registry_name: "events",
    schema_name: "clicks",
    data_format: "AVRO",
    compatibility: "BACKWARD",
    schema_definition: V1,
    schema_description: "click events",
    tags: { team: "data" },
};

function aws(t: Test) {
    t.provider("aws", { Access: "AKIAEXAMPLE", Secret: "secret" });
}

test("a schema is created with its first version, and becomes ready", (t) => {
    aws(t);
    const api = t.use(glue);
    preexistingRegistry(api.state, "events");
    const s = t.entity(Schema, SCHEMA);
    s.create();
    s.waitReady();
    const live = api.state.schemas.get("events/clicks")!;
    expect(live.compatibility).toBe("BACKWARD");
    expect(live.description).toBe("click events");
    expect(live.versions.length).toBe(1);
    expect(api.state.tags.get(live.arn)!["monk.io/owner"]).toContain("schema");
    expect(s.state.schema_arn).toBe("arn:aws:glue:us-east-1:123456789012:schema/events/clicks");
    expect(s.state.latest_schema_version).toBe(1);
    expect(s.state.schema_version_number).toBe(1);
    expect(s.state.schema_version_id).toBe(live.versions[0].id);
    expect(s.state.schema_version_status).toBe("AVAILABLE");
    expect(s.state.data_format).toBe("AVRO");
    expect(s.state.existing).toBe(false);
});

test("an invalid definition is refused before any request", (t) => {
    aws(t);
    t.use(glue);
    expect(() => t.entity(Schema, { ...SCHEMA, schema_name: "bad name" }).create()).toThrow(/Invalid schema name/);
    expect(() => t.entity(Schema, { ...SCHEMA, schema_definition: " " }).create()).toThrow(/schema_definition is required/);
    expect(() => t.entity(Schema, { ...SCHEMA, compatibility: "SOMETIMES" as any }).create()).toThrow(/Invalid compatibility/);
    expect(t.http.requests().length).toBe(0);
}, { explore: false });

test("a compatible schema_definition change registers a new version", (t) => {
    aws(t);
    const api = t.use(glue);
    preexistingRegistry(api.state, "events");
    const s = t.entity(Schema, SCHEMA);
    s.create();
    s.redefine({ ...SCHEMA, schema_definition: V2 });
    s.update();
    s.waitReady();
    const live = api.state.schemas.get("events/clicks")!;
    expect(live.versions.length).toBe(2);
    expect(s.state.latest_schema_version).toBe(2);
    expect(s.state.schema_version_number).toBe(2);
    expect(s.state.schema_version_id).toBe(live.versions[1].id);

    // Back to the first definition: its version is used, nothing registered.
    s.redefine({ ...SCHEMA, schema_definition: V1 });
    s.update();
    expect(live.versions.length).toBe(2);
    expect(s.state.schema_version_number).toBe(1);
});

test("an incompatible schema_definition change is refused and leaves no failed version", (t) => {
    aws(t);
    const api = t.use(glue);
    preexistingRegistry(api.state, "events");
    const s = t.entity(Schema, SCHEMA);
    s.create();
    s.redefine({ ...SCHEMA, schema_definition: BAD });
    expect(() => s.update()).toThrow(/refused the new schema_definition.*BACKWARD-compatible/);
    const live = api.state.schemas.get("events/clicks")!;
    expect(live.versions.map((v) => v.status)).toEqual(["AVAILABLE"]);
    expect(s.state.schema_version_number).toBe(1);

    // With compatibility NONE it is taken.
    s.redefine({ ...SCHEMA, schema_definition: BAD, compatibility: "NONE" });
    s.update();
    expect(live.compatibility).toBe("NONE");
    expect(live.versions.filter((v) => v.status === "AVAILABLE").length).toBe(2);
    expect(s.state.compatibility).toBe("NONE");
});

test("update changes description, compatibility and tags, and nothing when nothing changed", (t) => {
    aws(t);
    const api = t.use(glue);
    preexistingRegistry(api.state, "events");
    const s = t.entity(Schema, SCHEMA);
    s.create();
    s.redefine({ ...SCHEMA, schema_description: "all clicks", compatibility: "FULL", tags: { env: "prod" } });
    s.update();
    const live = api.state.schemas.get("events/clicks")!;
    expect(live.description).toBe("all clicks");
    expect(live.compatibility).toBe("FULL");
    const tags = api.state.tags.get(live.arn)!;
    expect(tags.env).toBe("prod");
    expect("team" in tags).toBe(false);
    expect(tags["monk.io/owner"]).toContain("schema");
    if (!t.exploring) {
        expect(api.state.changes).toEqual([
            "CreateSchema events/clicks",
            "UpdateSchema events/clicks FULL",
            "UntagResource team",
            "TagResource env",
        ]);
    }
});

test("schema_name, registry_name and data_format cannot change", (t) => {
    aws(t);
    const api = t.use(glue);
    preexistingRegistry(api.state, "events");
    const s = t.entity(Schema, SCHEMA);
    s.create();
    s.redefine({ ...SCHEMA, schema_name: "clicks-2" });
    expect(() => s.update()).toThrow(/cannot change/);
    s.redefine({ ...SCHEMA, data_format: "JSON" });
    expect(() => s.update()).toThrow(/cannot be changed/);
}, { explore: false });

test("a schema that exists is adopted as it is with adopt: true, and left in place on delete", (t) => {
    aws(t);
    const api = t.use(glue);
    preexistingSchema(api.state, "events", "clicks", V1);
    const s = t.entity(Schema, { ...SCHEMA, schema_definition: V2, adopt: true });
    s.create();
    s.waitReady();
    expect(s.state.existing).toBe(true);
    expect(s.state.schema_version_number).toBe(1);
    expect(api.state.schemas.get("events/clicks")!.versions.length).toBe(1);
    // Update registers no version and changes nothing in it.
    s.update();
    expect(api.state.schemas.get("events/clicks")!.versions.length).toBe(1);
    s.waitDeleted();
    expect(api.state.schemas.has("events/clicks")).toBe(true);
    if (!t.exploring) expect(api.state.changes).toEqual([]);
});

test("a schema whose create answer was lost is made once and is the entity's own", (t) => {
    aws(t);
    const api = t.use(glue);
    preexistingRegistry(api.state, "events");
    api.fault("POST /", "lost", { times: 1, when: (req) => isCall(req, "CreateSchema") });
    const s = t.entity(Schema, SCHEMA);
    s.create();
    s.waitReady();
    expect(api.state.schemas.size).toBe(1);
    expect(s.state.existing).toBe(false);
    expect(s.state.schema_version_number).toBe(1);
    s.waitDeleted();
    expect(api.state.schemas.size).toBe(0);
}, { explore: false });

test("a schema this entity made in a failed earlier step is its own", (t) => {
    aws(t);
    const api = t.use(glue);
    preexistingRegistry(api.state, "events");
    api.fault("POST /", "lost", { times: 1, when: (req) => isCall(req, "CreateSchema") });
    let failing = true;
    api.fault("POST /", 500, { after: 1, times: 100, when: (req) => failing && isCall(req, "GetSchema") });
    const s = t.entity(Schema, SCHEMA);
    expect(() => s.create()).toThrow();
    failing = false;
    s.create();
    expect(s.state.existing).toBe(false);
    expect(s.state.schema_version_number).toBe(1);
}, { explore: false });

test("delete removes the schema; one gone already counts as deleted", (t) => {
    aws(t);
    const api = t.use(glue);
    preexistingRegistry(api.state, "events");
    const s = t.entity(Schema, SCHEMA);
    s.create();
    s.waitDeleted();
    expect(api.state.schemas.size).toBe(0);

    const r = t.entity(Schema, SCHEMA);
    r.create();
    api.state.schemas.delete("events/clicks");
    r.delete();
    expect(r.output.join("\n")).toContain("gone already");
});

test("the actions show, register, list, diff and check versions", (t) => {
    aws(t);
    const api = t.use(glue);
    preexistingRegistry(api.state, "events");
    const s = t.entity(Schema, SCHEMA);
    s.create();
    s.do("get-info");
    expect(s.output.join("\n")).toContain("Compatibility: BACKWARD");
    s.do("register-version", { schema_definition: V2 });
    expect(s.output.join("\n")).toContain("version 2");
    s.do("list-versions");
    expect(s.output.join("\n")).toContain("Version 2 (latest)");
    s.do("get-version", { version_number: "1" });
    expect(s.output.join("\n")).toContain('"name":"id"');
    s.do("get-definition");
    expect(s.output.join("\n")).toContain("source");
    s.do("get-diff");
    expect(s.output.join("\n")).toContain("v1 -> v2");
    s.do("check-validity", { schema_definition: V2 });
    expect(s.output.join("\n")).toContain("is valid AVRO");
    s.do("check-validity", { schema_definition: "{nope" });
    expect(s.output.join("\n")).toContain("not valid");
    expect(() => s.do("register-version", { schema_definition: BAD })).toThrow(/refused/);
    expect(api.state.schemas.get("events/clicks")!.versions.length).toBe(2);
});

test("actions on a schema not created say so", (t) => {
    aws(t);
    t.use(glue);
    const s = t.entity(Schema, SCHEMA);
    expect(() => s.do("get-info")).toThrow(/not created/);
}, { explore: false });

// The adoption rule (doc/resilience.md): someone else's schema is refused
// without adopt: true, used as it is with it, and a schema whose create
// answer was lost is this entity's.
let contractApi: any;
adoptionContract("a Glue schema", {
    entity: Schema,
    definition: SCHEMA,
    setup: (t) => { aws(t); contractApi = t.use(glue); preexistingRegistry(contractApi.state, "events"); },
    foreign: (_t) => { preexistingSchema(contractApi.state, "events", "clicks", V1); },
    exists: (_t) => contractApi.state.schemas.has("events/clicks"),
    writes: (_t) => contractApi.state.changes.length,
    loseCreate: (_t) => contractApi.fault("POST /", "lost", { times: 1, when: (req: any) => isCall(req, "CreateSchema") }),
});
