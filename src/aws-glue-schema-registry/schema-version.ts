import {
    AWSGlueSchemaRegistryEntity,
    AWSGlueSchemaRegistryDefinition,
    AWSGlueSchemaRegistryState,
    glueErrorType,
    isAlreadyExists,
    isNotFound,
    action,
} from "./glue-schema-registry-base.ts";
import { ensureOwned, leaveAdopted, OWNER_TAG } from "monkec/resilience";
import cli from "cli";
import {
    DataFormat,
    SchemaVersionStatus,
    MAX_METADATA,
    metadataProblem,
    validateSchemaName,
    validateRegistryName,
} from "./common.ts";

/**
 * Definition interface for AWS Glue Schema Version entity.
 * Configures schema version properties including the schema definition.
 * @interface SchemaVersionDefinition
 */
export interface SchemaVersionDefinition extends AWSGlueSchemaRegistryDefinition {
    /** @description Name of the registry containing the schema */
    registry_name: string;

    /** @description Name of the schema to add a version to */
    schema_name: string;

    /**
     * @description Schema definition for this version (Avro JSON, JSON Schema, or Protobuf).
     * Changing it registers a new version in place of this one
     */
    schema_definition: string;

    /**
     * @description Metadata key-value pairs to attach to this version (at most 9; keys up to 128
     * and values up to 256 characters, without spaces). Formerly `metadata`, which Monk keeps
     * for a runnable's own metadata, so it never reached the entity
     */
    version_metadata?: Record<string, string>;

    /** @description Use a version holding this definition that someone else registered (such as the schema's first version), as it is: Monk never changes or deletes it. Without it, such a version is refused */
    adopt?: boolean;
}

/**
 * State interface for AWS Glue Schema Version entity.
 * Contains runtime information about the registered schema version.
 * @interface SchemaVersionState
 */
export interface SchemaVersionState extends AWSGlueSchemaRegistryState {
    /** @description UUID of this schema version */
    schema_version_id?: string;

    /** @description Sequential version number */
    version_number?: number;

    /** @description Current status of the version (AVAILABLE, PENDING, FAILURE, DELETING) */
    status?: SchemaVersionStatus;

    /** @description Parent schema ARN */
    schema_arn?: string;

    /** @description Schema name */
    schema_name?: string;

    /** @description Registry name */
    registry_name?: string;

    /** @description Data format of the schema */
    data_format?: DataFormat;

    /** @description Version creation timestamp */
    created_time?: string;
}

/**
 * @description AWS Glue Schema Version entity.
 * Registers and manages individual schema versions within AWS Glue Schema Registry.
 * Each version represents an evolution of the schema; Glue checks it against the schema's
 * compatibility mode as it is registered, and a version it refuses fails the step (and is
 * removed again). A version that already holds the same definition and that someone else
 * registered (such as the schema's first version) is refused, unless the definition sets
 * `adopt: true`: then it is used as it is, never changed or deleted.
 *
 * ## Secrets
 * - Reads: none (authenticated via AWS provider)
 * - Writes: none
 *
 * ## State Fields for Composition
 * - `state.schema_version_id` - UUID for SerDe operations and version lookup
 * - `state.version_number` - Sequential version number for reference
 * - `state.status` - Current version status (AVAILABLE, PENDING, FAILURE)
 * - `state.schema_arn` - Parent schema ARN
 *
 * ## Composing with Other Entities
 * Works with:
 * - `aws-glue-schema-registry/schema` - Parent schema for this version
 * - `aws-kinesis/stream` - Use version ID for data serialization
 * - `aws-lambda/function` - Deserialize data using version ID
 */
export class SchemaVersion extends AWSGlueSchemaRegistryEntity<SchemaVersionDefinition, SchemaVersionState> {

    static readonly readiness = { period: 3, initialDelay: 1, attempts: 20 };

    private validateDefinition(): void {
        if (!validateRegistryName(this.definition.registry_name)) {
            throw new Error(
                `Invalid registry name: ${this.definition.registry_name}. ` +
                `Must be 1-255 letters, digits or - _ $ # .`
            );
        }
        if (!validateSchemaName(this.definition.schema_name)) {
            throw new Error(
                `Invalid schema name: ${this.definition.schema_name}. ` +
                `Must be 1-255 letters, digits or - _ $ # .`
            );
        }
        if (!this.definition.schema_definition || this.definition.schema_definition.trim() === "") {
            throw new Error("schema_definition is required and cannot be empty");
        }
        const metadata = this.wantedMetadata();
        if (metadata) {
            for (const [key, value] of Object.entries(metadata)) {
                if (key === OWNER_TAG) throw new Error(`metadata key ${OWNER_TAG} is reserved`);
                const problem = metadataProblem(key, value);
                if (problem) throw new Error(problem);
            }
            if (Object.keys(metadata).length > MAX_METADATA - 1) {
                throw new Error(`at most ${MAX_METADATA - 1} metadata pairs are allowed (Glue keeps ${MAX_METADATA} per version, one marks it as made by Monk)`);
            }
        }
    }

    private wantedMetadata(): Record<string, string> | undefined {
        const m = this.definition.version_metadata;
        if (!m) return undefined;
        const out: Record<string, string> = {};
        for (const [k, v] of Object.entries(m)) {
            if (v === undefined || v === null) continue;
            // Monk reads a dotted key as nested maps.
            if (typeof v === "object") throw new Error(`version_metadata key '${k}' holds a map; keys cannot contain dots`);
            out[k] = String(v);
        }
        return out;
    }

    private schemaId(): Record<string, string> {
        return {
            SchemaName: this.state.schema_name ?? this.definition.schema_name,
            RegistryName: this.state.registry_name ?? this.definition.registry_name,
        };
    }

    override create(): void {
        this.validateDefinition();
        const schemaId = { SchemaName: this.definition.schema_name, RegistryName: this.definition.registry_name };
        const definition = this.definition.schema_definition;
        // A version found first is this entity's if its metadata marks it so,
        // or it is the one state records: one it registered in an earlier run
        // whose step failed afterwards.
        const recorded = this.state.existing ? undefined : this.state.schema_version_id;
        const { resource: version, existing, created } = ensureOwned<any>({
            find: () => this.versionByDefinition(schemaId, definition),
            // A register that may have gone through is looked for, not sent again.
            create: () => {
                const res = this.send("RegisterSchemaVersion", { SchemaId: schemaId, SchemaDefinition: definition }, false);
                if (typeof res.SchemaVersionId !== "string") throw new Error("Glue RegisterSchemaVersion returned no SchemaVersionId");
                return res;
            },
            ownerOf: (found) => found.SchemaVersionId === recorded || (this.metadataOf(found.SchemaVersionId)[OWNER_TAG] ?? []).indexOf(this.path) >= 0
                ? this.path : undefined,
            owner: this.path,
            adopt: this.definition.adopt,
            what: `version of schema ${schemaId.RegistryName}/${schemaId.SchemaName} with this definition`,
        });
        const owned = !existing;
        if (created) {
            // Recorded first, so a retry after the mark fails knows it as its own.
            this.state.schema_version_id = version.SchemaVersionId;
            this.markOwner(version.SchemaVersionId);
        }

        if (version.Status === "FAILURE") {
            if (owned) this.removeFailed(schemaId, version.VersionNumber);
            throw new Error(
                `Glue refused this schema version of ${schemaId.RegistryName}/${schemaId.SchemaName}: ` +
                `it is not compatible with the schema's versions under its compatibility mode` +
                (owned ? `; the failed version ${version.VersionNumber} was removed` : "")
            );
        }

        this.state.existing = existing;
        this.state.schema_version_id = version.SchemaVersionId;
        this.state.version_number = version.VersionNumber;
        this.state.status = version.Status as SchemaVersionStatus;
        this.state.schema_name = schemaId.SchemaName;
        this.state.registry_name = schemaId.RegistryName;
        if (version.SchemaArn) this.state.schema_arn = version.SchemaArn;
        if (version.DataFormat) this.state.data_format = version.DataFormat as DataFormat;
        if (version.CreatedTime) this.state.created_time = version.CreatedTime;

        if (existing) return;
        if (created) cli.output(`registered version ${version.VersionNumber} of schema ${schemaId.SchemaName}`);
        this.syncMetadata();
    }

    override checkReadiness(): boolean {
        if (!this.state.schema_version_id) return false;
        const info = this.versionInfo(this.state.schema_version_id);
        if (!info) return false;
        this.state.status = info.Status as SchemaVersionStatus;
        this.state.schema_arn = info.SchemaArn;
        this.state.data_format = info.DataFormat as DataFormat;
        this.state.created_time = info.CreatedTime;
        if (info.Status === "FAILURE") {
            throw new Error(`schema version ${info.VersionNumber} failed validation: it is not compatible with the schema's versions under its compatibility mode`);
        }
        return info.Status === "AVAILABLE";
    }

    checkLiveness(): boolean {
        return this.checkReadiness();
    }

    override update(): void {
        if (leaveAdopted(this.state.existing, `version ${this.state.version_number} of schema ${this.state.schema_name}`, "update")) return;
        if (!this.state.schema_version_id) {
            this.create();
            return;
        }
        this.validateDefinition();
        if (this.definition.schema_name !== this.state.schema_name || this.definition.registry_name !== this.state.registry_name) {
            throw new Error(
                `schema_name and registry_name cannot change (${this.state.registry_name}/${this.state.schema_name} -> ` +
                `${this.definition.registry_name}/${this.definition.schema_name}); delete this entity and create a new one`
            );
        }
        const current = this.versionByDefinition(this.schemaId(), this.definition.schema_definition);
        if (current && current.SchemaVersionId === this.state.schema_version_id) {
            this.syncMetadata();
            return;
        }

        // The definition changed (or the version is gone): a version is
        // immutable, so register the new one and remove the old one if it
        // was this entity's own.
        const old = { id: this.state.schema_version_id, number: this.state.version_number };
        this.create();
        if (old.number !== undefined && old.id !== this.state.schema_version_id && this.versionInfo(old.id)) {
            if (this.deleteVersion(old.number)) cli.output(`removed the previous version ${old.number}`);
        }
    }

    override delete(): void {
        if (!this.state.schema_version_id || this.state.version_number === undefined) {
            cli.output("schema version was never registered; nothing to delete");
            return;
        }
        if (leaveAdopted(this.state.existing, `version ${this.state.version_number} of schema ${this.state.schema_name}`, "delete")) return;
        if (this.deleteVersion(this.state.version_number)) {
            this.state.status = "DELETING";
            cli.output(`deleted version ${this.state.version_number} of schema ${this.state.schema_name}`);
        }
    }

    checkDeleted(): boolean {
        if (!this.state.schema_version_id || this.state.existing) return true;
        const info = this.versionInfo(this.state.schema_version_id);
        // A version Glue won't delete (a checkpoint) goes with its schema.
        return info === undefined || this.state.status !== "DELETING";
    }

    /**
     * Deletes version number of the schema. Returns whether it is being
     * deleted; a version gone already counts as deleted, and a checkpoint
     * version (which Glue keeps until the schema goes) is left in place.
     */
    private deleteVersion(number: number): boolean {
        let res: any;
        try {
            res = this.send("DeleteSchemaVersions", { SchemaId: this.schemaId(), Versions: String(number) });
        } catch (e) {
            if (isNotFound(e)) {
                cli.output(`version ${number} of schema ${this.state.schema_name} is gone already`);
                return false;
            }
            if (glueErrorType(e) === "InvalidInputException" && /checkpoint/i.test(e instanceof Error ? e.message : "")) {
                cli.output(`version ${number} is the schema's compatibility checkpoint, which Glue keeps until the schema is deleted; leaving it`);
                return false;
            }
            throw e;
        }
        for (const err of (res.SchemaVersionErrors ?? []) as any[]) {
            const code = err?.ErrorDetails?.ErrorCode;
            if (code === "ResourceNotFoundException" || code === "EntityNotFoundException") {
                cli.output(`version ${number} of schema ${this.state.schema_name} is gone already`);
                return false;
            }
            throw new Error(`Glue could not delete version ${err?.VersionNumber ?? number}: ${code ?? "error"}: ${err?.ErrorDetails?.ErrorMessage ?? ""}`);
        }
        return true;
    }

    private removeFailed(schemaId: Record<string, string>, number: number): void {
        try {
            this.send("DeleteSchemaVersions", { SchemaId: schemaId, Versions: String(number) });
        } catch (e) {
            cli.output(`could not remove failed version ${number}: ${e instanceof Error ? e.message : String(e)}`);
        }
    }

    /** A schema version by id, or undefined if there is none. */
    private versionInfo(id: string): any {
        return this.getOrNone("GetSchemaVersion", { SchemaVersionId: id });
    }

    /** The version of the schema holding definition, or undefined. */
    private versionByDefinition(schemaId: Record<string, string>, definition: string): any {
        const found = this.getOrNone("GetSchemaByDefinition", { SchemaId: schemaId, SchemaDefinition: definition });
        if (!found) return undefined;
        // GetSchemaByDefinition does not say the version number.
        return this.versionInfo(found.SchemaVersionId) ?? found;
    }

    /** Marks version id as this entity's own (metadata monk.io/owner = its path). */
    private markOwner(id: string): void {
        this.putMetadata(id, OWNER_TAG, this.path);
    }

    /** Adds a metadata value; a value there already counts as added. */
    private putMetadata(id: string, key: string, value: string): boolean {
        try {
            this.send("PutSchemaVersionMetadata", { SchemaVersionId: id, MetadataKeyValue: { MetadataKey: key, MetadataValue: value } });
            return true;
        } catch (e) {
            if (isAlreadyExists(e)) return false;
            throw e;
        }
    }

    /** Removes a metadata value; a value not there counts as removed. */
    private removeMetadataValue(id: string, key: string, value: string): boolean {
        try {
            this.send("RemoveSchemaVersionMetadata", { SchemaVersionId: id, MetadataKeyValue: { MetadataKey: key, MetadataValue: value } });
            return true;
        } catch (e) {
            if (isNotFound(e)) return false;
            throw e;
        }
    }

    /** Every value of every metadata key of version id (a key can hold several). */
    private metadataOf(id: string): Record<string, string[]> {
        const out: Record<string, string[]> = {};
        let token: string | undefined;
        do {
            const params: Record<string, unknown> = { SchemaVersionId: id };
            if (token) params.NextToken = token;
            const res = this.send("QuerySchemaVersionMetadata", params);
            for (const [key, info] of Object.entries((res.MetadataInfoMap ?? {}) as Record<string, any>)) {
                const values = out[key] ?? [];
                if (info?.MetadataValue !== undefined) values.push(info.MetadataValue);
                for (const other of (info?.OtherMetadataValueList ?? []) as any[]) {
                    if (other?.MetadataValue !== undefined) values.push(other.MetadataValue);
                }
                out[key] = values;
            }
            token = res.NextToken;
        } while (token);
        return out;
    }

    /**
     * Brings the version's metadata to the definition's: each key holds just
     * the value asked for, and keys not asked for are removed. Without
     * `metadata` in the definition, the version's metadata is left alone.
     */
    private syncMetadata(): void {
        const want = this.wantedMetadata();
        const id = this.state.schema_version_id;
        if (!want || !id) return;
        const have = this.metadataOf(id);
        const changed: string[] = [];
        for (const [key, value] of Object.entries(want)) {
            const values = have[key] ?? [];
            if (values.length === 1 && values[0] === value) continue;
            // Add the new value before removing the old ones, so a failure
            // midway leaves the key set.
            if (values.indexOf(value) < 0) this.putMetadata(id, key, value);
            for (const old of values) if (old !== value) this.removeMetadataValue(id, key, old);
            changed.push(key);
        }
        for (const [key, values] of Object.entries(have)) {
            if (key === OWNER_TAG || key in want) continue;
            for (const old of values) this.removeMetadataValue(id, key, old);
            changed.push(key);
        }
        if (changed.length > 0) cli.output(`updated metadata ${changed.join(", ")} of version ${this.state.version_number}`);
    }

    private requireVersion(): string {
        if (!this.state.schema_version_id) throw new Error("Schema version not created yet");
        return this.state.schema_version_id;
    }

    // ==================== Actions ====================

    /**
     * Get detailed version information
     */
    @action("get-info")
    getInfo(): void {
        const id = this.requireVersion();
        const info = this.versionInfo(id);
        if (!info) throw new Error(`Schema version ${id} not found`);

        cli.output("==================================================");
        cli.output(`Schema Version Details`);
        cli.output("==================================================");
        cli.output(`Version ID: ${info.SchemaVersionId}`);
        cli.output(`Version Number: ${info.VersionNumber}`);
        cli.output(`Schema ARN: ${info.SchemaArn}`);
        cli.output(`Status: ${info.Status}`);
        cli.output(`Data Format: ${info.DataFormat}`);
        cli.output(`Created: ${info.CreatedTime}`);

        const metadata = this.metadataOf(id);
        if (Object.keys(metadata).length > 0) {
            cli.output("");
            cli.output("Metadata:");
            for (const [key, values] of Object.entries(metadata)) cli.output(`  ${key}: ${values.join(", ")}`);
        }
        cli.output("==================================================");
    }

    /**
     * Print this version's schema definition alone
     */
    @action("get-definition")
    getDefinition(): void {
        const id = this.requireVersion();
        const info = this.versionInfo(id);
        if (!info) throw new Error(`Schema version ${id} not found`);
        cli.output(info.SchemaDefinition);
    }

    /**
     * Add a metadata value (key, value) to this version
     */
    @action("put-metadata")
    putMetadataAction(args?: { key?: string; value?: string }): void {
        const id = this.requireVersion();
        if (!args?.key) throw new Error("key is required");
        if (!args?.value) throw new Error("value is required");
        if (args.key === OWNER_TAG) throw new Error(`metadata key ${OWNER_TAG} is reserved`);
        const problem = metadataProblem(args.key, args.value);
        if (problem) throw new Error(problem);

        if (this.putMetadata(id, args.key, args.value)) {
            cli.output(`Metadata added to version ${this.state.version_number}: ${args.key}=${args.value}`);
        } else {
            cli.output(`Version ${this.state.version_number} has ${args.key}=${args.value} already`);
        }
    }

    /**
     * Show this version's metadata (all of it, or one key)
     */
    @action("query-metadata")
    queryMetadata(args?: { key?: string }): void {
        const id = this.requireVersion();
        const metadata = this.metadataOf(id);
        const keys = Object.keys(metadata).filter((k) => !args?.key || k === args.key);

        cli.output("==================================================");
        cli.output(`Metadata for Version ${this.state.version_number}`);
        cli.output("==================================================");
        if (keys.length === 0) {
            cli.output("No metadata found.");
        } else {
            for (const key of keys) cli.output(`${key}: ${metadata[key].join(", ")}`);
        }
        cli.output("==================================================");
    }

    /**
     * Remove a metadata key (every value of it, or only value) from this version
     */
    @action("remove-metadata")
    removeMetadata(args?: { key?: string; value?: string }): void {
        const id = this.requireVersion();
        if (!args?.key) throw new Error("key is required");
        if (args.key === OWNER_TAG) throw new Error(`metadata key ${OWNER_TAG} is reserved`);
        const values = (this.metadataOf(id)[args.key] ?? []).filter((v) => !args.value || v === args.value);
        if (values.length === 0) {
            cli.output(`Metadata key '${args.key}' not found.`);
            return;
        }
        for (const v of values) this.removeMetadataValue(id, args.key, v);
        cli.output(`Metadata key '${args.key}' removed from version ${this.state.version_number}.`);
    }

    /**
     * Report whether Glue accepted this version (AVAILABLE), is still checking it, or refused it
     */
    @action("check-validity")
    checkValidity(): void {
        const id = this.requireVersion();
        const info = this.versionInfo(id);
        if (!info) throw new Error(`Schema version ${id} not found`);

        cli.output(`Version ${info.VersionNumber}: ${info.Status}`);
        if (info.Status === "AVAILABLE") {
            cli.output("The schema version is valid and available for use.");
        } else if (info.Status === "PENDING") {
            cli.output("The schema version is still being validated.");
        } else if (info.Status === "FAILURE") {
            cli.output("The schema version failed validation: it is not compatible with the schema's versions under its compatibility mode.");
        }
    }
}
