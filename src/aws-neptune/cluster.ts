import {
    AWSNeptuneEntity,
    AWSNeptuneDefinition,
    AWSNeptuneState,
    OWNER_TAG,
    XmlNode,
    child,
    errorCode,
    isNotFound,
    listOf,
    listParams,
    sameSet,
    setParam,
    tagParams,
    textOf,
    textsOf,
} from "./neptune-base.ts";
import { action, Args } from "monkec/base";
import { ensureOwned, leaveAdopted, deleteIfExists, retry } from "monkec/resilience";
import cli from "cli";
import {
    ClusterStatus,
    CLUSTER_FAILED,
    SecurityGroup,
    validateClusterIdentifier,
    NEPTUNE_DEFAULT_PORT,
    NEPTUNE_ENGINE,
    createSecurityGroup,
    findSecurityGroupByName,
    deleteSecurityGroup,
    findVpcByName,
    getDefaultVpc,
} from "./common.ts";
import { clusterRates, neptuneMetric, ClusterRates } from "./pricing.ts";

/**
 * Definition interface for AWS Neptune Cluster entity.
 * Configures cluster properties including identifier, engine version, and networking.
 * @interface ClusterDefinition
 */
export interface ClusterDefinition extends AWSNeptuneDefinition {
    /** @description Unique identifier for the Neptune cluster (1-63 chars, starts with letter) */
    db_cluster_identifier: string;

    /** @description Neptune engine version (e.g., 1.4.8.0); the default version when left out */
    engine_version?: string;

    /** @description Port number for the cluster (default: 8182) */
    port?: number;

    /** @description DB subnet group name for VPC configuration; the default VPC's subnets when left out */
    db_subnet_group_name?: string;

    /** @description VPC security group IDs to associate with the cluster; when given, no security group is created */
    vpc_security_group_ids?: string[];

    /** @description DB cluster parameter group name */
    db_cluster_parameter_group_name?: string;

    /** @description Backup retention period in days (1-35) */
    backup_retention_period?: number;

    /** @description Preferred backup window (UTC, hh24:mi-hh24:mi) */
    preferred_backup_window?: string;

    /** @description Preferred maintenance window (UTC, ddd:hh24:mi-ddd:hh24:mi) */
    preferred_maintenance_window?: string;

    /** @description Enable storage encryption (set at creation) */
    storage_encrypted?: boolean;

    /** @description KMS key ID for encryption (set at creation) */
    kms_key_id?: string;

    /** @description Storage type: standard (pay per I/O) or iopt1 (I/O-Optimized, no I/O charges) */
    storage_type?: string;

    /** @description Enable IAM database authentication */
    iam_database_authentication_enabled?: boolean;

    /** @description Enable deletion protection (Monk turns it off when it deletes the cluster) */
    deletion_protection?: boolean;

    /** @description Skip the final snapshot on delete (default: true) */
    skip_final_snapshot?: boolean;

    /** @description Final snapshot identifier when skip_final_snapshot is false (default: <cluster>-final-<time>) */
    final_db_snapshot_identifier?: string;

    /** @description CloudWatch log exports to enable (audit, slowquery) */
    enable_cloudwatch_logs_exports?: string[];

    /** @description Neptune Serverless capacity range, in NCUs; for clusters with db.serverless instances */
    serverless_v2_scaling_configuration?: {
        /** @description Lowest capacity, in NCUs (from 1) */
        min_capacity: number;
        /** @description Highest capacity, in NCUs (up to 128) */
        max_capacity: number;
    };

    /** @description Resource tags for the cluster */
    tags?: Record<string, string>;

    /** @description Auto-create a security group for the cluster (default: true if no vpc_security_group_ids provided) */
    auto_create_security_group?: boolean;

    /** @description Name for the auto-created security group (default: neptune-<cluster>-sg) */
    security_group_name?: string;

    /** @description VPC ID for the auto-created security group (default: the subnet group's VPC, or the default VPC) */
    vpc_id?: string;

    /** @description VPC name (tag:Name) to look up VPC ID - alternative to vpc_id */
    vpc_name?: string;

    /** @description Use a cluster with this identifier that someone else made, as it is: Monk never modifies or deletes it. Without it, such a cluster is refused. Also lets the cluster use a security group named security_group_name that someone else made */
    adopt?: boolean;
}

/**
 * State interface for AWS Neptune Cluster entity.
 * Contains runtime information about the created cluster.
 * @interface ClusterState
 */
export interface ClusterState extends AWSNeptuneState {
    /** @description Full ARN of the cluster */
    db_cluster_arn?: string;

    /** @description Cluster identifier */
    db_cluster_identifier?: string;

    /** @description Current status of the cluster */
    status?: ClusterStatus;

    /** @description Cluster (writer) endpoint address */
    endpoint?: string;

    /** @description Reader endpoint address */
    reader_endpoint?: string;

    /** @description Cluster port */
    port?: number;

    /** @description Engine version */
    engine_version?: string;

    /** @description Whether storage is encrypted */
    storage_encrypted?: boolean;

    /** @description Storage type: standard or iopt1 (I/O-Optimized) */
    storage_type?: string;

    /** @description Cluster creation timestamp */
    cluster_create_time?: string;

    /** @description Hosted zone ID for the cluster endpoint */
    hosted_zone_id?: string;

    /** @description Resource ID */
    db_cluster_resource_id?: string;

    /** @description ID of the auto-created security group (if any) */
    created_security_group_id?: string;

    /** @description Whether the used security group pre-existed (it is then left in place on delete) */
    created_security_group_existing?: boolean;

    /** @description VPC ID where the cluster's security group is */
    vpc_id?: string;
}

/** A cluster as DescribeDBClusters reports it. */
interface ClusterInfo {
    arn?: string;
    id: string;
    status: string;
    engine?: string;
    engineVersion?: string;
    endpoint?: string;
    readerEndpoint?: string;
    port?: number;
    storageEncrypted: boolean;
    storageType?: string;
    createTime?: string;
    hostedZoneId?: string;
    resourceId?: string;
    deletionProtection: boolean;
    backupRetentionPeriod?: number;
    preferredBackupWindow?: string;
    preferredMaintenanceWindow?: string;
    iamAuth: boolean;
    parameterGroup?: string;
    subnetGroup?: string;
    securityGroupIds: string[];
    logExports: string[];
    serverless?: { min: number; max: number };
    members: { id: string; writer: boolean }[];
}


/**
 * @description AWS Neptune Cluster entity.
 * Creates and manages Amazon Neptune graph database clusters.
 * Neptune is a fully managed graph database service supporting Gremlin, openCypher and SPARQL queries.
 * A cluster holds the storage; add at least one `aws-neptune/instance` to query it.
 *
 * ## Secrets
 * - Reads: none (authenticated via AWS provider)
 * - Writes: none
 *
 * ## State Fields for Composition
 * - `state.db_cluster_arn` - Cluster ARN for IAM policies and cross-service references
 * - `state.db_cluster_identifier` - Cluster identifier for instance creation
 * - `state.endpoint` - Writer endpoint for graph queries
 * - `state.reader_endpoint` - Reader endpoint for read-only queries
 * - `state.port` - Connection port (default 8182)
 * - `state.created_security_group_id` - ID of auto-created security group (for use with neptune-access-list)
 * - `state.vpc_id` - VPC ID where the cluster's security group is
 *
 * ## Composing with Other Entities
 * Works with:
 * - `aws-neptune/instance` - Add instances to this cluster
 * - `aws-neptune/subnet-group` - VPC subnet configuration
 * - `aws-neptune/cluster-parameter-group` - Cluster parameter configuration
 * - `aws-neptune/neptune-access-list` - Manage security group rules for client access
 * - `aws-iam/iam-role` - Grant cluster access to Lambda or other services
 */
export class Cluster extends AWSNeptuneEntity<ClusterDefinition, ClusterState> {

    private parseCluster(n: XmlNode): ClusterInfo {
        const num = (tag: string) => {
            const v = textOf(n, tag);
            return v !== undefined && v !== "" ? Number(v) : undefined;
        };
        const sv2 = child(n, "ServerlessV2ScalingConfiguration");
        return {
            arn: textOf(n, "DBClusterArn"),
            id: textOf(n, "DBClusterIdentifier") ?? "",
            status: textOf(n, "Status") ?? "",
            engine: textOf(n, "Engine"),
            engineVersion: textOf(n, "EngineVersion"),
            endpoint: textOf(n, "Endpoint"),
            readerEndpoint: textOf(n, "ReaderEndpoint"),
            port: num("Port"),
            storageEncrypted: textOf(n, "StorageEncrypted") === "true",
            storageType: textOf(n, "StorageType"),
            createTime: textOf(n, "ClusterCreateTime"),
            hostedZoneId: textOf(n, "HostedZoneId"),
            resourceId: textOf(n, "DbClusterResourceId"),
            deletionProtection: textOf(n, "DeletionProtection") === "true",
            backupRetentionPeriod: num("BackupRetentionPeriod"),
            preferredBackupWindow: textOf(n, "PreferredBackupWindow"),
            preferredMaintenanceWindow: textOf(n, "PreferredMaintenanceWindow"),
            iamAuth: textOf(n, "IAMDatabaseAuthenticationEnabled") === "true",
            parameterGroup: textOf(n, "DBClusterParameterGroup"),
            subnetGroup: textOf(n, "DBSubnetGroup"),
            securityGroupIds: listOf(n, "VpcSecurityGroups").map((g) => textOf(g, "VpcSecurityGroupId") ?? ""),
            logExports: textsOf(n, "EnabledCloudwatchLogsExports"),
            serverless: sv2 ? { min: Number(textOf(sv2, "MinCapacity")), max: Number(textOf(sv2, "MaxCapacity")) } : undefined,
            members: listOf(n, "DBClusterMembers").map((m) => ({
                id: textOf(m, "DBInstanceIdentifier") ?? "",
                writer: textOf(m, "IsClusterWriter") === "true",
            })),
        };
    }


    // Clusters take 5-15 minutes to create.
    static readonly readiness = { period: 20, initialDelay: 30, attempts: 60 };
    // Deleting takes minutes, and waits for the cluster's instances to go.
    static readonly deletion = { period: 20, attempts: 90 };

    /** update() reconciles the cluster with AWS, so it runs every time. */
    protected override isIdempotentUpdateEnabled(): boolean {
        return false;
    }

    private validateDefinition(): void {
        if (!validateClusterIdentifier(this.definition.db_cluster_identifier)) {
            throw new Error(
                `Invalid cluster identifier: ${this.definition.db_cluster_identifier}. ` +
                `Must be 1-63 characters, start with a letter, contain only letters, numbers, and hyphens.`
            );
        }
    }

    override create(): void {
        this.validateDefinition();
        const id = this.definition.db_cluster_identifier;
        const { resource: info, existing } = ensureOwned<ClusterInfo>({
            find: () => {
                const found = this.describeCluster(id);
                if (found?.engine && found.engine !== NEPTUNE_ENGINE) {
                    throw new Error(`DB cluster ${id} exists but is an ${found.engine} cluster, not a Neptune one`);
                }
                return found;
            },
            create: () => this.createCluster(id),
            ownerOf: (c) => this.ownerOf(c.arn),
            owner: this.path,
            adopt: this.definition.adopt,
            ownedBefore: !!this.state.db_cluster_arn && !this.state.existing,
            what: `Neptune cluster ${id}`,
        });
        this.state.existing = existing;
        this.applyInfo(info);
        cli.output(`Neptune cluster ${id} is ${info.status}`);
    }

    private createCluster(id: string): ClusterInfo {
        const d = this.definition;
        const params: Record<string, string> = {
            DBClusterIdentifier: id,
            Engine: NEPTUNE_ENGINE,
            Port: String(d.port || NEPTUNE_DEFAULT_PORT),
        };
        setParam(params, "EngineVersion", d.engine_version);
        setParam(params, "DBSubnetGroupName", d.db_subnet_group_name);
        listParams(params, "VpcSecurityGroupIds.VpcSecurityGroupId", this.getOrCreateSecurityGroups());
        setParam(params, "DBClusterParameterGroupName", d.db_cluster_parameter_group_name);
        setParam(params, "BackupRetentionPeriod", d.backup_retention_period);
        setParam(params, "PreferredBackupWindow", d.preferred_backup_window);
        setParam(params, "PreferredMaintenanceWindow", d.preferred_maintenance_window);
        setParam(params, "StorageEncrypted", d.storage_encrypted);
        setParam(params, "KmsKeyId", d.kms_key_id);
        setParam(params, "StorageType", d.storage_type);
        setParam(params, "EnableIAMDatabaseAuthentication", d.iam_database_authentication_enabled);
        setParam(params, "DeletionProtection", d.deletion_protection);
        listParams(params, "EnableCloudwatchLogsExports.member", d.enable_cloudwatch_logs_exports ?? []);
        if (d.serverless_v2_scaling_configuration) {
            params["ServerlessV2ScalingConfiguration.MinCapacity"] = String(d.serverless_v2_scaling_configuration.min_capacity);
            params["ServerlessV2ScalingConfiguration.MaxCapacity"] = String(d.serverless_v2_scaling_configuration.max_capacity);
        }
        tagParams(params, this.createTags(d.tags));
        cli.output(`Creating Neptune cluster ${id}`);
        // Not resent: a create that may have gone through is looked up instead.
        const created = child(this.send("CreateDBCluster", params, false), "DBCluster");
        if (!created) throw new Error("CreateDBCluster answered without a DBCluster");
        return this.parseCluster(created);
    }

    override checkReadiness(): boolean {
        if (!this.state.db_cluster_identifier) return false;
        const info = this.describeCluster(this.state.db_cluster_identifier);
        if (!info) return false;
        this.applyInfo(info);
        if (CLUSTER_FAILED.indexOf(info.status) >= 0) {
            throw new Error(`Neptune cluster ${info.id} is ${info.status}`);
        }
        return info.status === "available";
    }

    checkLiveness(): boolean {
        return this.checkReadiness();
    }

    override update(): void {
        if (leaveAdopted(this.state.existing, `Neptune cluster ${this.state.db_cluster_identifier}`, "update")) return;
        this.validateDefinition();
        const id = this.state.db_cluster_identifier;
        const live = id ? this.describeCluster(id) : undefined;
        if (!live) {
            cli.output("Neptune cluster not found; creating it");
            this.create();
            return;
        }
        if (this.definition.db_cluster_identifier !== live.id) {
            cli.output(`db_cluster_identifier changed to ${this.definition.db_cluster_identifier}; Neptune clusters can't be renamed, ${live.id} is kept`);
        }
        const params = this.modifications(live);
        if (Object.keys(params).length > 0) {
            cli.output(`Modifying Neptune cluster ${live.id}: ${Object.keys(params).join(", ")}`);
            this.send("ModifyDBCluster", { DBClusterIdentifier: live.id, ApplyImmediately: "true", ...params }, true);
        }
        if (live.arn) this.syncTags(live.arn, this.definition.tags);
        this.applyInfo(this.describeCluster(live.id) ?? live);
        cli.output(`Neptune cluster ${live.id} is up to date`);
    }

    /** The ModifyDBCluster params that bring the live cluster to the definition. */
    private modifications(live: ClusterInfo): Record<string, string> {
        const d = this.definition;
        const p: Record<string, string> = {};
        if (d.db_cluster_parameter_group_name && d.db_cluster_parameter_group_name !== live.parameterGroup) {
            p.DBClusterParameterGroupName = d.db_cluster_parameter_group_name;
        }
        if (d.backup_retention_period !== undefined && d.backup_retention_period !== live.backupRetentionPeriod) {
            p.BackupRetentionPeriod = String(d.backup_retention_period);
        }
        if (d.preferred_backup_window && d.preferred_backup_window !== live.preferredBackupWindow) {
            p.PreferredBackupWindow = d.preferred_backup_window;
        }
        if (d.preferred_maintenance_window && d.preferred_maintenance_window.toLowerCase() !== (live.preferredMaintenanceWindow ?? "").toLowerCase()) {
            p.PreferredMaintenanceWindow = d.preferred_maintenance_window;
        }
        if (d.iam_database_authentication_enabled !== undefined && d.iam_database_authentication_enabled !== live.iamAuth) {
            p.EnableIAMDatabaseAuthentication = String(d.iam_database_authentication_enabled);
        }
        if (d.deletion_protection !== undefined && d.deletion_protection !== live.deletionProtection) {
            p.DeletionProtection = String(d.deletion_protection);
        }
        if (d.vpc_security_group_ids && d.vpc_security_group_ids.length > 0 && !sameSet(d.vpc_security_group_ids, live.securityGroupIds)) {
            listParams(p, "VpcSecurityGroupIds.VpcSecurityGroupId", d.vpc_security_group_ids);
        }
        if (d.storage_type && d.storage_type !== live.storageType) {
            p.StorageType = d.storage_type;
        }
        if (d.enable_cloudwatch_logs_exports !== undefined) {
            const want = d.enable_cloudwatch_logs_exports;
            const enable = want.filter((l) => live.logExports.indexOf(l) < 0);
            const disable = live.logExports.filter((l) => want.indexOf(l) < 0);
            listParams(p, "CloudwatchLogsExportConfiguration.EnableLogTypes.member", enable);
            listParams(p, "CloudwatchLogsExportConfiguration.DisableLogTypes.member", disable);
        }
        const sv2 = d.serverless_v2_scaling_configuration;
        if (sv2 && (!live.serverless || live.serverless.min !== Number(sv2.min_capacity) || live.serverless.max !== Number(sv2.max_capacity))) {
            p["ServerlessV2ScalingConfiguration.MinCapacity"] = String(sv2.min_capacity);
            p["ServerlessV2ScalingConfiguration.MaxCapacity"] = String(sv2.max_capacity);
        }
        return p;
    }

    override delete(): void {
        // self, not this, in arrow functions here: on the Goja in Monk 4.0.3 a
        // method like this one hands its catch this instead of the error.
        const self = this;
        const id = this.state.db_cluster_identifier;
        if (!id) {
            cli.output("Neptune cluster was never created; nothing to delete");
            return;
        }
        if (leaveAdopted(this.state.existing, `Neptune cluster ${id}`, "delete")) return;
        const live = this.describeCluster(id);
        if (!live) {
            cli.output(`Neptune cluster ${id} is gone already`);
            return;
        }
        if (live.status === "deleting") {
            cli.output(`Neptune cluster ${id} is being deleted`);
            return;
        }
        if (live.deletionProtection) {
            cli.output(`Turning off deletion protection of Neptune cluster ${id}`);
            this.send("ModifyDBCluster", { DBClusterIdentifier: id, DeletionProtection: "false", ApplyImmediately: "true" }, true);
        }
        const params: Record<string, string> = { DBClusterIdentifier: id };
        if (this.definition.skip_final_snapshot === false) {
            params.SkipFinalSnapshot = "false";
            params.FinalDBSnapshotIdentifier = this.definition.final_db_snapshot_identifier || `${id}-final-${Date.now()}`;
            cli.output(`Deleting Neptune cluster ${id}, with final snapshot ${params.FinalDBSnapshotIdentifier}`);
        } else {
            params.SkipFinalSnapshot = "true";
            cli.output(`Deleting Neptune cluster ${id}`);
        }
        try {
            deleteIfExists(() => { self.send("DeleteDBCluster", params, true); });
        } catch (e) {
            // A delete resent after a lost answer finds the cluster being deleted.
            if (!/^InvalidDBClusterState/.test(errorCode(e) ?? "") || this.describeCluster(id)?.status !== "deleting") throw e;
        }
        this.state.status = "deleting";
    }

    /** The cluster is gone, and so is the security group made for it. */
    checkDeleted(): boolean {
        // self, not this, in arrow functions here: on the Goja in Monk 4.0.3 a
        // method like this one hands its catch this instead of the error.
        const self = this;
        const id = this.state.db_cluster_identifier;
        if (id && !this.state.existing) {
            const live = this.describeCluster(id);
            if (live) {
                this.state.status = live.status as ClusterStatus;
                return false;
            }
        }
        const sg = this.state.created_security_group_id;
        if (sg && !this.state.created_security_group_existing) {
            try {
                // The cluster's network interfaces take a little while to go.
                const deleted = retry(() => deleteSecurityGroup(self.region, sg), {
                    when: (e) => errorCode(e) === "DependencyViolation",
                    what: `deleting security group ${sg}`,
                    attempts: 6,
                    delayMs: 10000,
                    maxDelayMs: 20000,
                    budgetMs: 90000,
                });
                if (deleted) cli.output(`Deleted security group ${sg}`);
            } catch (e) {
                if (errorCode(e) === "DependencyViolation") return false;
                throw e;
            }
            this.state.created_security_group_id = undefined;
        }
        return true;
    }

    /** The cluster with this identifier, or undefined if there is none. */
    private describeCluster(id: string): ClusterInfo | undefined {
        try {
            const result = this.send("DescribeDBClusters", { DBClusterIdentifier: id }, true);
            const n = listOf(result, "DBClusters")[0];
            return n ? this.parseCluster(n) : undefined;
        } catch (e) {
            if (isNotFound(e)) return undefined;
            throw e;
        }
    }

    private applyInfo(info: ClusterInfo): void {
        this.state.db_cluster_arn = info.arn;
        this.state.db_cluster_identifier = info.id;
        this.state.status = info.status as ClusterStatus;
        this.state.endpoint = info.endpoint;
        this.state.reader_endpoint = info.readerEndpoint;
        this.state.port = info.port ?? (this.definition.port || NEPTUNE_DEFAULT_PORT);
        this.state.engine_version = info.engineVersion;
        this.state.storage_encrypted = info.storageEncrypted;
        this.state.storage_type = info.storageType;
        this.state.cluster_create_time = info.createTime;
        this.state.hosted_zone_id = info.hostedZoneId;
        this.state.db_cluster_resource_id = info.resourceId;
    }

    private requireId(): string {
        if (!this.state.db_cluster_identifier) throw new Error("Cluster not created yet");
        return this.state.db_cluster_identifier;
    }

    private requireCluster(): ClusterInfo {
        const id = this.requireId();
        const info = this.describeCluster(id);
        if (!info) throw new Error(`Cluster ${id} not found`);
        return info;
    }

    // ==================== Actions ====================

    /**
     * Wait until the cluster has a status (default available; "deleted" waits
     * until it is gone), checking every 20 seconds for up to timeout seconds
     * (default 1800)
     */
    @action("wait-status")
    waitStatus(args?: Args): void {
        const id = this.requireId();
        const want = args?.status || "available";
        const attempts = Math.ceil((Number(args?.timeout) || 1800) / 20);
        for (let attempt = 1; ; attempt++) {
            const info = this.describeCluster(id);
            const status = info ? info.status : "deleted";
            if (info) this.applyInfo(info);
            if (status === want) {
                cli.output(`Neptune cluster ${id} is ${status}`);
                return;
            }
            if (CLUSTER_FAILED.indexOf(status) >= 0) throw new Error(`Neptune cluster ${id} is ${status}`);
            if (status === "deleted" || attempt >= attempts) throw new Error(`Neptune cluster ${id} is ${status}, not ${want}`);
            sleep(20000);
        }
    }

    /**
     * Get detailed cluster information
     */
    @action("get-info")
    getInfo(_args?: Args): void {
        const info = this.requireCluster();
        cli.output("==================================================");
        cli.output(`Neptune Cluster: ${info.id}`);
        cli.output("==================================================");
        cli.output(`ARN: ${info.arn}`);
        cli.output(`Status: ${info.status}`);
        cli.output(`Engine Version: ${info.engineVersion}`);
        cli.output(`Port: ${info.port}`);
        cli.output("");
        cli.output("Endpoints:");
        cli.output(`  Writer: ${info.endpoint}`);
        cli.output(`  Reader: ${info.readerEndpoint}`);
        cli.output("");
        cli.output(`Instances: ${info.members.map((m) => `${m.id}${m.writer ? " (writer)" : ""}`).join(", ") || "none"}`);
        cli.output(`Security groups: ${info.securityGroupIds.join(", ") || "none"}`);
        cli.output(`Storage: ${info.storageType ?? "standard"}${info.storageEncrypted ? ", encrypted" : ""}`);
        if (info.serverless) cli.output(`Serverless capacity: ${info.serverless.min}-${info.serverless.max} NCUs`);
        cli.output(`Deletion protection: ${info.deletionProtection}`);
        cli.output(`Created: ${info.createTime}`);
        cli.output("==================================================");
    }

    /**
     * List all instances in this cluster
     */
    @action("list-instances")
    listInstances(_args?: Args): void {
        const id = this.requireId();
        const instances = this.describeAll("DescribeDBInstances", {
            "Filters.Filter.1.Name": "db-cluster-id",
            "Filters.Filter.1.Values.Value.1": id,
        }, "DBInstances");
        cli.output("==================================================");
        cli.output(`Instances in Cluster: ${id}`);
        cli.output("==================================================");
        if (instances.length === 0) {
            cli.output("No instances found in this cluster.");
            cli.output("Add instances with the aws-neptune/instance entity");
        } else {
            cli.output(`Total: ${instances.length} instance(s)`);
            for (const i of instances) {
                cli.output("");
                cli.output(`${textOf(i, "DBInstanceIdentifier")}`);
                cli.output(`   Status: ${textOf(i, "DBInstanceStatus") ?? "unknown"}`);
                cli.output(`   Class: ${textOf(i, "DBInstanceClass") ?? "unknown"}`);
                cli.output(`   Availability zone: ${textOf(i, "AvailabilityZone") ?? "unknown"}`);
            }
        }
        cli.output("==================================================");
    }

    /**
     * Create a manual snapshot of the cluster; it is kept when the cluster is deleted
     */
    @action("create-snapshot")
    createSnapshot(args?: Args): void {
        const id = this.requireId();
        if (!args?.snapshot_identifier) {
            throw new Error("snapshot_identifier is required");
        }
        try {
            this.send("CreateDBClusterSnapshot", {
                DBClusterIdentifier: id,
                DBClusterSnapshotIdentifier: args.snapshot_identifier,
            }, false);
        } catch (e) {
            // Run again after an answer that was lost, it finds its own snapshot.
            if (errorCode(e) !== "DBClusterSnapshotAlreadyExistsFault") throw e;
            const mine = this.describeAll("DescribeDBClusterSnapshots", { DBClusterIdentifier: id }, "DBClusterSnapshots")
                .some((s) => textOf(s, "DBClusterSnapshotIdentifier") === args.snapshot_identifier);
            if (!mine) throw e;
            cli.output(`Snapshot ${args.snapshot_identifier} of ${id} exists already`);
            return;
        }
        cli.output(`Snapshot ${args.snapshot_identifier} creation initiated`);
    }

    /**
     * List cluster snapshots
     */
    @action("list-snapshots")
    listSnapshots(_args?: Args): void {
        const id = this.requireId();
        const snapshots = this.describeAll("DescribeDBClusterSnapshots", { DBClusterIdentifier: id }, "DBClusterSnapshots");
        cli.output("==================================================");
        cli.output(`Snapshots for Cluster: ${id}`);
        cli.output("==================================================");
        if (snapshots.length === 0) {
            cli.output("No snapshots found.");
        } else {
            cli.output(`Total: ${snapshots.length} snapshot(s)`);
            for (const s of snapshots) {
                cli.output("");
                cli.output(`${textOf(s, "DBClusterSnapshotIdentifier")}`);
                cli.output(`   Status: ${textOf(s, "Status") ?? "unknown"}`);
                cli.output(`   Type: ${textOf(s, "SnapshotType") ?? "unknown"}`);
                cli.output(`   Created: ${textOf(s, "SnapshotCreateTime") ?? "unknown"}`);
            }
        }
        cli.output("==================================================");
    }

    /**
     * Fail the cluster over to a replica (target_instance, or one AWS picks)
     */
    @action("failover")
    failover(args?: Args): void {
        const id = this.requireId();
        const params: Record<string, string> = { DBClusterIdentifier: id };
        setParam(params, "TargetDBInstanceIdentifier", args?.target_instance);
        this.send("FailoverDBCluster", params, false);
        cli.output(`Failover initiated for cluster ${id}`);
    }

    /**
     * Start a stopped cluster
     */
    @action("start")
    start(_args?: Args): void {
        const info = this.requireCluster();
        if (info.status === "available") {
            cli.output(`Cluster ${info.id} is already running`);
            return;
        }
        if (info.status !== "stopped") {
            cli.output(`Cluster ${info.id} is ${info.status}; start it once it is stopped`);
            return;
        }
        this.send("StartDBCluster", { DBClusterIdentifier: info.id }, true);
        cli.output(`Cluster ${info.id} is starting`);
    }

    /**
     * Stop a running cluster (AWS starts it again after 7 days)
     */
    @action("stop")
    stop(_args?: Args): void {
        const info = this.requireCluster();
        if (info.status === "stopped" || info.status === "stopping") {
            cli.output(`Cluster ${info.id} is ${info.status} already`);
            return;
        }
        this.send("StopDBCluster", { DBClusterIdentifier: info.id }, true);
        cli.output(`Cluster ${info.id} is stopping`);
    }

    // ==================== Cost Estimation ====================

    /** The cluster's monthly storage, I/O and backup costs, from the last 30 days' usage. */
    private estimate(): {
        info: ClusterInfo;
        rates: ClusterRates;
        storageGB?: number;
        ios?: number;
        backupGB?: number;
        storage: number;
        io: number;
        backup: number;
        total: number;
    } {
        const info = this.requireCluster();
        const ioOptimized = info.storageType === "iopt1";
        const rates = clusterRates(this.region, ioOptimized);
        const gb = (bytes: number | undefined) => bytes === undefined ? undefined : bytes / (1024 * 1024 * 1024);
        const storageGB = gb(neptuneMetric(this.region, "VolumeBytesUsed", "Average", "DBClusterIdentifier", info.id));
        const reads = ioOptimized ? 0 : neptuneMetric(this.region, "VolumeReadIOPs", "Sum", "DBClusterIdentifier", info.id);
        const writes = ioOptimized ? 0 : neptuneMetric(this.region, "VolumeWriteIOPs", "Sum", "DBClusterIdentifier", info.id);
        const backupGB = gb(neptuneMetric(this.region, "TotalBackupStorageBilled", "Average", "DBClusterIdentifier", info.id));
        const ios = reads === undefined && writes === undefined ? undefined : (reads ?? 0) + (writes ?? 0);
        const storage = (storageGB ?? 0) * rates.storageGBMonth;
        const io = ((ios ?? 0) / 1_000_000) * rates.ioPerMillion;
        const backup = (backupGB ?? 0) * rates.backupGBMonth;
        return { info, rates, storageGB, ios, backupGB, storage, io, backup, total: storage + io + backup };
    }

    @action("get-cost-estimate")
    getCostEstimate(_args?: Args): void {
        const e = this.estimate();
        cli.output(`Cost estimate for Neptune cluster ${e.info.id} (${this.region})`);
        cli.output("============================================================");
        cli.output(`Storage type: ${e.info.storageType ?? "standard"}`);
        cli.output("");
        cli.output(`Storage: $${e.rates.storageGBMonth.toFixed(3)}/GB-month`);
        cli.output(e.storageGB === undefined
            ? "   No VolumeBytesUsed data in CloudWatch yet; not included"
            : `   ${e.storageGB.toFixed(2)} GB used: $${e.storage.toFixed(2)}/month`);
        if (e.info.storageType === "iopt1") {
            cli.output("I/O: included in I/O-Optimized storage");
        } else {
            cli.output(`I/O: $${e.rates.ioPerMillion.toFixed(2)} per million requests`);
            cli.output(e.ios === undefined
                ? "   No VolumeReadIOPs/VolumeWriteIOPs data in CloudWatch yet; not included"
                : `   ${Math.round(e.ios)} I/O requests in the last 30 days: $${e.io.toFixed(2)}/month`);
        }
        cli.output(`Backup storage beyond the cluster's size: $${e.rates.backupGBMonth.toFixed(3)}/GB-month`);
        cli.output(e.backupGB === undefined
            ? "   No TotalBackupStorageBilled data in CloudWatch; not included"
            : `   ${e.backupGB.toFixed(2)} GB billed: $${e.backup.toFixed(2)}/month`);
        cli.output("============================================================");
        cli.output(`Estimated monthly cost: $${e.total.toFixed(2)}`);
        cli.output("");
        cli.output(`Prices: ${e.rates.source}`);
        cli.output("Instances are billed separately: see each aws-neptune/instance's costs. Data transfer is not included.");
    }

    /**
     * Returns cost information in standardized format for Monk's billing system:
     * the cluster's storage, I/O and backups (instances report their own compute).
     */
    @action("costs")
    costs(_args?: Args): void {
        let result: any;
        try {
            if (this.state.existing) {
                // Someone else's cluster: not billed to this stack.
                cli.output(JSON.stringify({ type: "aws-neptune-cluster", costs: { month: { amount: "0", currency: "USD" } } }));
                return;
            }
            const e = this.estimate();
            result = { type: "aws-neptune-cluster", costs: { month: { amount: e.total.toFixed(2), currency: "USD" } } };
        } catch (err) {
            result = { type: "aws-neptune-cluster", costs: { month: { amount: "0", currency: "USD", error: err instanceof Error ? err.message : String(err) } } };
        }
        cli.output(JSON.stringify(result));
    }

    // ==================== Security Group Management ====================

    /** The VPC the cluster goes in: given, named, the subnet group's, or the default one. */
    private resolveVpc(): string {
        const d = this.definition;
        if (d.vpc_id) return d.vpc_id;
        if (d.vpc_name) {
            const id = findVpcByName(this.region, d.vpc_name);
            if (!id) throw new Error(`VPC with name '${d.vpc_name}' not found`);
            return id;
        }
        if (d.db_subnet_group_name) {
            const result = this.send("DescribeDBSubnetGroups", { DBSubnetGroupName: d.db_subnet_group_name }, true);
            const vpc = textOf(listOf(result, "DBSubnetGroups")[0], "VpcId");
            if (vpc) return vpc;
        }
        const vpc = getDefaultVpc(this.region);
        if (!vpc) throw new Error(`No default VPC in ${this.region}: set vpc_id, vpc_name or db_subnet_group_name`);
        return vpc;
    }

    /**
     * The security groups for the cluster: the definition's, or one made
     * for it (tagged with its owner, and found again when its create's
     * answer was lost).
     */
    private getOrCreateSecurityGroups(): string[] {
        const d = this.definition;
        if (d.vpc_security_group_ids && d.vpc_security_group_ids.length > 0) {
            return [...d.vpc_security_group_ids];
        }
        if (d.auto_create_security_group === false) {
            return [];
        }
        const name = d.security_group_name || `neptune-${d.db_cluster_identifier}-sg`;
        const vpcId = this.resolveVpc();
        const { resource: sg, existing } = ensureOwned<SecurityGroup>({
            find: () => findSecurityGroupByName(this.region, name, vpcId),
            create: () => ({
                id: createSecurityGroup(this.region, name, `Security group for Neptune cluster ${d.db_cluster_identifier}`, vpcId, this.path),
                name,
                vpcId,
                tags: { [OWNER_TAG]: this.path },
                ingress: [],
            }),
            ownerOf: (g) => g.tags[OWNER_TAG],
            owner: this.path,
            adopt: d.adopt,
            what: `security group ${name}`,
        });
        this.state.created_security_group_id = sg.id;
        this.state.created_security_group_existing = existing;
        this.state.vpc_id = vpcId;
        cli.output(existing ? `Using security group ${name} (${sg.id}), made by someone else, as it is` : `Security group ${name} (${sg.id}) is the cluster's`);
        return [sg.id];
    }
}
