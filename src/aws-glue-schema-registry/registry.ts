import {
    AWSGlueSchemaRegistryEntity,
    AWSGlueSchemaRegistryDefinition,
    AWSGlueSchemaRegistryState,
    OWNER_TAG,
    flatTags,
    isNotFound,
    action,
} from "./glue-schema-registry-base.ts";
import { ensureCreated } from "monkec/resilience";
import cli from "cli";
import {
    RegistryStatus,
    intArg,
    validateRegistryName,
} from "./common.ts";

/**
 * Definition interface for AWS Glue Schema Registry entity.
 * Configures registry properties including name, description, and tags.
 * @interface RegistryDefinition
 */
export interface RegistryDefinition extends AWSGlueSchemaRegistryDefinition {
    /** @description Unique name for the schema registry (1-255 letters, digits or - _ $ # .); fixed once created */
    registry_name: string;

    /** @description Human-readable description of the registry */
    registry_description?: string;

    /** @description Resource tags for the registry */
    tags?: Record<string, string>;
}

/**
 * State interface for AWS Glue Schema Registry entity.
 * Contains runtime information about the created registry.
 * @interface RegistryState
 */
export interface RegistryState extends AWSGlueSchemaRegistryState {
    /** @description Full ARN of the registry */
    registry_arn?: string;

    /** @description Registry name */
    registry_name?: string;

    /** @description Current status of the registry (AVAILABLE, DELETING) */
    status?: RegistryStatus;

    /** @description Registry creation timestamp */
    created_time?: string;

    /** @description Registry last updated timestamp */
    updated_time?: string;
}

/**
 * @description AWS Glue Schema Registry entity.
 * Creates and manages AWS Glue Schema Registries for organizing and versioning data schemas.
 * Registries serve as containers for schemas used in data streaming and ETL pipelines.
 * A registry that already exists under the name (and was not made by this entity)
 * is adopted: it is left as it is, and it is not deleted with the entity.
 * Deleting a registry this entity made deletes the schemas in it too.
 *
 * ## Secrets
 * - Reads: none (authenticated via AWS provider)
 * - Writes: none
 *
 * ## State Fields for Composition
 * - `state.registry_arn` - Registry ARN for IAM policies and cross-service references
 * - `state.registry_name` - Registry name for schema creation
 * - `state.status` - Current registry status (AVAILABLE, DELETING)
 *
 * ## Composing with Other Entities
 * Works with:
 * - `aws-glue-schema-registry/schema` - Create schemas within this registry
 * - `aws-iam/role` - Grant registry access to Lambda, Glue jobs, or streaming applications
 */
export class Registry extends AWSGlueSchemaRegistryEntity<RegistryDefinition, RegistryState> {

    static readonly readiness = { period: 5, initialDelay: 2, attempts: 12 };

    private validateDefinition(): void {
        if (!validateRegistryName(this.definition.registry_name)) {
            throw new Error(
                `Invalid registry name: ${this.definition.registry_name}. ` +
                `Must be 1-255 letters, digits or - _ $ # .`
            );
        }
    }

    override create(): void {
        this.validateDefinition();
        const name = this.definition.registry_name;
        const { resource: info, adopted } = ensureCreated<any>({
            find: () => this.registryInfo(name),
            // A create that may have gone through is looked for, not sent again.
            create: () => {
                const params: Record<string, unknown> = {
                    RegistryName: name,
                    Tags: { ...flatTags(this.definition.tags), [OWNER_TAG]: this.path },
                };
                if (this.definition.registry_description) params.Description = this.definition.registry_description;
                const res = this.send("CreateRegistry", params, false);
                if (typeof res.RegistryArn !== "string") throw new Error(`Glue CreateRegistry for ${name} returned no RegistryArn`);
                return res;
            },
            what: `registry ${name}`,
        });

        // A registry found first is this entity's only if it carries its
        // owner tag: one it made in an earlier run whose step failed afterwards.
        const owned = !adopted || this.tagsOf(info.RegistryArn)[OWNER_TAG] === this.path;
        this.state.existing = !owned;
        this.state.registry_arn = info.RegistryArn;
        this.state.registry_name = info.RegistryName ?? name;
        if (info.Status) this.state.status = info.Status as RegistryStatus;
        if (info.CreatedTime) this.state.created_time = info.CreatedTime;
        if (info.UpdatedTime) this.state.updated_time = info.UpdatedTime;
        if (!adopted) {
            cli.output(`created registry ${name}`);
        } else if (owned) {
            this.apply(info);
        } else {
            cli.output(`registry ${name} already exists; adopting it as it is (it will not be deleted with this entity)`);
        }
    }

    override checkReadiness(): boolean {
        if (!this.state.registry_name) return false;
        const info = this.registryInfo(this.state.registry_name);
        if (!info) return false;
        this.state.status = info.Status as RegistryStatus;
        this.state.created_time = info.CreatedTime;
        this.state.updated_time = info.UpdatedTime;
        return info.Status === "AVAILABLE";
    }

    checkLiveness(): boolean {
        return this.checkReadiness();
    }

    override update(): void {
        if (!this.state.registry_name) {
            this.create();
            return;
        }
        this.validateDefinition();
        if (this.definition.registry_name !== this.state.registry_name) {
            throw new Error(`registry_name cannot change (${this.state.registry_name} -> ${this.definition.registry_name}); registries cannot be renamed, delete this entity and create a new one`);
        }
        if (this.state.existing) {
            cli.output(`registry ${this.state.registry_name} was adopted; leaving its settings as they are`);
            return;
        }
        const info = this.registryInfo(this.state.registry_name);
        if (!info) {
            cli.output(`registry ${this.state.registry_name} is gone; creating it again`);
            this.state.registry_name = undefined;
            this.state.registry_arn = undefined;
            this.create();
            return;
        }
        this.apply(info);
    }

    /** Brings the registry's description and tags to the definition's. */
    private apply(info: any): void {
        const want = this.definition.registry_description;
        if (want !== undefined && want !== (info.Description ?? "")) {
            this.send("UpdateRegistry", {
                RegistryId: { RegistryName: this.state.registry_name },
                Description: want,
            });
            cli.output(`updated the description of registry ${this.state.registry_name}`);
        }
        this.syncTags(info.RegistryArn, flatTags(this.definition.tags));
    }

    override delete(): void {
        if (!this.state.registry_name) {
            cli.output("registry was never created; nothing to delete");
            return;
        }
        if (this.state.existing) {
            cli.output(`registry ${this.state.registry_name} was adopted; leaving it in place`);
            return;
        }
        try {
            this.send("DeleteRegistry", { RegistryId: { RegistryName: this.state.registry_name } });
            this.state.status = "DELETING";
            cli.output(`deleting registry ${this.state.registry_name}`);
        } catch (e) {
            if (!isNotFound(e)) throw e;
            cli.output(`registry ${this.state.registry_name} is gone already`);
        }
    }

    checkDeleted(): boolean {
        if (!this.state.registry_name || this.state.existing) return true;
        return this.registryInfo(this.state.registry_name) === undefined;
    }

    /** The registry named name, or undefined if there is none. */
    private registryInfo(name: string): any {
        return this.getOrNone("GetRegistry", { RegistryId: { RegistryName: name } });
    }

    private requireRegistry(): string {
        if (!this.state.registry_name) throw new Error("Registry not created yet");
        return this.state.registry_name;
    }

    // ==================== Actions ====================

    /**
     * Get detailed registry information
     */
    @action("get-info")
    getInfo(): void {
        const name = this.requireRegistry();
        const info = this.registryInfo(name);
        if (!info) throw new Error(`Registry ${name} not found`);

        cli.output("==================================================");
        cli.output(`Registry: ${info.RegistryName}`);
        cli.output("==================================================");
        cli.output(`ARN: ${info.RegistryArn}`);
        cli.output(`Status: ${info.Status}`);
        if (info.Description) cli.output(`Description: ${info.Description}`);
        cli.output(`Created: ${info.CreatedTime}`);
        if (info.UpdatedTime) cli.output(`Updated: ${info.UpdatedTime}`);

        const tags = this.tagsOf(info.RegistryArn);
        if (Object.keys(tags).length > 0) {
            cli.output("");
            cli.output("Tags:");
            for (const [key, value] of Object.entries(tags)) cli.output(`  ${key}: ${value}`);
        }
        cli.output("==================================================");
    }

    /**
     * List the schemas in this registry
     */
    @action("list-schemas")
    listSchemas(args?: { max_results?: string; next_token?: string }): void {
        const name = this.requireRegistry();
        const params: Record<string, unknown> = { RegistryId: { RegistryName: name } };
        if (args?.max_results) params.MaxResults = intArg(args.max_results, "max_results");
        if (args?.next_token) params.NextToken = args.next_token;
        const response = this.send("ListSchemas", params);
        const schemas: any[] = response.Schemas ?? [];

        cli.output("==================================================");
        cli.output(`Schemas in Registry: ${name}`);
        cli.output("==================================================");
        if (schemas.length === 0) {
            cli.output("No schemas found in this registry.");
        } else {
            cli.output(`Total: ${schemas.length} schema(s)`);
            cli.output("");
            for (const schema of schemas) {
                cli.output(`${schema.SchemaName}`);
                cli.output(`   ARN: ${schema.SchemaArn}`);
                cli.output(`   Status: ${schema.SchemaStatus}`);
                if (schema.Description) cli.output(`   Description: ${schema.Description}`);
                cli.output(`   Created: ${schema.CreatedTime}`);
                cli.output("");
            }
            if (response.NextToken) cli.output(`More schemas available. Use next_token="${response.NextToken}" to see more.`);
        }
        cli.output("==================================================");
    }

    /**
     * List the registries in the account and region
     */
    @action("list-registries")
    listRegistries(args?: { max_results?: string; next_token?: string }): void {
        const params: Record<string, unknown> = {};
        if (args?.max_results) params.MaxResults = intArg(args.max_results, "max_results");
        if (args?.next_token) params.NextToken = args.next_token;
        const response = this.send("ListRegistries", params);
        const registries: any[] = response.Registries ?? [];

        cli.output("==================================================");
        cli.output(`Schema Registries in ${this.region}`);
        cli.output("==================================================");
        if (registries.length === 0) {
            cli.output("No registries found.");
        } else {
            cli.output(`Total: ${registries.length} registry(ies)`);
            cli.output("");
            for (const registry of registries) {
                const isCurrent = registry.RegistryName === this.state.registry_name ? " (current)" : "";
                cli.output(`${registry.RegistryName}${isCurrent}`);
                cli.output(`   ARN: ${registry.RegistryArn}`);
                cli.output(`   Status: ${registry.Status}`);
                if (registry.Description) cli.output(`   Description: ${registry.Description}`);
                cli.output("");
            }
            if (response.NextToken) cli.output(`More registries available. Use next_token="${response.NextToken}" to see more.`);
        }
        cli.output("==================================================");
    }
}
