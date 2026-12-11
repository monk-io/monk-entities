// Tests for the schema-version entity, against the fake Glue API in fake-glue.ts.
import { test, expect, Test } from "monk/test";
import { adoptionContract } from "../../monkec/test/adoption.ts";
import { SchemaVersion, SchemaVersionDefinition } from "../schema-version.ts";
import { glue, preexistingSchema, addVersion, isCall, GlueState, FakeVersion } from "./fake-glue.ts";
import { V1, V2, V3, BAD } from "./defs.ts";

const VERSION: SchemaVersionDefinition = {
    region: "us-east-1",
    registry_name: "events",
    schema_name: "clicks",
    schema_definition: V2,
    version_metadata: { author: "data-team", change: "added-source" },
};

function aws(t: Test) {
    t.provider("aws", { Access: "AKIAEXAMPLE", Secret: "secret" });
}

function setup(st: GlueState) {
    return preexistingSchema(st, "events", "clicks", V1);
}

function meta(v: FakeVersion | undefined): Record<string, string[]> {
    const out: Record<string, string[]> = {};
    for (const m of v?.metadata ?? []) (out[m.key] = out[m.key] ?? []).push(m.value);
    return out;
}

test("a version is registered with its metadata and an owner marker, and becomes ready", (t) => {
    aws(t);
    const api = t.use(glue);
    const schema = setup(api.state);
    const v = t.entity(SchemaVersion, VERSION);
    v.create();
    v.waitReady();
    expect(schema.versions.length).toBe(2);
    const live = schema.versions[1];
    expect(v.state.schema_version_id).toBe(live.id);
    expect(v.state.version_number).toBe(2);
    expect(v.state.status).toBe("AVAILABLE");
    expect(v.state.schema_arn).toBe(schema.arn);
    expect(v.state.data_format).toBe("AVRO");
    expect(v.state.existing).toBe(false);
    const m = meta(live);
    expect(m.author).toEqual(["data-team"]);
    expect(m.change).toEqual(["added-source"]);
    expect(m["monk.io/owner"][0]).toContain("schema-version");
});

test("metadata with spaces, or too much of it, is refused before any request", (t) => {
    aws(t);
    t.use(glue);
    expect(() => t.entity(SchemaVersion, { ...VERSION, version_metadata: { note: "has spaces" } }).create()).toThrow(/without spaces/);
    const many: Record<string, string> = {};
    for (let i = 0; i < 10; i++) many[`k${i}`] = "v";
    expect(() => t.entity(SchemaVersion, { ...VERSION, version_metadata: many }).create()).toThrow(/at most 9/);
    expect(t.http.requests().length).toBe(0);
}, { explore: false });

test("an incompatible version is refused, and the failed version removed", (t) => {
    aws(t);
    const api = t.use(glue);
    const schema = setup(api.state);
    const v = t.entity(SchemaVersion, { ...VERSION, schema_definition: BAD });
    expect(() => v.create()).toThrow(/refused.*failed version 2 was removed/);
    expect(schema.versions.length).toBe(1);
}, { explore: false });

test("a version that holds the definition already is adopted with adopt: true and kept on delete", (t) => {
    aws(t);
    const api = t.use(glue);
    const schema = setup(api.state);
    const v = t.entity(SchemaVersion, { ...VERSION, schema_definition: V1, adopt: true });
    v.create();
    v.waitReady();
    expect(v.state.existing).toBe(true);
    expect(v.state.version_number).toBe(1);
    expect(schema.versions[0].metadata.length).toBe(0);
    v.update();
    expect(schema.versions[0].metadata.length).toBe(0);
    v.waitDeleted();
    expect(schema.versions.length).toBe(1);
});

test("a version whose register answer was lost is registered once and is the entity's own", (t) => {
    aws(t);
    const api = t.use(glue);
    const schema = setup(api.state);
    api.fault("POST /", "lost", { times: 1, when: (req) => isCall(req, "RegisterSchemaVersion") });
    const v = t.entity(SchemaVersion, VERSION);
    v.create();
    expect(schema.versions.length).toBe(2);
    expect(v.state.existing).toBe(false);
    expect(meta(schema.versions[1])["monk.io/owner"].length).toBe(1);
    v.waitDeleted();
    expect(schema.versions.length).toBe(1);
}, { explore: false });

test("a version this entity registered in a failed earlier step is its own", (t) => {
    aws(t);
    const api = t.use(glue);
    const schema = setup(api.state);
    // Registered and marked, but setting the metadata fails until the step gives up.
    let failing = true;
    api.fault("POST /", 400, { times: 100, when: (req) => failing && isCall(req, "PutSchemaVersionMetadata") && req.json().MetadataKeyValue.MetadataKey === "author" });
    const v = t.entity(SchemaVersion, VERSION);
    expect(() => v.create()).toThrow();
    expect(schema.versions.length).toBe(2);
    failing = false;
    v.create();
    expect(v.state.existing).toBe(false);
    expect(meta(schema.versions[1]).author).toEqual(["data-team"]);
}, { explore: false });

test("update brings metadata to the definition's, keeping the owner marker", (t) => {
    aws(t);
    const api = t.use(glue);
    const schema = setup(api.state);
    const v = t.entity(SchemaVersion, VERSION);
    v.create();
    v.redefine({ ...VERSION, version_metadata: { author: "platform", ticket: "DATA-1" } });
    v.update();
    const m = meta(schema.versions[1]);
    expect(m.author).toEqual(["platform"]);
    expect(m.ticket).toEqual(["DATA-1"]);
    expect("change" in m).toBe(false);
    expect(m["monk.io/owner"].length).toBe(1);
    if (!t.exploring) {
        const before = api.state.changes.length;
        v.redefine({ ...VERSION, version_metadata: { ticket: "DATA-1", author: "platform" } });
        v.update();
        expect(api.state.changes.length).toBe(before);
    }
});

test("a schema_definition change registers the new version and removes the old one", (t) => {
    aws(t);
    const api = t.use(glue);
    const schema = setup(api.state);
    const v = t.entity(SchemaVersion, VERSION);
    v.create();
    v.redefine({ ...VERSION, schema_definition: V3 });
    v.update();
    v.waitReady();
    expect(schema.versions.map((x) => x.number)).toEqual([1, 3]);
    expect(v.state.version_number).toBe(3);
    expect(meta(schema.versions[1]).author).toEqual(["data-team"]);
});

test("delete removes the version; one gone already counts as deleted", (t) => {
    aws(t);
    const api = t.use(glue);
    const schema = setup(api.state);
    const v = t.entity(SchemaVersion, VERSION);
    v.create();
    v.waitDeleted();
    expect(schema.versions.length).toBe(1);

    const w = t.entity(SchemaVersion, VERSION);
    w.create();
    schema.versions.pop();
    w.delete();
    expect(w.output.join("\n")).toContain("gone already");
});

test("a version Glue keeps as the checkpoint is left for the schema's delete", (t) => {
    aws(t);
    const api = t.use(glue);
    const schema = setup(api.state);
    const v = t.entity(SchemaVersion, VERSION);
    v.create();
    schema.checkpoint = 2;
    v.delete();
    expect(v.output.join("\n")).toContain("checkpoint");
    v.waitDeleted();
    expect(schema.versions.length).toBe(2);
});

test("the actions show and change metadata", (t) => {
    aws(t);
    const api = t.use(glue);
    const schema = setup(api.state);
    const v = t.entity(SchemaVersion, VERSION);
    v.create();
    v.do("get-info");
    expect(v.output.join("\n")).toContain("Version Number: 2");
    expect(v.output.join("\n")).toContain("author: data-team");
    v.do("get-definition");
    expect(v.output.join("\n")).toContain("source");
    v.do("put-metadata", { key: "reviewed", value: "yes" });
    v.do("put-metadata", { key: "reviewed", value: "yes" });
    expect(v.output.join("\n")).toContain("already");
    v.do("query-metadata", { key: "reviewed" });
    expect(v.output.join("\n")).toContain("reviewed: yes");
    expect(v.output.join("\n")).not.toContain("author");
    v.do("remove-metadata", { key: "reviewed" });
    expect("reviewed" in meta(schema.versions[1])).toBe(false);
    v.do("remove-metadata", { key: "reviewed" });
    expect(v.output.join("\n")).toContain("not found");
    v.do("check-validity");
    expect(v.output.join("\n")).toContain("valid and available");
    expect(() => v.do("put-metadata", { key: "x" })).toThrow(/value is required/);
});

test("actions on a version not registered say so", (t) => {
    aws(t);
    t.use(glue);
    const v = t.entity(SchemaVersion, VERSION);
    expect(() => v.do("get-info")).toThrow(/not created/);
}, { explore: false });

// The adoption rule (doc/resilience.md): a version holding the definition
// that someone else registered is refused without adopt: true, used as it is
// with it, and a version whose register answer was lost is this entity's.
let contractApi: any;
adoptionContract("a Glue schema version", {
    entity: SchemaVersion,
    definition: VERSION,
    setup: (t) => { aws(t); contractApi = t.use(glue); setup(contractApi.state); },
    foreign: (_t) => { addVersion(contractApi.state, contractApi.state.schemas.get("events/clicks"), V2); },
    exists: (_t) => contractApi.state.schemas.get("events/clicks").versions.some((v: FakeVersion) => v.definition === V2),
    writes: (_t) => contractApi.state.changes.length,
    loseCreate: (_t) => contractApi.fault("POST /", "lost", { times: 1, when: (req: any) => isCall(req, "RegisterSchemaVersion") }),
});
