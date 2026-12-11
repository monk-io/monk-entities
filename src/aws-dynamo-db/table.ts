import { AWSDynamoDBEntity, AWSDynamoDBDefinition, AWSDynamoDBState, action } from "./dynamo-db-base.ts";
import cli from "cli";
import { ensureOwned, leaveAdopted, OWNER_TAG, retry, isRetryable } from "monkec/resilience";
import aws from "cloud/aws";

import {
    AttributeDefinition,
    KeySchemaElement,
    GlobalSecondaryIndex,
    LocalSecondaryIndex,
    ProvisionedThroughput,
    SSESpecification,
    StreamSpecification,
    TableSchema,
    TableInfo,
    Item,
    validateTableName,
    validateBillingMode,
    validateKeySchemaAttributes,
    convertTagsToArray,
    convertTagsToObject
} from "./common.ts";

/**
 * Definition interface for AWS DynamoDB Table entity.
 * Configures table properties including key schema, indexes, billing mode, and encryption.
 * @interface DynamoDBTableDefinition
 */
export interface DynamoDBTableDefinition extends AWSDynamoDBDefinition {
    /**
     * @description The name of the DynamoDB table
     * @minLength 3
     * @maxLength 255
     * @pattern ^[a-zA-Z0-9_.-]+$
     */
    table_name: string;
    
    /**
     * @description Attribute definitions for the table
     */
    attribute_definitions?: AttributeDefinition[];
    
    /**
     * @description Key schema for the table (hash and range keys)
     */
    key_schema?: KeySchemaElement[];
    
    /**
     * @description Billing mode for the table
     * @default "PAY_PER_REQUEST"
     */
    billing_mode?: 'PROVISIONED' | 'PAY_PER_REQUEST';
    
    /**
     * @description Provisioned throughput settings (required if billing_mode is PROVISIONED)
     */
    provisioned_throughput?: ProvisionedThroughput;
    
    /**
     * @description Global secondary indexes
     */
    global_secondary_indexes?: GlobalSecondaryIndex[];
    
    /**
     * @description Local secondary indexes
     */
    local_secondary_indexes?: LocalSecondaryIndex[];
    
    /**
     * @description Server-side encryption specification
     */
    sse_specification?: SSESpecification;
    
    /**
     * @description DynamoDB stream configuration
     */
    stream_specification?: StreamSpecification;
    
    /**
     * @description Table class
     * @default "STANDARD"
     */
    table_class?: 'STANDARD' | 'STANDARD_INFREQUENT_ACCESS';
    
    /**
     * @description Deletion protection enabled
     * @default false
     */
    deletion_protection_enabled?: boolean;
    
    /**
     * @description Point-in-time recovery enabled
     * @default false
     */
    point_in_time_recovery_enabled?: boolean;
    
    /**
     * @description Resource tags
     */
    tags?: Record<string, string>;

    /**
     * @description Time to Live: DynamoDB deletes items once the epoch-seconds
     * timestamp in attribute_name has passed. Applied once the table is ACTIVE
     * and on every update; leave it out to leave the table's TTL as it is.
     */
    time_to_live?: TimeToLiveDefinition;

    /**
     * @description Use a table of this name that someone else made, as it is: Monk never changes or deletes it. Without it, such a table is refused
     */
    adopt?: boolean;
}

/**
 * Time to Live settings for a table.
 * @interface TimeToLiveDefinition
 */
export interface TimeToLiveDefinition {
    /**
     * @description Attribute that holds each item's expiry time, in epoch seconds
     */
    attribute_name: string;

    /**
     * @description Whether TTL is enabled (true when left out); false disables it
     */
    enabled?: boolean;
}

/**
 * State interface for AWS DynamoDB Table entity.
 * Contains runtime information about the created table.
 * @interface DynamoDBTableState
 */
export interface DynamoDBTableState extends AWSDynamoDBState {
    /** @description Table name */
    table_name?: string;
    /** @description Table ARN */
    table_arn?: string;
    /** @description Current table status (e.g., ACTIVE) */
    table_status?: string;
    /** @description Someone else made the table and the definition adopts it: Monk never changes or deletes it */
    existing?: boolean;
    /** @description Time to Live status as DynamoDB reports it (ENABLED, ENABLING, DISABLED, DISABLING) */
    ttl_status?: string;
    /** @description Attribute Time to Live reads expiry times from */
    ttl_attribute_name?: string;
    /** @description Point-in-time recovery status as DynamoDB reports it (ENABLED, DISABLED) */
    point_in_time_recovery_status?: string;
}

/**
 * @description AWS DynamoDB Table entity.
 * Creates and manages Amazon DynamoDB tables for serverless NoSQL database storage.
 * Supports on-demand and provisioned billing, global/local secondary indexes, and streams.
 * 
 * ## Secrets
 * - Reads: none (authenticated via AWS provider)
 * - Writes: none
 * 
 * ## State Fields for Composition
 * - `state.table_name` - Table name for SDK operations
 * - `state.table_arn` - Table ARN for IAM policies and cross-service access
 * - `state.table_status` - Current table status (ACTIVE, CREATING, etc.)
 * - `state.ttl_status` - Time to Live status (ENABLED, DISABLED, ...), with `state.ttl_attribute_name`
 * 
 * ## Composing with Other Entities
 * Works with:
 * - `aws-iam/role` - Grant table access to Lambda functions or other services
 * - `aws-lambda/function` - Read/write data from serverless functions
 */
export class DynamoDBTable extends AWSDynamoDBEntity<DynamoDBTableDefinition, DynamoDBTableState> {
    
    static readonly readiness = { period: 10, initialDelay: 5, attempts: 30 };

    private extractArrayFromIndexedFields(obj: any, fieldName: string): any[] {
        // First check if the field is already a direct array
        if (obj[fieldName] && Array.isArray(obj[fieldName])) {
            return obj[fieldName];
        }
        
        // Otherwise, extract from indexed notation (field!0, field!1, etc.)
        const result: any[] = [];
        let index = 0;
        
        while (obj[`${fieldName}!${index}`] !== undefined) {
            let item = obj[`${fieldName}!${index}`];
            
            // For each extracted item, recursively process any nested indexed fields
            item = this.processNestedIndexedFields(item);
            
            result.push(item);
            index++;
        }
        
        // Filter out null/undefined values to prevent API errors
        return result.filter(item => item != null);
    }

    private processNestedIndexedFields(obj: any): any {
        if (!obj || typeof obj !== 'object') {
            return obj;
        }
        
        const processedObj = { ...obj };
        
        // Look for nested indexed fields and convert them to arrays
        const indexedFields = new Set<string>();
        
        // Find all indexed field patterns in the object
        for (const key in processedObj) {
            const match = key.match(/^(.+)!(\d+)$/);
            if (match) {
                const [, fieldName] = match;
                indexedFields.add(fieldName);
            }
        }
        
        // Process each indexed field found
        for (const fieldName of indexedFields) {
            const extractedArray = this.extractArrayFromIndexedFields(processedObj, fieldName);
            
            // Remove the indexed entries and add the array
            let index = 0;
            while (processedObj[`${fieldName}!${index}`] !== undefined) {
                delete processedObj[`${fieldName}!${index}`];
                index++;
            }
            
            if (extractedArray.length > 0) {
                processedObj[fieldName] = extractedArray;
            }
        }
        
        return processedObj;
    }

    private validateDefinition(): void {
        // Extract arrays from indexed format
        const attributeDefinitions = this.extractArrayFromIndexedFields(this.definition, 'attribute_definitions');
        const keySchema = this.extractArrayFromIndexedFields(this.definition, 'key_schema');
        const globalSecondaryIndexes = this.extractArrayFromIndexedFields(this.definition, 'global_secondary_indexes');
        const localSecondaryIndexes = this.extractArrayFromIndexedFields(this.definition, 'local_secondary_indexes');
        
        if (!validateTableName(this.definition.table_name)) {
            throw new Error(`Invalid table name: ${this.definition.table_name}. Must be 3-255 characters and contain only letters, numbers, underscores, periods, and hyphens.`);
        }
        
        if (!attributeDefinitions || attributeDefinitions.length === 0) {
            throw new Error("At least one attribute definition is required");
        }
        
        if (!keySchema || keySchema.length === 0) {
            throw new Error("At least one key schema element is required");
        }
        
        if (!validateBillingMode(this.definition.billing_mode, this.definition.provisioned_throughput)) {
            throw new Error("Invalid billing mode configuration");
        }
        
        // Validate that all key schema attributes are defined in attribute definitions
        const validation = validateKeySchemaAttributes(
            attributeDefinitions, 
            keySchema, 
            globalSecondaryIndexes, 
            localSecondaryIndexes
        );
        
        if (!validation.isValid) {
            const errors = [];
            if (validation.missingAttributes.length > 0) {
                errors.push(`Missing attribute definitions: ${validation.missingAttributes.join(', ')}`);
            }
            if (validation.duplicateAttributes.length > 0) {
                errors.push(`Duplicate attribute definitions: ${validation.duplicateAttributes.join(', ')}`);
            }
            throw new Error(`DynamoDB attribute validation failed: ${errors.join('; ')}. All attributes in AttributeDefinitions must be used in key schemas, and no duplicates are allowed.`);
        }
    }

    private buildTableSchema(): TableSchema {
        // Extract arrays from indexed format
        const attributeDefinitions = this.extractArrayFromIndexedFields(this.definition, 'attribute_definitions');
        const keySchema = this.extractArrayFromIndexedFields(this.definition, 'key_schema');
        
        const schema: TableSchema = {
            TableName: this.definition.table_name,
            AttributeDefinitions: attributeDefinitions,
            KeySchema: keySchema,
            BillingMode: this.definition.billing_mode || 'PAY_PER_REQUEST'
        };

        if (this.definition.provisioned_throughput) {
            schema.ProvisionedThroughput = this.definition.provisioned_throughput;
        }

        // Handle global secondary indexes
        const globalSecondaryIndexes = this.extractArrayFromIndexedFields(this.definition, 'global_secondary_indexes');
        
        if (globalSecondaryIndexes.length > 0) {
            // Validate and filter GSI objects to ensure they have valid KeySchema
            const validGSIs = globalSecondaryIndexes.filter(gsi => {
                return gsi && gsi.IndexName && gsi.KeySchema && Array.isArray(gsi.KeySchema) && gsi.KeySchema.length > 0;
            });
            
            if (validGSIs.length > 0) {
                schema.GlobalSecondaryIndexes = validGSIs;
            }
        }

        // Handle local secondary indexes
        const localSecondaryIndexes = this.extractArrayFromIndexedFields(this.definition, 'local_secondary_indexes');
        if (localSecondaryIndexes.length > 0) {
            // Validate and filter LSI objects to ensure they have valid KeySchema
            const validLSIs = localSecondaryIndexes.filter(lsi => {
                return lsi && lsi.IndexName && lsi.KeySchema && Array.isArray(lsi.KeySchema) && lsi.KeySchema.length > 0;
            });
            
            if (validLSIs.length > 0) {
                schema.LocalSecondaryIndexes = validLSIs;
            }
        }

        if (this.definition.sse_specification) {
            schema.SSESpecification = this.definition.sse_specification;
        }

        if (this.definition.stream_specification) {
            schema.StreamSpecification = this.definition.stream_specification;
        }

        if (this.definition.table_class) {
            schema.TableClass = this.definition.table_class;
        }

        if (this.definition.deletion_protection_enabled !== undefined) {
            schema.DeletionProtectionEnabled = this.definition.deletion_protection_enabled;
        }

        schema.Tags = convertTagsToArray(this.wantedTags());
        
        return schema;
    }

    override create(): void {
        this.validateDefinition();
        
        // A table of this name is this entity's if it carries its owner tag
        // (a create whose answer was lost); someone else's is refused unless
        // the definition adopts it.
        const { resource: table, existing } = ensureOwned<any>({
            find: () => super.getTableInfo(this.definition.table_name),
            create: () => {
                const response = this.makeDynamoDBRequest("CreateTable", this.buildTableSchema());
                if (!response.TableDescription) {
                    throw new Error("Unexpected response from CreateTable API");
                }
                return response.TableDescription;
            },
            ownerOf: (t) => this.tagsOf(t.TableArn)[OWNER_TAG],
            owner: this.path,
            adopt: this.definition.adopt,
            ownedBefore: !!this.state.table_arn && !this.state.existing,
            what: `DynamoDB table ${this.definition.table_name}`,
        });
        this.state = {
            table_name: table.TableName,
            table_arn: table.TableArn,
            table_status: table.TableStatus,
            existing
        };
    }

    override checkReadiness(): boolean {
        if (!this.state.table_name) {
            return false;
        }

        try {
            const tableInfo = super.getTableInfo(this.state.table_name);
            if (!tableInfo) {
                return false;
            }

            const isReady = tableInfo.TableStatus === 'ACTIVE';
            
            // Update state with current status
            this.state.table_status = tableInfo.TableStatus;

            // An adopted table is left as it is.
            if (this.state.existing) return isReady;
            if (isReady && !this.timeToLiveInSync()) {
                this.reconcileTimeToLive();
            }
            // CreateTable can't turn on point-in-time recovery: it is turned
            // on here, once the table is ACTIVE and backups can be set up.
            if (isReady && !this.pointInTimeRecoveryInSync()) {
                this.updatePointInTimeRecovery();
            }
            
            return isReady;
        } catch (error) {
            return false;
        }
    }

    checkLiveness(): boolean { return this.checkReadiness(); }

    override start(): void {
        if (!this.state.table_name) {
            throw new Error("Table not created yet");
        }
        
        // For DynamoDB tables, "starting" means waiting for ACTIVE status
        super.waitForTableStatus(this.state.table_name, "ACTIVE", 60, 5);
    }

    override stop(): void {
        // For DynamoDB, there's no concept of stopping a table
        // This is a no-op but satisfies the interface
    }

    override update(): void {
        if (leaveAdopted(this.state.existing, `DynamoDB table ${this.state.table_name ?? this.definition.table_name}`, "update")) return;
        if (!this.state.table_name) {
            throw new Error("Table not created yet");
        }

        const currentTable = super.getTableInfo(this.state.table_name);
        if (!currentTable) {
            throw new Error(`Table ${this.state.table_name} not found`);
        }

        // Prepare update parameters
        const updateParams: any = {
            TableName: this.state.table_name
        };

        let hasChanges = false;

        // Update billing mode and provisioned throughput
        if (this.definition.billing_mode && 
            (currentTable.BillingModeSummary?.BillingMode ?? "PROVISIONED") !== this.definition.billing_mode) {
            
            updateParams.BillingMode = this.definition.billing_mode;
            
            if (this.definition.billing_mode === 'PROVISIONED' && this.definition.provisioned_throughput) {
                updateParams.ProvisionedThroughput = this.definition.provisioned_throughput;
            }
            
            hasChanges = true;
        }

        // Only what differs from the table is sent: DynamoDB refuses
        // "changes" to what is already so (an enabled stream, for one).
        const stream = this.definition.stream_specification;
        if (stream) {
            const cur = currentTable.StreamSpecification;
            const curEnabled = cur?.StreamEnabled === true;
            if (stream.StreamEnabled !== curEnabled || (stream.StreamEnabled && stream.StreamViewType && stream.StreamViewType !== cur?.StreamViewType)) {
                updateParams.StreamSpecification = stream;
                hasChanges = true;
            }
        }

        const sse = this.definition.sse_specification;
        if (sse) {
            const status = currentTable.SSEDescription?.Status;
            const curEnabled = status === "ENABLED" || status === "ENABLING" || status === "UPDATING";
            const wantEnabled = sse.Enabled === true;
            const typeDiffers = wantEnabled && sse.SSEType !== undefined && sse.SSEType !== currentTable.SSEDescription?.SSEType;
            if (wantEnabled !== curEnabled || typeDiffers) {
                updateParams.SSESpecification = sse;
                hasChanges = true;
            }
        }

        if (this.definition.deletion_protection_enabled !== undefined &&
            this.definition.deletion_protection_enabled !== (currentTable.DeletionProtectionEnabled === true)) {
            updateParams.DeletionProtectionEnabled = this.definition.deletion_protection_enabled;
            hasChanges = true;
        }

        if (hasChanges) {
            const response = this.makeDynamoDBRequest("UpdateTable", updateParams);
            if (response.TableDescription) {
                this.state.table_status = response.TableDescription.TableStatus;
            }
        }

        // DynamoDB takes a table class change only on its own.
        const tableClass = this.definition.table_class;
        if (tableClass && tableClass !== (currentTable.TableClassSummary?.TableClass ?? "STANDARD")) {
            if (hasChanges) {
                cli.output(`table class of ${this.state.table_name} changes to ${tableClass} once the other changes are done`);
            } else {
                const response = this.makeDynamoDBRequest("UpdateTable", { TableName: this.state.table_name, TableClass: tableClass });
                if (response.TableDescription) {
                    this.state.table_status = response.TableDescription.TableStatus;
                }
            }
        }

        // Update point-in-time recovery if specified
        if (this.definition.point_in_time_recovery_enabled !== undefined) {
            this.updatePointInTimeRecovery();
        }

        // Tags, the owner tag among them (added to a table made before it was used)
        this.updateTags();

        this.reconcileTimeToLive();
    }

    override delete(): void {
        
        // self, not this, in arrow functions here: on the Goja in Monk 4.0.3 a
        // method like this one hands its catch this instead of the error.
        const self = this;
        if (!this.state.table_name) {
            return;
        }

        if (leaveAdopted(this.state.existing, `DynamoDB table ${this.state.table_name}`, "delete")) return;

        const beingDeleted = (e: unknown) => e instanceof Error && /being deleted/i.test(e.message);
        try {
            // A table still being created or changed (tags, TTL, indexes)
            // can't be deleted yet; wait for it within the step.
            retry(() => self.makeDynamoDBRequest("DeleteTable", { TableName: self.state.table_name }), {
                when: (e) => isRetryable(e, "DELETE") || ((e as any)?.code === "ResourceInUseException" && !beingDeleted(e)),
                what: `deleting DynamoDB table ${this.state.table_name}`,
                budgetMs: 60000,
            });
            this.state.table_status = "DELETING";
        } catch (error) {
            if (error instanceof Error && error.message.includes("ResourceNotFoundException")) {
                return;
            }
            if (beingDeleted(error)) {
                this.state.table_status = "DELETING";
                return;
            }
            throw error;
        }
    }

    @action()
    getTableDetails(): TableInfo | null {
        if (!this.state.table_name) {
            throw new Error("Table not created yet");
        }

        const tableInfo = super.getTableInfo(this.state.table_name);
        cli.output(JSON.stringify(tableInfo, null, 2));
        return tableInfo;
    }

    @action()
    putItem(args?: any): void {
        if (!this.state.table_name) {
            throw new Error("Table not created yet");
        }

        const itemJson = args?.item;
        if (!itemJson) {
            throw new Error("Item is required");
        }

        // Parse JSON string to object
        let item;
        try {
            item = typeof itemJson === 'string' ? JSON.parse(itemJson) : itemJson;
        } catch (error) {
            throw new Error(`Invalid item JSON: ${error instanceof Error ? error.message : 'Unknown error'}`);
        }

        const params = {
            TableName: this.state.table_name,
            Item: item
        };

        this.makeDynamoDBRequest("PutItem", params);
    }

    @action()
    getItem(args?: any): Item | null {
        if (!this.state.table_name) {
            throw new Error("Table not created yet");
        }

        const keyJson = args?.key;
        if (!keyJson) {
            throw new Error("Key is required");
        }

        // Parse JSON string to object
        let key;
        try {
            key = typeof keyJson === 'string' ? JSON.parse(keyJson) : keyJson;
        } catch (error) {
            throw new Error(`Invalid key JSON: ${error instanceof Error ? error.message : 'Unknown error'}`);
        }

        const params = {
            TableName: this.state.table_name,
            Key: key
        };

        const response = this.makeDynamoDBRequest("GetItem", params);
        const item = response.Item ?? null;
        cli.output(JSON.stringify(item, null, 2));
        return item;
    }

    @action()
    deleteItem(args?: any): void {
        if (!this.state.table_name) {
            throw new Error("Table not created yet");
        }

        const keyJson = args?.key;
        if (!keyJson) {
            throw new Error("Key is required");
        }

        // Parse JSON string to object
        let key;
        try {
            key = typeof keyJson === 'string' ? JSON.parse(keyJson) : keyJson;
        } catch (error) {
            throw new Error(`Invalid key JSON: ${error instanceof Error ? error.message : 'Unknown error'}`);
        }

        const params = {
            TableName: this.state.table_name,
            Key: key
        };

        this.makeDynamoDBRequest("DeleteItem", params);
    }

    @action()
    scanTable(args?: any): any {
        if (!this.state.table_name) {
            throw new Error("Table not created yet");
        }

        const limit = args?.limit;
        


        const params: any = {
            TableName: this.state.table_name
        };

        if (limit) {
            params.Limit = parseInt(limit, 10);
        }

        const response = this.makeDynamoDBRequest("Scan", params);
        const result = {
            Items: response.Items || [],
            Count: response.Count || 0,
            ScannedCount: response.ScannedCount || 0,
            LastEvaluatedKey: response.LastEvaluatedKey
        };
        cli.output(JSON.stringify(result, null, 2));
        return result;
    }

    @action("list-tags")
    listTagsAction(): Record<string, string> {
        const tags = this.listTags();
        cli.output(JSON.stringify(tags, null, 2));
        return tags;
    }

    private listTags(): Record<string, string> {
        if (!this.state.table_arn) {
            throw new Error("Table ARN not available");
        }
        return this.tagsOf(this.state.table_arn);
    }

    private tagsOf(arn: string): Record<string, string> {
        const response = this.makeDynamoDBRequest("ListTagsOfResource", {
            ResourceArn: arn
        });

        const tags = convertTagsToObject(response.Tags);
        return tags || {};
    }

    /** The definition's tags and the owner tag naming this entity. */
    private wantedTags(): Record<string, string> {
        return { ...(this.definition.tags ?? {}), [OWNER_TAG]: this.path };
    }

    // ==================== BACKUP ACTIONS ====================

    /**
     * Get backup configuration and status including PITR and recent backups
     */
    @action("get-backup-info")
    getBackupInfo(): void {
        if (!this.state.table_name) {
            throw new Error("Table not created yet");
        }

        cli.output("==================================================");
        cli.output(`Backup Info for table: ${this.state.table_name}`);
        cli.output("==================================================");

        // Get continuous backups (PITR) status
        try {
            const continuousBackups = this.makeDynamoDBRequest("DescribeContinuousBackups", {
                TableName: this.state.table_name
            });

            const pitrDesc = continuousBackups.ContinuousBackupsDescription;
            if (pitrDesc) {
                cli.output("");
                cli.output("📋 Continuous Backups Status:");
                cli.output(`   Status: ${pitrDesc.ContinuousBackupsStatus}`);
                
                const pitr = pitrDesc.PointInTimeRecoveryDescription;
                if (pitr) {
                    cli.output(`   PITR Enabled: ${pitr.PointInTimeRecoveryStatus === 'ENABLED' ? '✅ Yes' : '❌ No'}`);
                    if (pitr.EarliestRestorableDateTime) {
                        cli.output(`   Earliest Restore: ${pitr.EarliestRestorableDateTime}`);
                    }
                    if (pitr.LatestRestorableDateTime) {
                        cli.output(`   Latest Restore: ${pitr.LatestRestorableDateTime}`);
                    }
                }
            }
        } catch (error) {
            cli.output(`⚠️ Could not fetch PITR status: ${error instanceof Error ? error.message : 'Unknown error'}`);
        }

        // List recent on-demand backups
        try {
            const backups = this.makeDynamoDBRequest("ListBackups", {
                TableName: this.state.table_name,
                Limit: 5
            });

            cli.output("");
            cli.output("📦 Recent On-Demand Backups:");
            
            if (backups.BackupSummaries && backups.BackupSummaries.length > 0) {
                cli.output(`   Total: ${backups.BackupSummaries.length} backup(s)`);
                for (const backup of backups.BackupSummaries) {
                    cli.output("");
                    cli.output(`   • ${backup.BackupName}`);
                    cli.output(`     ARN: ${backup.BackupArn}`);
                    cli.output(`     Status: ${backup.BackupStatus}`);
                    cli.output(`     Created: ${backup.BackupCreationDateTime}`);
                    if (backup.BackupSizeBytes) {
                        const sizeMB = (backup.BackupSizeBytes / (1024 * 1024)).toFixed(2);
                        cli.output(`     Size: ${sizeMB} MB`);
                    }
                }
            } else {
                cli.output("   No on-demand backups found");
            }
        } catch (error) {
            cli.output(`⚠️ Could not list backups: ${error instanceof Error ? error.message : 'Unknown error'}`);
        }

        cli.output("");
        cli.output("==================================================");
    }

    /**
     * Create an on-demand backup snapshot
     * @param args.backup_name - Name for the backup (optional, auto-generated if not provided)
     */
    @action("create-snapshot")
    createSnapshot(args?: any): void {
        if (!this.state.table_name) {
            throw new Error("Table not created yet");
        }

        const backupName = args?.backup_name || args?.snapshot_id || 
            `${this.state.table_name}-backup-${Date.now()}`;

        cli.output(`Creating backup '${backupName}' for table '${this.state.table_name}'...`);

        const response = this.makeDynamoDBRequest("CreateBackup", {
            TableName: this.state.table_name,
            BackupName: backupName
        });

        if (response.BackupDetails) {
            const details = response.BackupDetails;
            cli.output("");
            cli.output("✅ Backup created successfully!");
            cli.output(`   Name: ${details.BackupName}`);
            cli.output(`   ARN: ${details.BackupArn}`);
            cli.output(`   Status: ${details.BackupStatus}`);
            cli.output(`   Created: ${details.BackupCreationDateTime}`);
            
            // Extract backup ID from ARN for easier reference
            const backupId = details.BackupArn.split('/').pop();
            cli.output(`   Backup ID: ${backupId}`);
            cli.output("");
            cli.output("💡 Use this ARN or ID with 'restore' action to restore from this backup");
        }
    }

    /**
     * List available on-demand backups
     * @param args.limit - Maximum number of backups to list (default: 20)
     * @param args.status - Filter by status: CREATING, AVAILABLE, DELETED (optional)
     */
    @action("list-snapshots")
    listSnapshots(args?: any): void {
        if (!this.state.table_name) {
            throw new Error("Table not created yet");
        }

        const limit = parseInt(args?.limit || "20", 10);
        const status = args?.status;

        const params: any = {
            TableName: this.state.table_name,
            Limit: limit
        };

        if (status) {
            params.BackupType = status === 'SYSTEM' ? 'SYSTEM' : 
                               status === 'AWS_BACKUP' ? 'AWS_BACKUP' : 'USER';
        }

        cli.output("==================================================");
        cli.output(`Backups for table: ${this.state.table_name}`);
        cli.output("==================================================");

        const response = this.makeDynamoDBRequest("ListBackups", params);

        if (response.BackupSummaries && response.BackupSummaries.length > 0) {
            cli.output(`Total backups found: ${response.BackupSummaries.length}`);
            cli.output("");

            for (let i = 0; i < response.BackupSummaries.length; i++) {
                const backup = response.BackupSummaries[i];
                const backupId = backup.BackupArn.split('/').pop();
                
                cli.output(`📦 Backup #${i + 1}`);
                cli.output(`   Name: ${backup.BackupName}`);
                cli.output(`   ID: ${backupId}`);
                cli.output(`   ARN: ${backup.BackupArn}`);
                cli.output(`   Status: ${backup.BackupStatus}`);
                cli.output(`   Type: ${backup.BackupType || 'USER'}`);
                cli.output(`   Created: ${backup.BackupCreationDateTime}`);
                if (backup.BackupExpiryDateTime) {
                    cli.output(`   Expires: ${backup.BackupExpiryDateTime}`);
                }
                if (backup.BackupSizeBytes) {
                    const sizeMB = (backup.BackupSizeBytes / (1024 * 1024)).toFixed(2);
                    cli.output(`   Size: ${sizeMB} MB`);
                }
                cli.output("");
            }

            if (response.LastEvaluatedBackupArn) {
                cli.output("📝 More backups available. Increase limit to see more.");
            }
        } else {
            cli.output("No backups found for this table.");
            cli.output("");
            cli.output("💡 Create a backup with: monk do <namespace>/<table>/create-snapshot");
        }

        cli.output("==================================================");
    }

    /**
     * Get detailed information about a specific backup
     * @param args.backup_arn - Full ARN of the backup
     * @param args.snapshot_id - Backup ID (alternative to full ARN)
     */
    @action("describe-snapshot")
    describeSnapshot(args?: any): void {
        const backupArn = args?.backup_arn || args?.snapshot_id;
        if (!backupArn) {
            throw new Error("backup_arn or snapshot_id is required");
        }

        // If just an ID is provided, construct the ARN
        let fullArn = backupArn;
        if (!backupArn.startsWith('arn:')) {
            if (!this.state.table_arn) {
                throw new Error("Cannot construct backup ARN without table ARN. Please provide full backup_arn.");
            }
            // Extract account and region from table ARN
            const arnParts = this.state.table_arn.split(':');
            const region = arnParts[3];
            const account = arnParts[4];
            fullArn = `arn:aws:dynamodb:${region}:${account}:table/${this.state.table_name}/backup/${backupArn}`;
        }

        const response = this.makeDynamoDBRequest("DescribeBackup", {
            BackupArn: fullArn
        });

        if (response.BackupDescription) {
            const desc = response.BackupDescription;
            const details = desc.BackupDetails;
            const sourceTable = desc.SourceTableDetails;
            const sourceFeatures = desc.SourceTableFeatureDetails;

            cli.output("==================================================");
            cli.output("Backup Details");
            cli.output("==================================================");
            
            if (details) {
                cli.output(`Name: ${details.BackupName}`);
                cli.output(`ARN: ${details.BackupArn}`);
                cli.output(`Status: ${details.BackupStatus}`);
                cli.output(`Type: ${details.BackupType || 'USER'}`);
                cli.output(`Created: ${details.BackupCreationDateTime}`);
                if (details.BackupExpiryDateTime) {
                    cli.output(`Expires: ${details.BackupExpiryDateTime}`);
                }
                if (details.BackupSizeBytes) {
                    const sizeMB = (details.BackupSizeBytes / (1024 * 1024)).toFixed(2);
                    cli.output(`Size: ${sizeMB} MB`);
                }
            }

            if (sourceTable) {
                cli.output("");
                cli.output("📋 Source Table Info:");
                cli.output(`   Table Name: ${sourceTable.TableName}`);
                cli.output(`   Table ARN: ${sourceTable.TableArn}`);
                cli.output(`   Item Count: ${sourceTable.ItemCount || 'N/A'}`);
                cli.output(`   Billing Mode: ${sourceTable.BillingMode || 'PROVISIONED'}`);
                if (sourceTable.ProvisionedThroughput) {
                    cli.output(`   Read Capacity: ${sourceTable.ProvisionedThroughput.ReadCapacityUnits}`);
                    cli.output(`   Write Capacity: ${sourceTable.ProvisionedThroughput.WriteCapacityUnits}`);
                }
            }

            if (sourceFeatures) {
                cli.output("");
                cli.output("📋 Source Table Features:");
                if (sourceFeatures.GlobalSecondaryIndexes) {
                    cli.output(`   GSI Count: ${sourceFeatures.GlobalSecondaryIndexes.length}`);
                }
                if (sourceFeatures.LocalSecondaryIndexes) {
                    cli.output(`   LSI Count: ${sourceFeatures.LocalSecondaryIndexes.length}`);
                }
                if (sourceFeatures.StreamDescription) {
                    cli.output(`   Streams: Enabled`);
                }
                if (sourceFeatures.SSEDescription) {
                    cli.output(`   Encryption: ${sourceFeatures.SSEDescription.SSEType || 'Enabled'}`);
                }
            }

            cli.output("==================================================");
        }
    }

    /**
     * Delete an on-demand backup
     * @param args.backup_arn - Full ARN of the backup to delete
     * @param args.snapshot_id - Backup ID (alternative to full ARN)
     */
    @action("delete-snapshot")
    deleteSnapshot(args?: any): void {
        const backupArn = args?.backup_arn || args?.snapshot_id;
        if (!backupArn) {
            throw new Error("backup_arn or snapshot_id is required");
        }

        // If just an ID is provided, construct the ARN
        let fullArn = backupArn;
        if (!backupArn.startsWith('arn:')) {
            if (!this.state.table_arn) {
                throw new Error("Cannot construct backup ARN without table ARN. Please provide full backup_arn.");
            }
            const arnParts = this.state.table_arn.split(':');
            const region = arnParts[3];
            const account = arnParts[4];
            fullArn = `arn:aws:dynamodb:${region}:${account}:table/${this.state.table_name}/backup/${backupArn}`;
        }

        cli.output(`Deleting backup: ${fullArn}...`);

        const response = this.makeDynamoDBRequest("DeleteBackup", {
            BackupArn: fullArn
        });

        if (response.BackupDescription) {
            const details = response.BackupDescription.BackupDetails;
            cli.output("");
            cli.output("✅ Backup deletion initiated!");
            cli.output(`   Name: ${details.BackupName}`);
            cli.output(`   Status: ${details.BackupStatus}`);
        }
    }

    /**
     * Restore table from backup or point-in-time
     * @param args.backup_arn - Full ARN of backup to restore from (for on-demand backup restore)
     * @param args.snapshot_id - Backup ID (alternative to backup_arn)
     * @param args.target_table - Name for the restored table (required)
     * @param args.restore_timestamp - ISO timestamp for PITR restore (alternative to backup restore)
     * @param args.use_latest - Set to "true" to restore to latest restorable time (for PITR)
     */
    @action("restore")
    restore(args?: any): void {
        if (!this.state.table_name) {
            throw new Error("Table not created yet");
        }

        const targetTable = args?.target_table || args?.target_id;
        if (!targetTable) {
            throw new Error("target_table is required - restored data goes to a NEW table");
        }

        const backupArn = args?.backup_arn || args?.snapshot_id;
        const restoreTimestamp = args?.restore_timestamp;
        const useLatest = args?.use_latest === 'true' || args?.use_latest === true;

        if (!backupArn && !restoreTimestamp && !useLatest) {
            throw new Error("Either backup_arn/snapshot_id, restore_timestamp, or use_latest=true is required");
        }

        // Point-in-time restore
        if (restoreTimestamp || useLatest) {
            cli.output(`Initiating point-in-time restore to new table '${targetTable}'...`);
            
            const params: any = {
                SourceTableName: this.state.table_name,
                TargetTableName: targetTable
            };

            if (useLatest) {
                params.UseLatestRestorableTime = true;
                cli.output("Using latest restorable time...");
            } else {
                // Parse timestamp - support both ISO string and Unix timestamp
                let restoreTime: string;
                if (/^\d+$/.test(restoreTimestamp)) {
                    // Unix timestamp in seconds
                    restoreTime = new Date(parseInt(restoreTimestamp, 10) * 1000).toISOString();
                } else {
                    restoreTime = restoreTimestamp;
                }
                params.RestoreDateTime = restoreTime;
                cli.output(`Restoring to: ${restoreTime}`);
            }

            const response = this.makeDynamoDBRequest("RestoreTableToPointInTime", params);

            if (response.TableDescription) {
                cli.output("");
                cli.output("✅ Point-in-time restore initiated!");
                cli.output(`   Target Table: ${response.TableDescription.TableName}`);
                cli.output(`   Status: ${response.TableDescription.TableStatus}`);
                cli.output(`   ARN: ${response.TableDescription.TableArn}`);
                cli.output("");
                cli.output("💡 Use 'get-restore-status' action to monitor progress:");
                cli.output(`   monk do <namespace>/<entity>/get-restore-status target_table="${targetTable}"`);
            }
        } 
        // On-demand backup restore
        else {
            // Construct full ARN if needed
            let fullArn = backupArn;
            if (!backupArn.startsWith('arn:')) {
                if (!this.state.table_arn) {
                    throw new Error("Cannot construct backup ARN without table ARN. Please provide full backup_arn.");
                }
                const arnParts = this.state.table_arn.split(':');
                const region = arnParts[3];
                const account = arnParts[4];
                fullArn = `arn:aws:dynamodb:${region}:${account}:table/${this.state.table_name}/backup/${backupArn}`;
            }

            cli.output(`Restoring from backup to new table '${targetTable}'...`);
            cli.output(`Backup ARN: ${fullArn}`);

            const response = this.makeDynamoDBRequest("RestoreTableFromBackup", {
                BackupArn: fullArn,
                TargetTableName: targetTable
            });

            if (response.TableDescription) {
                cli.output("");
                cli.output("✅ Restore from backup initiated!");
                cli.output(`   Target Table: ${response.TableDescription.TableName}`);
                cli.output(`   Status: ${response.TableDescription.TableStatus}`);
                cli.output(`   ARN: ${response.TableDescription.TableArn}`);
                cli.output("");
                cli.output("💡 Use 'get-restore-status' action to monitor progress:");
                cli.output(`   monk do <namespace>/<entity>/get-restore-status target_table="${targetTable}"`);
            }
        }
    }

    /**
     * Check the status of a restored table
     * @param args.target_table - Name of the restored table to check
     */
    @action("get-restore-status")
    getRestoreStatus(args?: any): void {
        const targetTable = args?.target_table || args?.target_id;
        if (!targetTable) {
            throw new Error("target_table is required");
        }

        cli.output(`Checking restore status for table: ${targetTable}`);
        cli.output("");

        try {
            const response = this.makeDynamoDBRequest("DescribeTable", {
                TableName: targetTable
            });

            if (response.Table) {
                const table = response.Table;
                cli.output("==================================================");
                cli.output("Restore Status");
                cli.output("==================================================");
                cli.output(`Table Name: ${table.TableName}`);
                cli.output(`Status: ${table.TableStatus}`);
                cli.output(`ARN: ${table.TableArn}`);
                
                if (table.RestoreSummary) {
                    const restore = table.RestoreSummary;
                    cli.output("");
                    cli.output("📋 Restore Details:");
                    if (restore.SourceBackupArn) {
                        cli.output(`   Source Backup: ${restore.SourceBackupArn}`);
                    }
                    if (restore.SourceTableArn) {
                        cli.output(`   Source Table: ${restore.SourceTableArn}`);
                    }
                    cli.output(`   Restore Time: ${restore.RestoreDateTime}`);
                    cli.output(`   In Progress: ${restore.RestoreInProgress ? '🔄 Yes' : '✅ Completed'}`);
                }

                if (table.TableStatus === 'ACTIVE') {
                    cli.output("");
                    cli.output("✅ Table is ACTIVE and ready for use!");
                } else if (table.TableStatus === 'CREATING') {
                    cli.output("");
                    cli.output("🔄 Restore is still in progress. Check again in a few minutes.");
                }

                cli.output("==================================================");
            }
        } catch (error) {
            if (error instanceof Error && error.message.includes("ResourceNotFoundException")) {
                cli.output(`❌ Table '${targetTable}' not found.`);
                cli.output("   The restore may not have started yet or the table name is incorrect.");
            } else {
                throw error;
            }
        }
    }

    // ==================== END BACKUP ACTIONS ====================

    private updatePointInTimeRecovery(): void {
        if (!this.state.table_name) {
            return;
        }

        const want = this.definition.point_in_time_recovery_enabled === true;
        try {
            const current = this.makeDynamoDBRequest("DescribeContinuousBackups", { TableName: this.state.table_name });
            const status = current?.ContinuousBackupsDescription?.PointInTimeRecoveryDescription?.PointInTimeRecoveryStatus ?? "DISABLED";
            this.state.point_in_time_recovery_status = status;
            if ((status === "ENABLED") === want) return;

            const res = this.makeDynamoDBRequest("UpdateContinuousBackups", {
                TableName: this.state.table_name,
                PointInTimeRecoverySpecification: { PointInTimeRecoveryEnabled: want }
            });
            this.state.point_in_time_recovery_status =
                res?.ContinuousBackupsDescription?.PointInTimeRecoveryDescription?.PointInTimeRecoveryStatus ?? (want ? "ENABLED" : "DISABLED");
            cli.output(`point-in-time recovery on ${this.state.table_name} ${want ? "enabled" : "disabled"}`);
        } catch (error) {
            // Continuous backups are still being set up on a new table: a later readiness check or update changes it.
            if ((error as any)?.code !== "ContinuousBackupsUnavailableException") throw error;
            cli.output(`point-in-time recovery on ${this.state.table_name} not changed yet: continuous backups are still being enabled`);
        }
    }

    /** Whether the point-in-time recovery last seen on the table is what the definition asks for. */
    private pointInTimeRecoveryInSync(): boolean {
        const want = this.definition.point_in_time_recovery_enabled;
        if (want === undefined) return true;
        return this.state.point_in_time_recovery_status === (want ? "ENABLED" : "DISABLED");
    }

    /**
     * Whether the TTL last seen on the table is what the definition asks
     * for, so readiness checks don't describe it again.
     */
    private timeToLiveInSync(): boolean {
        const want = this.definition.time_to_live;
        if (!want?.attribute_name) return true;
        const enabled = want.enabled !== false;
        const status = this.state.ttl_status;
        if (!enabled) return status === "DISABLED" || status === "DISABLING";
        return (status === "ENABLED" || status === "ENABLING") && this.state.ttl_attribute_name === want.attribute_name;
    }

    private describeTimeToLive(): { status: string; attribute?: string } {
        const res = this.makeDynamoDBRequest("DescribeTimeToLive", { TableName: this.state.table_name });
        const d = res?.TimeToLiveDescription ?? {};
        const out = { status: d.TimeToLiveStatus ?? "DISABLED", attribute: d.AttributeName };
        this.state.ttl_status = out.status;
        this.state.ttl_attribute_name = out.attribute;
        return out;
    }

    /**
     * Brings the table's Time to Live to what the definition asks for.
     * DynamoDB refuses a change within about an hour of the last one, and
     * refuses enabling what is enabled (or disabling what is disabled) with
     * a ValidationException; neither fails the step: the change is reported
     * and tried again by a later readiness check or update.
     */
    private reconcileTimeToLive(): void {
        const want = this.definition.time_to_live;
        if (!want?.attribute_name || !this.state.table_name) return;
        const enabled = want.enabled !== false;
        const live = this.describeTimeToLive();
        let spec: { Enabled: boolean; AttributeName: string } | undefined;
        if (enabled) {
            if ((live.status === "ENABLED" || live.status === "ENABLING") && live.attribute === want.attribute_name) return;
            if (live.status === "ENABLING" || live.status === "DISABLING") {
                cli.output(`Time to Live on ${this.state.table_name} is ${live.status}; it is changed once that is done`);
                return;
            }
            // A different attribute: TTL must be disabled first, and enabled again later.
            spec = live.status === "ENABLED" && live.attribute
                ? { Enabled: false, AttributeName: live.attribute }
                : { Enabled: true, AttributeName: want.attribute_name };
        } else {
            if (live.status === "DISABLED" || live.status === "DISABLING") return;
            if (live.status === "ENABLING") {
                cli.output(`Time to Live on ${this.state.table_name} is ENABLING; it is disabled once that is done`);
                return;
            }
            spec = { Enabled: false, AttributeName: live.attribute ?? want.attribute_name };
        }
        try {
            const res = this.makeDynamoDBRequest("UpdateTimeToLive", {
                TableName: this.state.table_name,
                TimeToLiveSpecification: spec,
            });
            const applied = res?.TimeToLiveSpecification ?? spec;
            this.state.ttl_status = applied.Enabled ? "ENABLING" : "DISABLING";
            this.state.ttl_attribute_name = applied.AttributeName;
            cli.output(`Time to Live on ${this.state.table_name}: ${applied.Enabled ? "enabling" : "disabling"} on ${applied.AttributeName}`);
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            if (message.indexOf("ValidationException") < 0 && message.indexOf("ResourceInUseException") < 0) throw error;
            // Refused for now: changed too recently, already in that state, or the table is busy.
            cli.output(`Time to Live on ${this.state.table_name} not changed yet: ${message}`);
            this.describeTimeToLive();
        }
    }

    private updateTags(): void {
        if (!this.state.table_arn) {
            return;
        }

        // Get current tags
        const currentTags = this.listTags();
        const newTags = this.wantedTags();

        // Without tags in the definition, tags set outside Monk are kept:
        // only the owner tag is made sure of.
        if (!this.definition.tags) {
            if (currentTags[OWNER_TAG] !== this.path) {
                this.makeDynamoDBRequest("TagResource", {
                    ResourceArn: this.state.table_arn,
                    Tags: convertTagsToArray({ [OWNER_TAG]: this.path })
                });
            }
            return;
        }

        // Find tags to remove
        const tagsToRemove = Object.keys(currentTags).filter(key => !(key in newTags));
        if (tagsToRemove.length > 0) {
            this.makeDynamoDBRequest("UntagResource", {
                ResourceArn: this.state.table_arn,
                TagKeys: tagsToRemove
            });
        }

        // Find tags to add or update
        const tagsToSet = convertTagsToArray(newTags);
        if (tagsToSet && tagsToSet.length > 0) {
            this.makeDynamoDBRequest("TagResource", {
                ResourceArn: this.state.table_arn,
                Tags: tagsToSet
            });
        }
    }

    // ==================== COST ESTIMATION ====================

    /**
     * Region to location name mapping for AWS Price List API
     */
    private getRegionToLocationMap(): Record<string, string> {
        return {
            'us-east-1': 'US East (N. Virginia)',
            'us-east-2': 'US East (Ohio)',
            'us-west-1': 'US West (N. California)',
            'us-west-2': 'US West (Oregon)',
            'af-south-1': 'Africa (Cape Town)',
            'ap-east-1': 'Asia Pacific (Hong Kong)',
            'ap-south-1': 'Asia Pacific (Mumbai)',
            'ap-south-2': 'Asia Pacific (Hyderabad)',
            'ap-southeast-1': 'Asia Pacific (Singapore)',
            'ap-southeast-2': 'Asia Pacific (Sydney)',
            'ap-southeast-3': 'Asia Pacific (Jakarta)',
            'ap-southeast-4': 'Asia Pacific (Melbourne)',
            'ap-northeast-1': 'Asia Pacific (Tokyo)',
            'ap-northeast-2': 'Asia Pacific (Seoul)',
            'ap-northeast-3': 'Asia Pacific (Osaka)',
            'ca-central-1': 'Canada (Central)',
            'eu-central-1': 'EU (Frankfurt)',
            'eu-central-2': 'EU (Zurich)',
            'eu-west-1': 'EU (Ireland)',
            'eu-west-2': 'EU (London)',
            'eu-west-3': 'EU (Paris)',
            'eu-south-1': 'EU (Milan)',
            'eu-south-2': 'EU (Spain)',
            'eu-north-1': 'EU (Stockholm)',
            'il-central-1': 'Israel (Tel Aviv)',
            'me-south-1': 'Middle East (Bahrain)',
            'me-central-1': 'Middle East (UAE)',
            'sa-east-1': 'South America (Sao Paulo)'
        };
    }

    /**
     * Fetch DynamoDB list prices for the table's region from the AWS Price
     * List API. On-demand and provisioned prices share a product group
     * (DDB-ReadUnits, DDB-WriteUnits), and standard storage is listed with
     * IA and PITR storage, so each price is picked by its usage type, and
     * within it the tier past the free tier (the highest price).
     */
    private fetchDynamoDBPricing(): {
        readCapacityUnit: number;
        writeCapacityUnit: number;
        onDemandReadUnit: number;
        onDemandWriteUnit: number;
        storagePerGBMonth: number;
    } {
        const location = this.getRegionToLocationMap()[this.region];
        if (!location) {
            throw new Error(`Unsupported region for DynamoDB pricing: ${this.region}`);
        }

        const reads = this.getPriceListProducts(location, "group", "DDB-ReadUnits");
        const writes = this.getPriceListProducts(location, "group", "DDB-WriteUnits");
        const storage = this.getPriceListProducts(location, "productFamily", "Database Storage");

        const onDemandReadUnit = priceForUsage(reads, "ReadRequestUnits");
        const onDemandWriteUnit = priceForUsage(writes, "WriteRequestUnits");
        const readCapacityUnit = priceForUsage(reads, "ReadCapacityUnit-Hrs");
        const writeCapacityUnit = priceForUsage(writes, "WriteCapacityUnit-Hrs");
        const storagePerGBMonth = priceForUsage(storage, "TimedStorage-ByteHrs");

        const missing: string[] = [];
        if (onDemandReadUnit <= 0) missing.push("on-demand read");
        if (onDemandWriteUnit <= 0) missing.push("on-demand write");
        if (readCapacityUnit <= 0) missing.push("provisioned read capacity");
        if (writeCapacityUnit <= 0) missing.push("provisioned write capacity");
        if (storagePerGBMonth <= 0) missing.push("storage");
        if (missing.length > 0) {
            throw new Error(`Could not retrieve DynamoDB pricing for ${location} from AWS Price List API: missing rates for ${missing.join(", ")}`);
        }

        return { readCapacityUnit, writeCapacityUnit, onDemandReadUnit, onDemandWriteUnit, storagePerGBMonth };
    }

    /**
     * The body of a read-only AWS request (Price List, CloudWatch) that
     * send makes, once it answers 200 with a body valid accepts. Failures
     * are retried as for a GET: these requests change nothing.
     */
    private readAws(what: string, url: string, send: () => any, valid: (body: string) => boolean): string {
        const fail = (kind: string, status: number, body: string, headers: Record<string, string>, message: string): Error => {
            const err: any = new Error(`${what} failed: ${message}`);
            err.kind = kind;
            err.status = status;
            err.method = "GET";
            err.url = url;
            err.body = body;
            err.headers = headers;
            return err;
        };
        return retry(() => {
            let response: any;
            try {
                response = send();
            } catch (error) {
                throw fail("transport", 0, "", {}, error instanceof Error ? error.message : String(error));
            }
            if (!response || !response.statusCode) {
                throw fail("transport", 0, "", {}, `no response${response?.error ? `: ${response.error}` : ""}`);
            }
            const body = String(response.body ?? "");
            if (response.statusCode !== 200) {
                throw fail("status", response.statusCode, body, response.headers ?? {}, `${response.statusCode} ${body}`);
            }
            if (!valid(body)) {
                throw fail("malformed", response.statusCode, body, response.headers ?? {}, "unexpected response");
            }
            return body;
        }, { when: (e) => isRetryable(e, "GET"), what, budgetMs: 30000 });
    }

    /** The Price List API's DynamoDB products in location whose field is value, every page of them. */
    private getPriceListProducts(location: string, field: string, value: string): any[] {
        const pricingRegion = "us-east-1";
        const url = `https://api.pricing.${pricingRegion}.amazonaws.com/`;
        const products: any[] = [];
        let next: string | undefined;
        do {
            const body = JSON.stringify({
                ServiceCode: "AmazonDynamoDB",
                Filters: [
                    { Type: "TERM_MATCH", Field: "location", Value: location },
                    { Type: "TERM_MATCH", Field: field, Value: value },
                ],
                MaxResults: 100,
                ...(next ? { NextToken: next } : {}),
            });
            const data = JSON.parse(this.readAws(`AWS Pricing API GetProducts for DynamoDB ${value}`, url, () => aws.post(url, {
                service: "pricing",
                region: pricingRegion,
                headers: {
                    "Content-Type": "application/x-amz-json-1.1",
                    "X-Amz-Target": "AWSPriceListService.GetProducts",
                },
                body,
            }), (text) => {
                try {
                    return Array.isArray(JSON.parse(text).PriceList);
                } catch (_e) {
                    return false;
                }
            }));
            for (const item of data.PriceList ?? []) {
                products.push(typeof item === "string" ? JSON.parse(item) : item);
            }
            next = data.NextToken;
        } while (next);
        return products;
    }

    /**
     * Get CloudWatch metrics for DynamoDB table
     */
    private getCloudWatchDynamoDBMetrics(): {
        consumedReadCapacity: number;
        consumedWriteCapacity: number;
    } | null {
        // self, not this, in arrow functions here: on the Goja in Monk 4.0.3 a
        // method like this one hands its catch this instead of the error.
        const self = this;
        try {
            const endTime = new Date().toISOString();
            const startTime = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
            const period = 2592000; // 30 days in seconds

            const getMetric = (metricName: string): number => {
                // Build query string manually (URLSearchParams not available in MonkEC)
                const queryParams = [
                    'Action=GetMetricStatistics',
                    'Version=2010-08-01',
                    'Namespace=AWS%2FDynamoDB',
                    `MetricName=${encodeURIComponent(metricName)}`,
                    `StartTime=${encodeURIComponent(startTime)}`,
                    `EndTime=${encodeURIComponent(endTime)}`,
                    `Period=${period.toString()}`,
                    'Statistics.member.1=Sum',
                    'Dimensions.member.1.Name=TableName',
                    `Dimensions.member.1.Value=${encodeURIComponent(self.state.table_name!)}`
                ];

                const url = `https://monitoring.${self.region}.amazonaws.com/?${queryParams.join('&')}`;
                const body = self.readAws(`CloudWatch ${metricName} of ${self.state.table_name}`, url, () => aws.get(url, {
                    service: 'monitoring',
                    region: self.region
                }), (text) => text.indexOf("</GetMetricStatisticsResponse>") >= 0);
                // No datapoints: nothing was consumed.
                const sumMatch = body.match(/<Sum>([\d.]+)<\/Sum>/);
                return sumMatch ? parseFloat(sumMatch[1]) : 0;
            };

            return {
                consumedReadCapacity: getMetric('ConsumedReadCapacityUnits'),
                consumedWriteCapacity: getMetric('ConsumedWriteCapacityUnits')
            };
        } catch (error) {
            return null;
        }
    }

    /**
     * Get detailed cost estimate for the DynamoDB table
     */
    @action("get-cost-estimate")
    getCostEstimate(): void {
        if (!this.state.table_name) {
            throw new Error("Table not created yet");
        }
        if (this.state.existing) {
            cli.output(`DynamoDB table ${this.state.table_name} was adopted (adopt: true): someone else made it and pays for it, so this entity's cost is $0.00 per month`);
            return;
        }

        cli.output(`\n💰 Cost Estimate for DynamoDB Table: ${this.state.table_name}`);
        cli.output(`${'='.repeat(60)}`);

        // Get current table details
        const tableInfo = this.getTableInfo(this.state.table_name);
        if (!tableInfo) {
            throw new Error(`Table ${this.state.table_name} not found`);
        }

        const billingMode = tableInfo.BillingModeSummary?.BillingMode || 'PROVISIONED';
        const tableClass = tableInfo.TableClassSummary?.TableClass || 'STANDARD';
        const tableSizeBytes = tableInfo.TableSizeBytes || 0;
        const tableSizeGB = tableSizeBytes / (1024 * 1024 * 1024);
        const itemCount = tableInfo.ItemCount || 0;

        cli.output(`\n📊 Table Configuration:`);
        cli.output(`   Table Name: ${this.state.table_name}`);
        cli.output(`   Billing Mode: ${billingMode}`);
        cli.output(`   Table Class: ${tableClass}`);
        cli.output(`   Item Count: ${itemCount}`);
        cli.output(`   Table Size: ${tableSizeGB.toFixed(4)} GB (${tableSizeBytes} bytes)`);
        cli.output(`   Region: ${this.region}`);

        // GSI info
        const gsiCount = tableInfo.GlobalSecondaryIndexes?.length || 0;
        if (gsiCount > 0) {
            cli.output(`   Global Secondary Indexes: ${gsiCount}`);
        }

        // Get pricing
        const pricing = this.fetchDynamoDBPricing();

        let totalMonthlyCost = 0;

        // Storage cost
        const storageCost = tableSizeGB * pricing.storagePerGBMonth;
        totalMonthlyCost += storageCost;

        cli.output(`\n💾 Storage Costs:`);
        cli.output(`   Table Size: ${tableSizeGB.toFixed(4)} GB`);
        cli.output(`   Rate: $${pricing.storagePerGBMonth.toFixed(3)}/GB/month`);
        cli.output(`   Monthly Cost: $${storageCost.toFixed(4)}`);

        if (billingMode === 'PAY_PER_REQUEST') {
            // On-demand mode - use CloudWatch metrics for actual usage
            const metrics = this.getCloudWatchDynamoDBMetrics();

            cli.output(`\n📈 On-Demand Capacity (Pay-per-Request):`);
            if (metrics) {
                const readCost = metrics.consumedReadCapacity * pricing.onDemandReadUnit;
                const writeCost = metrics.consumedWriteCapacity * pricing.onDemandWriteUnit;
                totalMonthlyCost += readCost + writeCost;

                cli.output(`   Read Request Units (30d): ${metrics.consumedReadCapacity.toFixed(0)}`);
                cli.output(`   Write Request Units (30d): ${metrics.consumedWriteCapacity.toFixed(0)}`);
                cli.output(`   Read Cost: $${readCost.toFixed(4)}`);
                cli.output(`   Write Cost: $${writeCost.toFixed(4)}`);
            } else {
                cli.output(`   ⚠️ CloudWatch metrics unavailable - capacity costs not included`);
            }
        } else {
            // Provisioned mode
            const readCapacity = tableInfo.ProvisionedThroughput?.ReadCapacityUnits || 0;
            const writeCapacity = tableInfo.ProvisionedThroughput?.WriteCapacityUnits || 0;

            const readCost = readCapacity * pricing.readCapacityUnit * 730;
            const writeCost = writeCapacity * pricing.writeCapacityUnit * 730;
            totalMonthlyCost += readCost + writeCost;

            cli.output(`\n📈 Provisioned Capacity:`);
            cli.output(`   Read Capacity Units: ${readCapacity}`);
            cli.output(`   Write Capacity Units: ${writeCapacity}`);
            cli.output(`   Read Cost: $${readCost.toFixed(2)}/month`);
            cli.output(`   Write Cost: $${writeCost.toFixed(2)}/month`);
        }

        // GSI costs
        if (gsiCount > 0) {
            let gsiStorageCost = 0;
            let gsiCapacityCost = 0;

            cli.output(`\n📊 Global Secondary Indexes (${gsiCount}):`);
            for (const gsi of tableInfo.GlobalSecondaryIndexes) {
                const gsiSizeBytes = gsi.IndexSizeBytes || 0;
                const gsiSizeGB = gsiSizeBytes / (1024 * 1024 * 1024);
                gsiStorageCost += gsiSizeGB * pricing.storagePerGBMonth;

                if (billingMode === 'PROVISIONED') {
                    const gsiReadCap = gsi.ProvisionedThroughput?.ReadCapacityUnits || 0;
                    const gsiWriteCap = gsi.ProvisionedThroughput?.WriteCapacityUnits || 0;
                    const gsiRead = gsiReadCap * pricing.readCapacityUnit * 730;
                    const gsiWrite = gsiWriteCap * pricing.writeCapacityUnit * 730;
                    gsiCapacityCost += gsiRead + gsiWrite;

                    cli.output(`   ${gsi.IndexName}: ${gsiSizeGB.toFixed(4)} GB, RCU: ${gsiReadCap}, WCU: ${gsiWriteCap}`);
                } else {
                    cli.output(`   ${gsi.IndexName}: ${gsiSizeGB.toFixed(4)} GB (on-demand)`);
                }
            }

            totalMonthlyCost += gsiStorageCost + gsiCapacityCost;
            cli.output(`   GSI Storage Cost: $${gsiStorageCost.toFixed(4)}`);
            if (gsiCapacityCost > 0) {
                cli.output(`   GSI Capacity Cost: $${gsiCapacityCost.toFixed(2)}`);
            }
        }

        cli.output(`\n${'='.repeat(60)}`);
        cli.output(`💰 ESTIMATED MONTHLY COST: $${totalMonthlyCost.toFixed(2)}`);
        cli.output(`${'='.repeat(60)}`);

        cli.output(`\n📝 Notes:`);
        cli.output(`   - Pricing from AWS Price List API`);
        cli.output(`   - ${billingMode === 'PAY_PER_REQUEST' ? 'On-demand costs based on CloudWatch metrics (last 30 days)' : 'Provisioned capacity costs based on current settings'}`);
        cli.output(`   - Does not include: Reserved capacity discounts, DAX, DynamoDB Streams, backups, data transfer`);
    }

    /**
     * Returns cost information in standardized format for Monk's billing system.
     */
    @action("costs")
    costs(): void {
        if (!this.state.table_name || this.state.existing) {
            const result = {
                type: "aws-dynamodb-table",
                costs: { month: { amount: "0", currency: "USD" } }
            };
            cli.output(JSON.stringify(result));
            return;
        }

        try {
            const tableInfo = this.getTableInfo(this.state.table_name);
            if (!tableInfo) {
                const result = {
                    type: "aws-dynamodb-table",
                    costs: { month: { amount: "0", currency: "USD" } }
                };
                cli.output(JSON.stringify(result));
                return;
            }

            const billingMode = tableInfo.BillingModeSummary?.BillingMode || 'PROVISIONED';
            const tableSizeGB = (tableInfo.TableSizeBytes || 0) / (1024 * 1024 * 1024);
            const pricing = this.fetchDynamoDBPricing();

            let totalMonthlyCost = 0;

            // Storage cost
            totalMonthlyCost += tableSizeGB * pricing.storagePerGBMonth;

            if (billingMode === 'PAY_PER_REQUEST') {
                const metrics = this.getCloudWatchDynamoDBMetrics();
                if (metrics) {
                    totalMonthlyCost += metrics.consumedReadCapacity * pricing.onDemandReadUnit;
                    totalMonthlyCost += metrics.consumedWriteCapacity * pricing.onDemandWriteUnit;
                }
            } else {
                const readCap = tableInfo.ProvisionedThroughput?.ReadCapacityUnits || 0;
                const writeCap = tableInfo.ProvisionedThroughput?.WriteCapacityUnits || 0;
                totalMonthlyCost += readCap * pricing.readCapacityUnit * 730;
                totalMonthlyCost += writeCap * pricing.writeCapacityUnit * 730;
            }

            // GSI costs
            if (tableInfo.GlobalSecondaryIndexes) {
                for (const gsi of tableInfo.GlobalSecondaryIndexes) {
                    const gsiSizeGB = (gsi.IndexSizeBytes || 0) / (1024 * 1024 * 1024);
                    totalMonthlyCost += gsiSizeGB * pricing.storagePerGBMonth;

                    if (billingMode === 'PROVISIONED') {
                        totalMonthlyCost += (gsi.ProvisionedThroughput?.ReadCapacityUnits || 0) * pricing.readCapacityUnit * 730;
                        totalMonthlyCost += (gsi.ProvisionedThroughput?.WriteCapacityUnits || 0) * pricing.writeCapacityUnit * 730;
                    }
                }
            }

            const result = {
                type: "aws-dynamodb-table",
                costs: { month: { amount: totalMonthlyCost.toFixed(2), currency: "USD" } }
            };
            cli.output(JSON.stringify(result));
        } catch (error) {
            const result = {
                type: "aws-dynamodb-table",
                costs: { month: { amount: "0", currency: "USD", error: (error as Error).message } }
            };
            cli.output(JSON.stringify(result));
        }
    }
} 

/**
 * The price per unit of the products whose usage type is usage, region
 * prefix aside (USE1-, EUC1-, ...; us-east-1 has none): the highest of its
 * tiers, which is the one past the free tier. 0 when there is none.
 */
function priceForUsage(products: any[], usage: string): number {
    const pattern = new RegExp(`^(?:[A-Z]+[0-9]+-)?${usage}$`);
    let best = 0;
    for (const product of products) {
        if (!pattern.test(String(product?.product?.attributes?.usagetype ?? ""))) continue;
        for (const term of Object.values(product.terms?.OnDemand ?? {}) as any[]) {
            for (const dim of Object.values(term.priceDimensions ?? {}) as any[]) {
                const price = parseFloat(dim?.pricePerUnit?.USD ?? "0");
                if (price > best) best = price;
            }
        }
    }
    return best;
}
