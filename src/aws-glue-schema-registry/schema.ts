import {
    AWSGlueSchemaRegistryEntity,
    AWSGlueSchemaRegistryDefinition,
    AWSGlueSchemaRegistryState,
    flatTags,
    isNotFound,
    action,
} from "./glue-schema-registry-base.ts";
import { ensureCreated, ensureOwned, leaveAdopted, OWNER_TAG } from "monkec/resilience";
import cli from "cli";
import {
    DataFormat,
    Compatibility,
    SchemaStatus,
    SchemaVersionStatus,
    COMPATIBILITY_MODES,
    DATA_FORMATS,
    intArg,
    validateSchemaName,
    validateRegistryName,
} from "./common.ts";

/**
 * Definition interface for AWS Glue Schema entity.
 * Configures schema properties including format, compatibility, and definition.
 * @interface SchemaDefinition
 */
export interface SchemaDefinition extends AWSGlueSchemaRegistryDefinition {
    /** @description Name of the registry containing this schema; fixed once created */
    registry_name: string;

    /** @description Unique name for the schema within the registry (1-255 letters, digits or - _ $ # .); fixed once created */
    schema_name: string;

    /**
     * @description Data format for the schema (AVRO, JSON or PROTOBUF); fixed once created
     * @default "AVRO"
     */
    data_format?: DataFormat;

    /**
     * @description Schema compatibility mode for version evolution
     * @default "BACKWARD"
     */
    compatibility?: Compatibility;

    /**
     * @description Schema definition (Avro JSON, JSON Schema, or Protobuf). The first version
     * of the schema; changing it registers a new version, which Glue refuses if it breaks
     * the compatibility mode
     */
    schema_definition: string;

    /** @description Human-readable description of the schema */
    schema_description?: string;

    /** @description Resource tags for the schema */
    tags?: Record<string, string>;

    /** @description Use a schema of this name that someone else made, as it is: Monk never changes or deletes it, nor registers versions in it. Without it, such a schema is refused */
    adopt?: boolean;
}

/**
 * State interface for AWS Glue Schema entity.
 * Contains runtime information about the created schema.
 * @interface SchemaState
 */
export interface SchemaState extends AWSGlueSchemaRegistryState {
    /** @description Full ARN of the schema */
    schema_arn?: string;

    /** @description Schema name */
    schema_name?: string;

    /** @description Registry name containing this schema */
    registry_name?: string;

    /** @description Registry ARN */
    registry_arn?: string;

    /** @description Current status of the schema (AVAILABLE, PENDING, DELETING) */
    status?: SchemaStatus;

    /** @description Data format of the schema */
    data_format?: DataFormat;

    /** @description Compatibility mode */
    compatibility?: Compatibility;

    /** @description Latest schema version number */
    latest_schema_version?: number;

    /** @description UUID of the version holding schema_definition (the latest version for an adopted schema) */
    schema_version_id?: string;

    /** @description Number of the version holding schema_definition */
    schema_version_number?: number;

    /** @description Status of that version (AVAILABLE, PENDING, FAILURE) */
    schema_version_status?: SchemaVersionStatus;

    /** @description Schema creation timestamp */
    created_time?: string;

    /** @description Schema last updated timestamp */
    updated_time?: string;
}

/**
 * @description AWS Glue Schema entity.
 * Creates and manages schemas within AWS Glue Schema Registry for data validation and evolution.
 * Supports AVRO, JSON Schema, and Protobuf formats with configurable compatibility modes.
 * Changing `schema_definition` registers a new schema version; Glue refuses one that
 * breaks the compatibility mode, and the update fails with that reason.
 * A schema of that name that someone else made is refused, unless the
 * definition sets `adopt: true`: then it is used as it is, never changed or
 * deleted.
 *
 * ## Secrets
 * - Reads: none (authenticated via AWS provider)
 * - Writes: none
 *
 * ## State Fields for Composition
 * - `state.schema_arn` - Schema ARN for IAM policies and cross-service references
 * - `state.schema_name` - Schema name for version registration
 * - `state.registry_name` - Parent registry name
 * - `state.latest_schema_version` - Latest version number for consumers
 * - `state.schema_version_id` - UUID of the version holding schema_definition, for SerDe operations
 *
 * ## Composing with Other Entities
 * Works with:
 * - `aws-glue-schema-registry/registry` - Parent registry for this schema
 * - `aws-glue-schema-registry/schema-version` - Register additional versions
 * - `aws-lambda/function` - Validate data in Lambda functions
 * - `aws-kinesis/stream` - Schema validation for streaming data
 */
export class Schema extends AWSGlueSchemaRegistryEntity<SchemaDefinition, SchemaState> {

    static readonly readiness = { period: 5, initialDelay: 2, attempts: 24 };

    private get dataFormat(): DataFormat {
        return this.definition.data_format ?? "AVRO";
    }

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
        if (DATA_FORMATS.indexOf(this.dataFormat) < 0) {
            throw new Error(`Invalid data_format: ${this.dataFormat}. Must be one of: ${DATA_FORMATS.join(", ")}`);
        }
        const compatibility = this.definition.compatibility;
        if (compatibility && COMPATIBILITY_MODES.indexOf(compatibility) < 0) {
            throw new Error(`Invalid compatibility: ${compatibility}. Must be one of: ${COMPATIBILITY_MODES.join(", ")}`);
        }
    }

    private schemaId(): Record<string, string> {
        return {
            SchemaName: this.state.schema_name ?? this.definition.schema_name,
            RegistryName: this.state.registry_name ?? this.definition.registry_name,
        };
    }

    override create(): void {
        this.validateDefinition();
        const name = this.definition.schema_name;
        const registry = this.definition.registry_name;
        const { resource: info, existing, created } = ensureOwned<any>({
            find: () => this.schemaInfo(),
            // A create that may have gone through is looked for, not sent again.
            create: () => {
                const params: Record<string, unknown> = {
                    RegistryId: { RegistryName: registry },
                    SchemaName: name,
                    DataFormat: this.dataFormat,
                    SchemaDefinition: this.definition.schema_definition,
                    Tags: { ...flatTags(this.definition.tags), [OWNER_TAG]: this.path },
                };
                if (this.definition.compatibility) params.Compatibility = this.definition.compatibility;
                if (this.definition.schema_description) params.Description = this.definition.schema_description;
                const res = this.send("CreateSchema", params, false);
                if (typeof res.SchemaArn !== "string") throw new Error(`Glue CreateSchema for ${name} returned no SchemaArn`);
                return res;
            },
            ownerOf: (found) => this.tagsOf(found.SchemaArn)[OWNER_TAG],
            owner: this.path,
            adopt: this.definition.adopt,
            ownedBefore: !!this.state.schema_arn && !this.state.existing,
            what: `schema ${registry}/${name}`,
        });
        this.state.existing = existing;
        this.record(info);
        if (created) {
            if (info.SchemaVersionId) {
                this.state.schema_version_id = info.SchemaVersionId;
                this.state.schema_version_number = 1;
                this.state.schema_version_status = info.SchemaVersionStatus as SchemaVersionStatus;
            } else {
                // Found after a create whose answer was lost: GetSchema
                // doesn't name the first version.
                const first = this.versionByDefinition(this.definition.schema_definition);
                if (first) this.recordVersion(first);
            }
            cli.output(`created schema ${registry}/${name}`);
        } else if (!existing) {
            // This entity's own, from an earlier step that failed afterwards.
            this.apply(info);
        } else {
            const latest = this.versionInfo({ SchemaId: this.schemaId(), SchemaVersionNumber: { LatestVersion: true } });
            if (latest) this.recordVersion(latest);
        }
    }

    override checkReadiness(): boolean {
        if (!this.state.schema_name || !this.state.registry_name) return false;
        const info = this.schemaInfo();
        if (!info) return false;
        this.record(info);
        if (info.SchemaStatus !== "AVAILABLE") return false;
        if (!this.state.schema_version_id) return true;
        const version = this.versionInfo({ SchemaVersionId: this.state.schema_version_id });
        if (!version) return false;
        this.recordVersion(version);
        if (version.Status === "FAILURE") {
            throw new Error(`schema version ${version.VersionNumber} of ${this.state.schema_name} failed: it breaks the schema's ${info.Compatibility} compatibility`);
        }
        return version.Status === "AVAILABLE";
    }

    checkLiveness(): boolean {
        return this.checkReadiness();
    }

    override update(): void {
        if (leaveAdopted(this.state.existing, `schema ${this.state.schema_name ?? this.definition.schema_name}`, "update")) return;
        if (!this.state.schema_name || !this.state.registry_name) {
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
        const info = this.schemaInfo();
        if (!info) {
            cli.output(`schema ${this.state.schema_name} is gone; creating it again`);
            this.state.schema_name = undefined;
            this.state.schema_arn = undefined;
            this.state.schema_version_id = undefined;
            this.create();
            return;
        }
        this.apply(info);
    }

    /** Brings the schema's settings, tags and definition to the entity's definition. */
    private apply(info: any): void {
        if (info.DataFormat && info.DataFormat !== this.dataFormat) {
            throw new Error(`schema ${info.SchemaName} has data_format ${info.DataFormat}, and that cannot be changed`);
        }
        const params: Record<string, unknown> = { SchemaId: this.schemaId() };
        const changed: string[] = [];
        const compatibility = this.definition.compatibility;
        if (compatibility && compatibility !== info.Compatibility) {
            params.Compatibility = compatibility;
            // Glue checkpoints the compatibility change at a version.
            params.SchemaVersionNumber = { LatestVersion: true };
            changed.push("compatibility");
        }
        const description = this.definition.schema_description;
        if (description !== undefined && description !== (info.Description ?? "")) {
            params.Description = description;
            changed.push("description");
        }
        if (changed.length > 0) {
            this.send("UpdateSchema", params);
            if (params.Compatibility) this.state.compatibility = compatibility;
            cli.output(`updated ${changed.join(" and ")} of schema ${info.SchemaName}`);
        }
        this.syncTags(info.SchemaArn, flatTags(this.definition.tags));
        this.registerDefinition();
    }

    /**
     * Makes schema_definition a version of the schema, registering it if no
     * version holds it yet. Glue checks compatibility as it registers: a
     * version it refuses is removed again and the step fails with the reason.
     */
    private registerDefinition(): void {
        const definition = this.definition.schema_definition;
        const { resource: version, adopted } = ensureCreated<any>({ // adoption: ok a version of this entity's own schema, found by its definition
            find: () => this.versionByDefinition(definition),
            create: () => {
                const res = this.send("RegisterSchemaVersion", { SchemaId: this.schemaId(), SchemaDefinition: definition }, false);
                if (typeof res.SchemaVersionId !== "string") throw new Error("Glue RegisterSchemaVersion returned no SchemaVersionId");
                return res;
            },
            what: `a version of schema ${this.state.schema_name} with this definition`,
        });
        if (version.Status === "FAILURE") {
            const number = version.VersionNumber ?? "";
            const mode = this.state.compatibility ?? this.definition.compatibility ?? "BACKWARD";
            if (!adopted && number !== "") this.removeVersion(number);
            throw new Error(`Glue refused the new schema_definition of ${this.state.schema_name}: it is not ${mode}-compatible with the schema's versions${!adopted ? `; the failed version ${number} was removed` : ""}`);
        }
        if (!adopted) cli.output(`registered version ${version.VersionNumber} of schema ${this.state.schema_name}`);
        this.state.schema_version_id = version.SchemaVersionId;
        this.state.schema_version_status = version.Status as SchemaVersionStatus;
        if (version.VersionNumber !== undefined) this.state.schema_version_number = version.VersionNumber;
        if (!adopted && version.VersionNumber !== undefined) this.state.latest_schema_version = version.VersionNumber;
    }

    /** Deletes version number of this schema, reporting rather than failing if it can't. */
    private removeVersion(number: number | string): void {
        try {
            this.send("DeleteSchemaVersions", { SchemaId: this.schemaId(), Versions: String(number) });
        } catch (e) {
            cli.output(`could not remove failed version ${number}: ${e instanceof Error ? e.message : String(e)}`);
        }
    }

    override delete(): void {
        if (!this.state.schema_name || !this.state.registry_name) {
            cli.output("schema was never created; nothing to delete");
            return;
        }
        if (leaveAdopted(this.state.existing, `schema ${this.state.schema_name}`, "delete")) return;
        try {
            this.send("DeleteSchema", { SchemaId: this.schemaId() });
            this.state.status = "DELETING";
            cli.output(`deleting schema ${this.state.registry_name}/${this.state.schema_name}`);
        } catch (e) {
            if (!isNotFound(e)) throw e;
            cli.output(`schema ${this.state.schema_name} is gone already`);
        }
    }

    checkDeleted(): boolean {
        if (!this.state.schema_name || this.state.existing) return true;
        return this.schemaInfo() === undefined;
    }

    private record(info: any): void {
        this.state.schema_arn = info.SchemaArn;
        this.state.schema_name = info.SchemaName;
        this.state.registry_name = info.RegistryName;
        this.state.registry_arn = info.RegistryArn;
        this.state.status = (info.SchemaStatus ?? "AVAILABLE") as SchemaStatus;
        this.state.data_format = info.DataFormat as DataFormat;
        this.state.compatibility = info.Compatibility as Compatibility;
        if (info.LatestSchemaVersion !== undefined) this.state.latest_schema_version = info.LatestSchemaVersion;
        if (info.CreatedTime) this.state.created_time = info.CreatedTime;
        if (info.UpdatedTime) this.state.updated_time = info.UpdatedTime;
    }

    private recordVersion(version: any): void {
        this.state.schema_version_id = version.SchemaVersionId;
        this.state.schema_version_status = version.Status as SchemaVersionStatus;
        if (version.VersionNumber !== undefined) this.state.schema_version_number = version.VersionNumber;
    }

    /** The schema, or undefined if there is none. */
    private schemaInfo(): any {
        return this.getOrNone("GetSchema", { SchemaId: this.schemaId() });
    }

    /** A schema version, or undefined if there is none. */
    private versionInfo(params: Record<string, unknown>): any {
        return this.getOrNone("GetSchemaVersion", params);
    }

    /** The version of this schema holding definition, or undefined. */
    private versionByDefinition(definition: string): any {
        const found = this.getOrNone("GetSchemaByDefinition", { SchemaId: this.schemaId(), SchemaDefinition: definition });
        if (!found) return undefined;
        // GetSchemaByDefinition does not say the version number.
        const full = this.versionInfo({ SchemaVersionId: found.SchemaVersionId });
        return full ?? found;
    }

    private requireSchema(): void {
        if (!this.state.schema_name || !this.state.registry_name) throw new Error("Schema not created yet");
    }

    // ==================== Actions ====================

    /**
     * Get detailed schema information
     */
    @action("get-info")
    getInfo(): void {
        this.requireSchema();
        const info = this.schemaInfo();
        if (!info) throw new Error(`Schema ${this.state.schema_name} not found`);
        const latest = this.versionInfo({ SchemaId: this.schemaId(), SchemaVersionNumber: { LatestVersion: true } });

        cli.output("==================================================");
        cli.output(`Schema: ${info.SchemaName}`);
        cli.output("==================================================");
        cli.output(`ARN: ${info.SchemaArn}`);
        cli.output(`Registry: ${info.RegistryName}`);
        cli.output(`Status: ${info.SchemaStatus}`);
        cli.output(`Data Format: ${info.DataFormat}`);
        cli.output(`Compatibility: ${info.Compatibility}`);
        if (info.Description) cli.output(`Description: ${info.Description}`);
        cli.output("");
        cli.output("Version Info:");
        cli.output(`  Latest Version: ${info.LatestSchemaVersion}`);
        if (latest) {
            cli.output(`  Version ID: ${latest.SchemaVersionId}`);
            cli.output(`  Version Status: ${latest.Status}`);
        }
        if (this.state.schema_version_number !== undefined) cli.output(`  This entity's definition: version ${this.state.schema_version_number}`);
        cli.output("");
        cli.output(`Created: ${info.CreatedTime}`);
        if (info.UpdatedTime) cli.output(`Updated: ${info.UpdatedTime}`);

        const tags = this.tagsOf(info.SchemaArn);
        if (Object.keys(tags).length > 0) {
            cli.output("");
            cli.output("Tags:");
            for (const [key, value] of Object.entries(tags)) cli.output(`  ${key}: ${value}`);
        }
        cli.output("==================================================");
    }

    /**
     * Register a new schema version (schema_definition, default the entity's).
     * Fails, removing the failed version, if Glue refuses it as incompatible.
     */
    @action("register-version")
    registerVersion(args?: { schema_definition?: string }): void {
        this.requireSchema();
        const schemaDefinition = args?.schema_definition || this.definition.schema_definition;
        if (!schemaDefinition) throw new Error("schema_definition is required");

        cli.output(`Registering a version of schema '${this.state.schema_name}'...`);
        // Glue returns the version that holds the definition if there is one,
        // so sending it again registers nothing new.
        const response = this.send("RegisterSchemaVersion", { SchemaId: this.schemaId(), SchemaDefinition: schemaDefinition });
        if (response.Status === "FAILURE") {
            this.removeVersion(response.VersionNumber);
            throw new Error(`Glue refused the schema version: it is not ${this.state.compatibility ?? "BACKWARD"}-compatible with the schema's versions; the failed version ${response.VersionNumber} was removed`);
        }
        cli.output(`Schema version registered: version ${response.VersionNumber} (${response.SchemaVersionId}), ${response.Status}`);
        this.state.latest_schema_version = Math.max(this.state.latest_schema_version ?? 0, response.VersionNumber ?? 0);
    }

    /**
     * List all versions of this schema
     */
    @action("list-versions")
    listVersions(args?: { max_results?: string; next_token?: string }): void {
        this.requireSchema();
        const params: Record<string, unknown> = { SchemaId: this.schemaId() };
        if (args?.max_results) params.MaxResults = intArg(args.max_results, "max_results");
        if (args?.next_token) params.NextToken = args.next_token;
        const response = this.send("ListSchemaVersions", params);
        const versions: any[] = (response.Schemas ?? []).slice().sort((a: any, b: any) => (a.VersionNumber ?? 0) - (b.VersionNumber ?? 0));

        cli.output("==================================================");
        cli.output(`Versions of Schema: ${this.state.schema_name}`);
        cli.output("==================================================");
        if (versions.length === 0) {
            cli.output("No versions found.");
        } else {
            cli.output(`Total: ${versions.length} version(s)`);
            cli.output("");
            for (const version of versions) {
                const isLatest = version.VersionNumber === this.state.latest_schema_version ? " (latest)" : "";
                cli.output(`Version ${version.VersionNumber}${isLatest}`);
                cli.output(`   Version ID: ${version.SchemaVersionId}`);
                cli.output(`   Status: ${version.Status}`);
                cli.output(`   Created: ${version.CreatedTime}`);
                cli.output("");
            }
            if (response.NextToken) cli.output(`More versions available. Use next_token="${response.NextToken}" to see more.`);
        }
        cli.output("==================================================");
    }

    /**
     * Get a specific schema version (version_number or version_id; default the latest)
     */
    @action("get-version")
    getVersion(args?: { version_number?: string; version_id?: string }): void {
        this.requireSchema();
        const response = this.send("GetSchemaVersion", this.versionParams(args));

        cli.output("==================================================");
        cli.output(`Schema Version Details`);
        cli.output("==================================================");
        cli.output(`Schema ARN: ${response.SchemaArn}`);
        cli.output(`Version Number: ${response.VersionNumber}`);
        cli.output(`Version ID: ${response.SchemaVersionId}`);
        cli.output(`Status: ${response.Status}`);
        cli.output(`Data Format: ${response.DataFormat}`);
        cli.output(`Created: ${response.CreatedTime}`);
        cli.output("");
        cli.output("Schema Definition:");
        cli.output("--------------------------------------------------");
        cli.output(response.SchemaDefinition);
        cli.output("==================================================");
    }

    /**
     * Check whether a schema definition is syntactically valid for the data format.
     * It does not check compatibility with earlier versions: register-version (or a
     * schema_definition update) does, and fails if Glue refuses the version.
     */
    @action("check-validity")
    checkValidity(args?: { schema_definition?: string }): void {
        this.requireSchema();
        const schemaDefinition = args?.schema_definition || this.definition.schema_definition;
        if (!schemaDefinition) throw new Error("schema_definition is required");
        const format = this.state.data_format ?? this.dataFormat;

        const response = this.send("CheckSchemaVersionValidity", { DataFormat: format, SchemaDefinition: schemaDefinition });
        if (response.Valid) {
            cli.output(`The schema definition is valid ${format}.`);
            cli.output(`This checks syntax only, not ${this.state.compatibility ?? "BACKWARD"} compatibility with earlier versions.`);
        } else {
            cli.output(`The schema definition is not valid ${format}.`);
            if (response.Error) cli.output(`Error: ${response.Error}`);
        }
    }

    /**
     * Get the diff between two schema versions (first_version default 1, second_version default the latest)
     */
    @action("get-diff")
    getDiff(args?: { first_version?: string; second_version?: string }): void {
        this.requireSchema();
        const firstVersion = args?.first_version ? intArg(args.first_version, "first_version") : 1;
        const secondVersion = args?.second_version
            ? intArg(args.second_version, "second_version")
            : (this.state.latest_schema_version || 1);

        const response = this.send("GetSchemaVersionsDiff", {
            SchemaId: this.schemaId(),
            FirstSchemaVersionNumber: { VersionNumber: firstVersion },
            SecondSchemaVersionNumber: { VersionNumber: secondVersion },
            SchemaDiffType: "SYNTAX_DIFF",
        });

        cli.output("==================================================");
        cli.output(`Schema Diff: v${firstVersion} -> v${secondVersion}`);
        cli.output("==================================================");
        cli.output(response.Diff ? response.Diff : "No differences found or diff not available.");
        cli.output("==================================================");
    }

    /**
     * Print a version's schema definition alone (version_number; default the latest)
     */
    @action("get-definition")
    getDefinition(args?: { version_number?: string }): void {
        this.requireSchema();
        const response = this.send("GetSchemaVersion", this.versionParams(args));
        cli.output(response.SchemaDefinition);
    }

    private versionParams(args?: { version_number?: string; version_id?: string }): Record<string, unknown> {
        if (args?.version_id) return { SchemaVersionId: args.version_id };
        return {
            SchemaId: this.schemaId(),
            SchemaVersionNumber: args?.version_number
                ? { VersionNumber: intArg(args.version_number, "version_number") }
                : { LatestVersion: true },
        };
    }
}
