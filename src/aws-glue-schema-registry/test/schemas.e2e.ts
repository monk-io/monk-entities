// End-to-end: a registry, an Avro schema and a schema version run by Monk
// from e2e/schemas.yaml against the cluster's AWS credentials. The schema
// evolves through monk update: a compatible change adds a version, a
// breaking one is refused. Then a schema version is registered on top, and
// everything is deleted in order.
//
//   monk entity test --e2e src/aws-glue-schema-registry
import { e2e, expect } from "monk/e2e";
import { Registry } from "../registry.ts";
import { Schema } from "../schema.ts";
import { SchemaVersion } from "../schema-version.ts";

const NS = "aws-glue-schema-registry-e2e";
const V1 = '{"type":"record","name":"Event","namespace":"monk.e2e","fields":[{"name":"id","type":"string"}]}';
const V2 = '{"type":"record","name":"Event","namespace":"monk.e2e","fields":[{"name":"id","type":"string"},{"name":"source","type":["null","string"],"default":null}]}';
const BAD = '{"type":"record","name":"Event","namespace":"monk.e2e","fields":[{"name":"id","type":"string"},{"name":"must","type":"string"}]}';

e2e("a schema evolves in its registry, refuses a breaking change, and takes a version", (c) => {
    c.load("e2e/schemas.yaml", { vars: { schema: V1 } });
    c.run(`${NS}/stack`, { wait: false });
    c.waitReady(`${NS}/stack`, { timeout: 600 });

    const registry = c.entity(Registry, `${NS}/registry`);
    expect(registry.state.registry_name).toBe(`monk-entities-test-e2e-${c.id}`);
    expect(registry.state.registry_arn).toContain(`:registry/monk-entities-test-e2e-${c.id}`);
    expect(registry.state.existing ?? false).toBe(false);
    const first = c.entity(Schema, `${NS}/schema`);
    expect(first.state.schema_arn).toContain(`:schema/monk-entities-test-e2e-${c.id}/events`);
    expect(first.state.schema_version_number).toBe(1);
    expect(first.state.existing ?? false).toBe(false);

    // A compatible change (an optional field) adds version 2.
    c.load("e2e/schemas.yaml", { vars: { schema: V2 } });
    c.update(`${NS}/stack`);
    const second = c.entity(Schema, `${NS}/schema`);
    expect(second.state.schema_version_number).toBe(2);
    expect(second.state.latest_schema_version).toBe(2);
    expect(second.state.schema_version_id).not.toBe(first.state.schema_version_id);

    // A breaking change (a required field) is refused under BACKWARD.
    c.load("e2e/schemas.yaml", { vars: { schema: BAD } });
    let refused = false;
    try {
        c.update(`${NS}/stack`);
    } catch (_e) {
        refused = true;
    }
    expect(refused).toBe(true);
    expect(c.entity(Schema, `${NS}/schema`).state.schema_version_number).toBe(2);
    c.load("e2e/schemas.yaml", { vars: { schema: V2 } });
    c.update(`${NS}/stack`);

    // A version on top of version 2, with metadata.
    c.run(`${NS}/version`, { wait: false });
    c.waitReady(`${NS}/version`, { timeout: 300 });
    const version = c.entity(SchemaVersion, `${NS}/version`);
    // Glue does not reuse the number of the refused version.
    expect((version.state.version_number ?? 0) > 2).toBe(true);
    expect(version.state.status).toBe("AVAILABLE");
    expect(version.state.existing ?? false).toBe(false);

    const actions: [string, string, Record<string, string>][] = [
        [`${NS}/schema`, "list-versions", {}],
        [`${NS}/schema`, "get-diff", { first_version: "1", second_version: "2" }],
        [`${NS}/schema`, "get-info", {}],
        [`${NS}/version`, "get-info", {}],
        [`${NS}/version`, "query-metadata", {}],
        [`${NS}/registry`, "list-schemas", {}],
    ];
    for (const [path, name, args] of actions) expect(c.do(path, name, args)).toBe(true);

    // Delete in order: the version, the schema, then the registry.
    c.delete(`${NS}/version`);
    c.delete(`${NS}/schema`);
    c.delete(`${NS}/registry`);
});
