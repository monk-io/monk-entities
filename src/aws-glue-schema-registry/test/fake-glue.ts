// A fake of the Glue Schema Registry JSON API (X-Amz-Target:
// AWSGlue.<Action>) for this package's tests. Every call is a POST to / in
// us-east-1. As Glue does: creates of a name that exists fail with
// AlreadyExistsException; RegisterSchemaVersion with a definition a version
// holds returns that version; a version that breaks the schema's
// compatibility is stored with status FAILURE; deleting a registry deletes
// its schemas; the checkpoint version can't be deleted.
//
// Compatibility is checked roughly, for Avro records: under any mode but
// NONE a new version may not add a field without a default.
import { fakeApi, json, Request, Response } from "monk/test";

export const GLUE = "https://glue.us-east-1.amazonaws.com";
const ACCOUNT = "123456789012";
const NOW = "2026-01-01T00:00:00.000Z";

export interface FakeVersion {
    id: string;
    number: number;
    definition: string;
    status: string;
    metadata: { key: string; value: string }[];
}

export interface FakeSchema {
    name: string;
    registry: string;
    arn: string;
    format: string;
    compatibility: string;
    description?: string;
    checkpoint: number;
    next: number;
    versions: FakeVersion[];
}

export interface FakeRegistry {
    name: string;
    arn: string;
    description?: string;
}

export interface GlueState {
    registries: Map<string, FakeRegistry>;
    schemas: Map<string, FakeSchema>; // by "registry/name"
    tags: Map<string, Record<string, string>>; // by ARN
    next: number;
    /** The calls that changed something, in order: "CreateRegistry r", ... */
    changes: string[];
}

function error(type: string, message: string, status = 400): Response {
    return json(status, { __type: `com.amazonaws.glue#${type}`, Message: message });
}

function header(req: Request, name: string): string {
    for (const k of Object.keys(req.headers ?? {})) if (k.toLowerCase() === name) return req.headers[k];
    return "";
}

/** A definition as Glue compares it: JSON without formatting. */
function normal(def: string): string {
    try {
        return JSON.stringify(JSON.parse(def));
    } catch (_e) {
        return def.trim();
    }
}

function fieldsOf(def: string): any[] | undefined {
    try {
        const p = JSON.parse(def);
        return Array.isArray(p.fields) ? p.fields : undefined;
    } catch (_e) {
        return undefined;
    }
}

/** Whether def may follow the schema's latest good version. */
function compatible(s: FakeSchema, def: string): boolean {
    if (s.compatibility === "NONE") return true;
    const latest = s.versions.filter((v) => v.status === "AVAILABLE").sort((a, b) => b.number - a.number)[0];
    if (!latest) return true;
    const before = fieldsOf(latest.definition) ?? [];
    const after = fieldsOf(def) ?? [];
    const names = before.map((f) => f.name);
    return after.every((f) => names.indexOf(f.name) >= 0 || "default" in f);
}

function schemaOf(st: GlueState, id: any): FakeSchema | undefined {
    if (!id) return undefined;
    if (id.SchemaArn) {
        for (const s of st.schemas.values()) if (s.arn === id.SchemaArn) return s;
        return undefined;
    }
    return st.schemas.get(`${id.RegistryName}/${id.SchemaName}`);
}

function versionById(st: GlueState, id: string): { schema: FakeSchema; version: FakeVersion } | undefined {
    for (const s of st.schemas.values()) {
        for (const v of s.versions) if (v.id === id) return { schema: s, version: v };
    }
    return undefined;
}

function schemaView(s: FakeSchema) {
    const latest = s.versions.reduce((m, v) => Math.max(m, v.number), 0);
    return {
        RegistryName: s.registry,
        RegistryArn: `arn:aws:glue:us-east-1:${ACCOUNT}:registry/${s.registry}`,
        SchemaName: s.name,
        SchemaArn: s.arn,
        DataFormat: s.format,
        Compatibility: s.compatibility,
        ...(s.description ? { Description: s.description } : {}),
        SchemaCheckpoint: s.checkpoint,
        LatestSchemaVersion: latest,
        NextSchemaVersion: s.next,
        SchemaStatus: "AVAILABLE",
        CreatedTime: NOW,
        UpdatedTime: NOW,
    };
}

function versionView(s: FakeSchema, v: FakeVersion) {
    return {
        SchemaVersionId: v.id,
        SchemaDefinition: v.definition,
        DataFormat: s.format,
        SchemaArn: s.arn,
        VersionNumber: v.number,
        Status: v.status,
        CreatedTime: NOW,
    };
}

export function addVersion(st: GlueState, s: FakeSchema, def: string): FakeVersion {
    const v: FakeVersion = {
        id: `00000000-0000-0000-0000-${String(++st.next).padStart(12, "0")}`,
        number: s.next++,
        definition: def,
        status: compatible(s, def) ? "AVAILABLE" : "FAILURE",
        metadata: [],
    };
    s.versions.push(v);
    return v;
}

function call(st: GlueState, req: Request): Response {
    if (header(req, "content-type") !== "application/x-amz-json-1.1") return error("InvalidInputException", "expected application/x-amz-json-1.1");
    const action = header(req, "x-amz-target").replace(/^AWSGlue\./, "");
    const b = req.json();
    const registryMissing = (name: string) => error("EntityNotFoundException", `Registry is not found. RegistryName: ${name}`);
    const schemaMissing = () => error("EntityNotFoundException", "Schema is not found.");
    switch (action) {
        case "CreateRegistry": {
            const name: string = b.RegistryName;
            if (st.registries.has(name)) return error("AlreadyExistsException", `Registry already exists. RegistryName: ${name}`);
            const r: FakeRegistry = { name, arn: `arn:aws:glue:us-east-1:${ACCOUNT}:registry/${name}`, description: b.Description };
            st.registries.set(name, r);
            st.tags.set(r.arn, { ...(b.Tags ?? {}) });
            st.changes.push(`CreateRegistry ${name}`);
            return json(200, { RegistryArn: r.arn, RegistryName: name, ...(b.Description ? { Description: b.Description } : {}), Tags: b.Tags ?? {} });
        }
        case "GetRegistry": {
            const r = st.registries.get(b.RegistryId?.RegistryName);
            if (!r) return registryMissing(b.RegistryId?.RegistryName);
            return json(200, { RegistryName: r.name, RegistryArn: r.arn, ...(r.description ? { Description: r.description } : {}), Status: "AVAILABLE", CreatedTime: NOW, UpdatedTime: NOW });
        }
        case "UpdateRegistry": {
            const r = st.registries.get(b.RegistryId?.RegistryName);
            if (!r) return registryMissing(b.RegistryId?.RegistryName);
            r.description = b.Description;
            st.changes.push(`UpdateRegistry ${r.name}`);
            return json(200, { RegistryName: r.name, RegistryArn: r.arn });
        }
        case "DeleteRegistry": {
            const r = st.registries.get(b.RegistryId?.RegistryName);
            if (!r) return registryMissing(b.RegistryId?.RegistryName);
            st.registries.delete(r.name);
            for (const [k, s] of st.schemas) if (s.registry === r.name) st.schemas.delete(k);
            st.changes.push(`DeleteRegistry ${r.name}`);
            return json(200, { RegistryName: r.name, RegistryArn: r.arn, Status: "DELETING" });
        }
        case "ListRegistries":
            return json(200, { Registries: [...st.registries.values()].map((r) => ({ RegistryName: r.name, RegistryArn: r.arn, Status: "AVAILABLE" })) });
        case "ListSchemas": {
            const name = b.RegistryId?.RegistryName;
            if (!st.registries.has(name)) return registryMissing(name);
            return json(200, { Schemas: [...st.schemas.values()].filter((s) => s.registry === name).map((s) => ({ RegistryName: s.registry, SchemaName: s.name, SchemaArn: s.arn, SchemaStatus: "AVAILABLE", CreatedTime: NOW })) });
        }
        case "GetTags": {
            const tags = st.tags.get(b.ResourceArn);
            if (!tags) return error("InvalidInputException", "Arn passed doesn't belong to the caller.");
            return json(200, { Tags: tags });
        }
        case "TagResource": {
            const tags = st.tags.get(b.ResourceArn);
            if (!tags) return error("EntityNotFoundException", "Resource is not found.");
            Object.assign(tags, b.TagsToAdd ?? {});
            st.changes.push(`TagResource ${Object.keys(b.TagsToAdd ?? {}).sort().join(",")}`);
            return json(200, {});
        }
        case "UntagResource": {
            const tags = st.tags.get(b.ResourceArn);
            if (!tags) return error("EntityNotFoundException", "Resource is not found.");
            for (const k of b.TagsToRemove ?? []) delete tags[k];
            st.changes.push(`UntagResource ${(b.TagsToRemove ?? []).join(",")}`);
            return json(200, {});
        }
        case "CreateSchema": {
            const reg = b.RegistryId?.RegistryName ?? "default-registry";
            if (!st.registries.has(reg)) return registryMissing(reg);
            const key = `${reg}/${b.SchemaName}`;
            if (st.schemas.has(key)) return error("AlreadyExistsException", `Schema already exists. SchemaName: ${b.SchemaName}`);
            const s: FakeSchema = {
                name: b.SchemaName,
                registry: reg,
                arn: `arn:aws:glue:us-east-1:${ACCOUNT}:schema/${reg}/${b.SchemaName}`,
                format: b.DataFormat,
                compatibility: b.Compatibility ?? "BACKWARD",
                description: b.Description,
                checkpoint: 1,
                next: 1,
                versions: [],
            };
            st.schemas.set(key, s);
            st.tags.set(s.arn, { ...(b.Tags ?? {}) });
            const v = addVersion(st, s, b.SchemaDefinition);
            st.changes.push(`CreateSchema ${key}`);
            const view: any = schemaView(s);
            delete view.CreatedTime;
            delete view.UpdatedTime;
            return json(200, { ...view, Tags: b.Tags ?? {}, SchemaVersionId: v.id, SchemaVersionStatus: v.status });
        }
        case "GetSchema": {
            const reg = b.SchemaId?.RegistryName;
            if (reg && !st.registries.has(reg)) return registryMissing(reg);
            const s = schemaOf(st, b.SchemaId);
            if (!s) return schemaMissing();
            return json(200, schemaView(s));
        }
        case "UpdateSchema": {
            const s = schemaOf(st, b.SchemaId);
            if (!s) return schemaMissing();
            if (b.Compatibility) {
                if (!b.SchemaVersionNumber) return error("InvalidInputException", "Schema version checkpoint is missing.");
                s.compatibility = b.Compatibility;
                s.checkpoint = s.versions.reduce((m, v) => Math.max(m, v.number), 0);
            }
            if (b.Description !== undefined) s.description = b.Description;
            st.changes.push(`UpdateSchema ${s.registry}/${s.name}${b.Compatibility ? ` ${b.Compatibility}` : ""}`);
            return json(200, { SchemaName: s.name, RegistryName: s.registry });
        }
        case "DeleteSchema": {
            const s = schemaOf(st, b.SchemaId);
            if (!s) return schemaMissing();
            st.schemas.delete(`${s.registry}/${s.name}`);
            st.changes.push(`DeleteSchema ${s.registry}/${s.name}`);
            return json(200, { SchemaArn: s.arn, SchemaName: s.name, Status: "DELETING" });
        }
        case "RegisterSchemaVersion": {
            const s = schemaOf(st, b.SchemaId);
            if (!s) return schemaMissing();
            const old = s.versions.find((v) => normal(v.definition) === normal(b.SchemaDefinition));
            if (old) return json(200, { SchemaVersionId: old.id, VersionNumber: old.number, Status: old.status });
            if (s.compatibility === "DISABLED") return error("InvalidInputException", "Compatibility DISABLED does not allow versioning.");
            const v = addVersion(st, s, b.SchemaDefinition);
            st.changes.push(`RegisterSchemaVersion ${s.name} ${v.number}`);
            return json(200, { SchemaVersionId: v.id, VersionNumber: v.number, Status: v.status });
        }
        case "GetSchemaVersion": {
            if (b.SchemaVersionId) {
                const f = versionById(st, b.SchemaVersionId);
                if (!f) return schemaMissing();
                return json(200, versionView(f.schema, f.version));
            }
            const s = schemaOf(st, b.SchemaId);
            if (!s) return schemaMissing();
            const n = b.SchemaVersionNumber ?? {};
            const v = n.LatestVersion
                ? s.versions.slice().sort((a, c) => c.number - a.number)[0]
                : s.versions.find((x) => x.number === n.VersionNumber);
            if (!v) return error("EntityNotFoundException", "Schema version is not found.");
            return json(200, versionView(s, v));
        }
        case "GetSchemaByDefinition": {
            const s = schemaOf(st, b.SchemaId);
            if (!s) return schemaMissing();
            const v = s.versions.find((x) => normal(x.definition) === normal(b.SchemaDefinition));
            if (!v) return error("EntityNotFoundException", "Schema version is not found.");
            return json(200, { SchemaVersionId: v.id, SchemaArn: s.arn, DataFormat: s.format, Status: v.status, CreatedTime: NOW });
        }
        case "ListSchemaVersions": {
            const s = schemaOf(st, b.SchemaId);
            if (!s) return schemaMissing();
            return json(200, { Schemas: s.versions.map((v) => ({ SchemaArn: s.arn, SchemaVersionId: v.id, VersionNumber: v.number, Status: v.status, CreatedTime: NOW })) });
        }
        case "DeleteSchemaVersions": {
            const s = schemaOf(st, b.SchemaId);
            if (!s) return schemaMissing();
            const n = parseInt(b.Versions, 10);
            if (n === s.checkpoint) return error("InvalidInputException", "Cannot delete checkpoint version.");
            const i = s.versions.findIndex((v) => v.number === n);
            if (i < 0) {
                return json(200, { SchemaVersionErrors: [{ VersionNumber: n, ErrorDetails: { ErrorCode: "ResourceNotFoundException", ErrorMessage: "Version number not found" } }] });
            }
            s.versions.splice(i, 1);
            st.changes.push(`DeleteSchemaVersions ${s.name} ${n}`);
            return json(200, { SchemaVersionErrors: [] });
        }
        case "PutSchemaVersionMetadata": {
            const f = versionById(st, b.SchemaVersionId);
            if (!f) return schemaMissing();
            const { MetadataKey: key, MetadataValue: value } = b.MetadataKeyValue ?? {};
            if (/\s/.test(value ?? "")) return error("InvalidInputException", "Parameter: value contains one or more characters that are not valid.");
            if (f.version.metadata.some((m) => m.key === key && m.value === value)) {
                return error("AlreadyExistsException", `Resource already exist for schema version id: ${f.version.id}, metadata key: ${key}, metadata value: ${value}`);
            }
            if (f.version.metadata.length >= 10) return error("ResourceNumberLimitExceededException", "Too many metadata.");
            f.version.metadata.push({ key, value });
            st.changes.push(`PutSchemaVersionMetadata ${f.version.number} ${key}=${value}`);
            return json(200, { SchemaVersionId: f.version.id, MetadataKey: key, MetadataValue: value });
        }
        case "RemoveSchemaVersionMetadata": {
            const f = versionById(st, b.SchemaVersionId);
            if (!f) return schemaMissing();
            const { MetadataKey: key, MetadataValue: value } = b.MetadataKeyValue ?? {};
            const i = f.version.metadata.findIndex((m) => m.key === key && m.value === value);
            if (i < 0) return error("EntityNotFoundException", "Metadata is not found for the schema version.");
            f.version.metadata.splice(i, 1);
            st.changes.push(`RemoveSchemaVersionMetadata ${f.version.number} ${key}=${value}`);
            return json(200, { SchemaVersionId: f.version.id, MetadataKey: key, MetadataValue: value });
        }
        case "QuerySchemaVersionMetadata": {
            const f = versionById(st, b.SchemaVersionId);
            if (!f) return schemaMissing();
            const map: Record<string, any> = {};
            for (const m of f.version.metadata.slice().reverse()) {
                if (!map[m.key]) map[m.key] = { MetadataValue: m.value, CreatedTime: NOW, OtherMetadataValueList: [] };
                else map[m.key].OtherMetadataValueList.push({ MetadataValue: m.value, CreatedTime: NOW });
            }
            for (const k of Object.keys(map)) if (map[k].OtherMetadataValueList.length === 0) delete map[k].OtherMetadataValueList;
            return json(200, { MetadataInfoMap: map, SchemaVersionId: f.version.id });
        }
        case "CheckSchemaVersionValidity": {
            try {
                JSON.parse(b.SchemaDefinition);
                return json(200, { Valid: true });
            } catch (_e) {
                return json(200, { Valid: false, Error: "Schema definition is not valid JSON" });
            }
        }
        case "GetSchemaVersionsDiff": {
            const s = schemaOf(st, b.SchemaId);
            if (!s) return schemaMissing();
            const a = s.versions.find((v) => v.number === b.FirstSchemaVersionNumber?.VersionNumber);
            const c = s.versions.find((v) => v.number === b.SecondSchemaVersionNumber?.VersionNumber);
            if (!a || !c) return error("EntityNotFoundException", "Schema version is not found.");
            return json(200, { Diff: a.definition === c.definition ? "" : `- ${a.definition}\n+ ${c.definition}` });
        }
        default:
            return error("InvalidInputException", `unknown operation ${action}`);
    }
}

export const glue = fakeApi<GlueState>(GLUE, () => {
    const st: GlueState = { registries: new Map(), schemas: new Map(), tags: new Map(), next: 0, changes: [] };
    return { state: st, routes: { "POST /": (req) => call(st, req) } };
});

/** A registry made outside Monk, without an owner tag. */
export function preexistingRegistry(st: GlueState, name: string): FakeRegistry {
    const r: FakeRegistry = { name, arn: `arn:aws:glue:us-east-1:${ACCOUNT}:registry/${name}`, description: "someone else's" };
    st.registries.set(name, r);
    st.tags.set(r.arn, { team: "someone-else" });
    return r;
}

/** A schema made outside Monk, without an owner tag. */
export function preexistingSchema(st: GlueState, registry: string, name: string, definition: string): FakeSchema {
    if (!st.registries.has(registry)) preexistingRegistry(st, registry);
    const s: FakeSchema = {
        name,
        registry,
        arn: `arn:aws:glue:us-east-1:${ACCOUNT}:schema/${registry}/${name}`,
        format: "AVRO",
        compatibility: "BACKWARD",
        checkpoint: 1,
        next: 1,
        versions: [],
    };
    st.schemas.set(`${registry}/${name}`, s);
    st.tags.set(s.arn, { team: "someone-else" });
    addVersion(st, s, definition);
    return s;
}

/** Whether a request is the Glue call action. */
export function isCall(req: Request, action: string): boolean {
    return header(req, "x-amz-target") === `AWSGlue.${action}`;
}
