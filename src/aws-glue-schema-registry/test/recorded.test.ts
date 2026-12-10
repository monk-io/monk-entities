// A registry, a schema that evolves and a schema version against the real
// Glue Schema Registry, replayed from test/recordings/ on plain runs.
// Record it again with:
//   set -a; . <file with AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY>; set +a
//   GLUE_TEST_SUFFIX=$(date +%s) monk entity test --record --run recorded src/aws-glue-schema-registry
// then replace the AWS account ID in test/recordings/ with 123456789012.
// (The recorder redacts fields that look like people, such as an "author"
// metadata key, so the test avoids them.)
import { test, expect, Test } from "monk/test";
import { Registry } from "../registry.ts";
import { Schema, SchemaDefinition } from "../schema.ts";
import { SchemaVersion } from "../schema-version.ts";
import { V1, V2, V3, BAD } from "./defs.ts";

const API = "https://glue.us-east-1.amazonaws.com";

function live(t: Test) {
    t.recorded(API);
    t.provider("aws", {
        Access: t.env("AWS_ACCESS_KEY_ID", "AKIAEXAMPLE", { secret: true }),
        Secret: t.env("AWS_SECRET_ACCESS_KEY", "secret", { secret: true }),
    });
}

/** A suffix for names: the time of a live run, the recorded one on replays. */
function suffix(t: Test): string {
    return t.env("GLUE_TEST_SUFFIX", String(Date.now() % 100000000));
}

test("recorded: a registry holds a schema that evolves, refuses a breaking change, and takes a version", (t) => {
    live(t);
    const id = suffix(t);
    const registryName = `monk-entities-test-glue-${id}`;

    const registry = t.entity(Registry, {
        region: "us-east-1",
        registry_name: registryName,
        registry_description: "monk-entities test registry",
        tags: { purpose: "monk-entities-test" },
    });
    registry.create();
    registry.waitReady(20);
    expect(registry.state.existing).toBe(false);
    if (!t.exploring) expect(registry.state.registry_arn).toContain(`:registry/${registryName}`);
    registry.redefine({ ...registry.definition, registry_description: "updated", tags: { purpose: "monk-entities-test", stage: "updated" } });
    registry.update();

    const schemaDef: SchemaDefinition = {
        region: "us-east-1",
        registry_name: registryName,
        schema_name: "events",
        data_format: "AVRO",
        compatibility: "BACKWARD",
        schema_definition: V1,
        schema_description: "test events",
        tags: { purpose: "monk-entities-test" },
    };
    const schema = t.entity(Schema, schemaDef);
    schema.create();
    schema.waitReady(20);
    expect(schema.state.existing).toBe(false);
    if (!t.exploring) expect(schema.state.schema_version_number).toBe(1);

    // A compatible change adds version 2.
    schema.redefine({ ...schemaDef, schema_definition: V2 });
    schema.update();
    schema.waitReady(20);
    if (!t.exploring) {
        expect(schema.state.schema_version_number).toBe(2);
        expect(schema.state.latest_schema_version).toBe(2);
    }

    // A breaking change is refused, and leaves no failed version behind.
    schema.redefine({ ...schemaDef, schema_definition: BAD });
    expect(() => schema.update()).toThrow(/refused/);

    // FULL compatibility, checkpointed at version 2.
    schema.redefine({ ...schemaDef, schema_definition: V2, compatibility: "FULL" });
    schema.update();
    schema.waitReady(20);
    if (!t.exploring) expect(schema.state.compatibility).toBe("FULL");

    const version = t.entity(SchemaVersion, {
        region: "us-east-1",
        registry_name: registryName,
        schema_name: "events",
        schema_definition: V3,
        version_metadata: { stage: "monk-entities-test" },
    });
    version.create();
    version.waitReady(20);
    expect(version.state.existing).toBe(false);
    if (!t.exploring) expect(version.state.status).toBe("AVAILABLE");
    version.redefine({ ...version.definition, version_metadata: { stage: "updated", ticket: "GLUE-1" } });
    version.update();
    version.do("query-metadata");
    if (!t.exploring) {
        const out = version.output.join("\n");
        expect(out).toContain("stage: updated");
        expect(out).toContain("ticket: GLUE-1");
    }
    version.do("get-info");

    schema.do("list-versions");
    if (!t.exploring) expect(schema.output.join("\n")).toContain("Total: 3 version(s)");
    schema.do("get-diff", { first_version: "1", second_version: "2" });
    schema.do("check-validity", { schema_definition: V3 });
    schema.do("get-info");
    registry.do("get-info");
    registry.do("list-schemas");
    if (!t.exploring) expect(registry.output.join("\n")).toContain("events");

    version.waitDeleted();
    schema.waitDeleted();
    registry.waitDeleted();
}, {
    // Faults are explored against fake-glue.ts, which keeps state: a replay
    // doesn't, so after a lost create or register its recorded reads answer
    // for another moment of the run and the test fails for that reason alone.
    explore: false,
});
