import {
    AWSNeptuneEntity,
    AWSNeptuneDefinition,
    AWSNeptuneState,
    XmlNode,
    child,
    errorCode,
    isNotFound,
    listOf,
    setParam,
    tagParams,
    textOf,
    textsOf,
} from "./neptune-base.ts";
import { action, Args } from "monkec/base";
import { ensureOwned, leaveAdopted, deleteIfExists } from "monkec/resilience";
import cli from "cli";
import {
    InstanceStatus,
    InstanceClass,
    INSTANCE_FAILED,
    validateInstanceIdentifier,
    NEPTUNE_DEFAULT_PORT,
    NEPTUNE_ENGINE,
} from "./common.ts";
import { instanceRate, neptuneMetric, HOURS_PER_MONTH, InstanceRate } from "./pricing.ts";

/**
 * Definition interface for AWS Neptune Instance entity.
 * Configures instance properties including identifier, class, and cluster association.
 * @interface InstanceDefinition
 */
export interface InstanceDefinition extends AWSNeptuneDefinition {
    /** @description Unique identifier for the Neptune instance (1-63 chars, starts with letter) */
    db_instance_identifier: string;

    /** @description Cluster identifier this instance belongs to */
    db_cluster_identifier: string;

    /** @description Instance class (e.g., db.t4g.medium, db.r6g.large, db.serverless) */
    db_instance_class: InstanceClass | string;

    /** @description Neptune engine version (the cluster's by default) */
    engine_version?: string;

    /** @description Availability zone for the instance */
    availability_zone?: string;

    /** @description DB parameter group name */
    db_parameter_group_name?: string;

    /** @description Preferred maintenance window (UTC, ddd:hh24:mi-ddd:hh24:mi) */
    preferred_maintenance_window?: string;

    /** @description Enable automatic minor version upgrades */
    auto_minor_version_upgrade?: boolean;

    /** @description Promotion tier for failover (0-15, lower = higher priority) */
    promotion_tier?: number;

    /** @description Enable Performance Insights */
    enable_performance_insights?: boolean;

    /** @description Performance Insights retention period (7 or 731 days) */
    performance_insights_retention_period?: number;

    /** @description Apply changes (such as a new instance class) at once rather than in the next maintenance window (default: true) */
    apply_immediately?: boolean;

    /** @description Resource tags for the instance */
    tags?: Record<string, string>;

    /** @description Use an instance with this identifier that someone else made, as it is: Monk never modifies or deletes it. Without it, such an instance is refused */
    adopt?: boolean;
}

/**
 * State interface for AWS Neptune Instance entity.
 * Contains runtime information about the created instance.
 * @interface InstanceState
 */
export interface InstanceState extends AWSNeptuneState {
    /** @description Full ARN of the instance */
    db_instance_arn?: string;

    /** @description Instance identifier */
    db_instance_identifier?: string;

    /** @description Cluster identifier */
    db_cluster_identifier?: string;

    /** @description Current status of the instance */
    status?: InstanceStatus;

    /** @description Instance endpoint address */
    endpoint_address?: string;

    /** @description Instance endpoint port */
    endpoint_port?: number;

    /** @description Instance class */
    db_instance_class?: string;

    /** @description Engine version */
    engine_version?: string;

    /** @description Availability zone */
    availability_zone?: string;

    /** @description Instance creation timestamp */
    instance_create_time?: string;

    /** @description Resource ID */
    dbi_resource_id?: string;

    /** @description Whether this is the primary writer instance */
    is_cluster_writer?: boolean;
}

/** An instance as DescribeDBInstances reports it. */
interface InstanceInfo {
    arn?: string;
    id: string;
    clusterId?: string;
    status: string;
    engine?: string;
    instanceClass?: string;
    engineVersion?: string;
    address?: string;
    port?: number;
    availabilityZone?: string;
    createTime?: string;
    resourceId?: string;
    parameterGroup?: string;
    maintenanceWindow?: string;
    autoMinorVersionUpgrade: boolean;
    promotionTier?: number;
    performanceInsights: boolean;
    pendingClass?: string;
}


/**
 * @description AWS Neptune Instance entity.
 * Creates and manages Amazon Neptune database instances within a cluster.
 * Instances provide the compute capacity for graph queries; the first one is the writer.
 *
 * ## Secrets
 * - Reads: none (authenticated via AWS provider)
 * - Writes: none
 *
 * ## State Fields for Composition
 * - `state.db_instance_arn` - Instance ARN for IAM policies
 * - `state.db_instance_identifier` - Instance identifier
 * - `state.endpoint_address` - Instance endpoint for direct connections
 * - `state.endpoint_port` - Connection port
 * - `state.is_cluster_writer` - Whether this is the primary writer
 *
 * ## Composing with Other Entities
 * Works with:
 * - `aws-neptune/cluster` - Parent cluster for this instance
 * - `aws-iam/iam-role` - Grant access to other services
 */
export class Instance extends AWSNeptuneEntity<InstanceDefinition, InstanceState> {

    private parseInstance(n: XmlNode): InstanceInfo {
        const endpoint = child(n, "Endpoint");
        const port = textOf(endpoint, "Port");
        const tier = textOf(n, "PromotionTier");
        return {
            arn: textOf(n, "DBInstanceArn"),
            id: textOf(n, "DBInstanceIdentifier") ?? "",
            clusterId: textOf(n, "DBClusterIdentifier"),
            status: textOf(n, "DBInstanceStatus") ?? "",
            engine: textOf(n, "Engine"),
            instanceClass: textOf(n, "DBInstanceClass"),
            engineVersion: textOf(n, "EngineVersion"),
            address: textOf(endpoint, "Address"),
            port: port ? Number(port) : undefined,
            availabilityZone: textOf(n, "AvailabilityZone"),
            createTime: textOf(n, "InstanceCreateTime"),
            resourceId: textOf(n, "DbiResourceId"),
            parameterGroup: textOf(listOf(n, "DBParameterGroups")[0], "DBParameterGroupName"),
            maintenanceWindow: textOf(n, "PreferredMaintenanceWindow"),
            autoMinorVersionUpgrade: textOf(n, "AutoMinorVersionUpgrade") === "true",
            promotionTier: tier !== undefined && tier !== "" ? Number(tier) : undefined,
            performanceInsights: textOf(n, "PerformanceInsightsEnabled") === "true",
            pendingClass: textOf(child(n, "PendingModifiedValues"), "DBInstanceClass"),
        };
    }


    // Instances take 10-15 minutes to create.
    static readonly readiness = { period: 30, initialDelay: 60, attempts: 60 };
    // Deleting takes 5-10 minutes; the cluster can only go after its instances.
    static readonly deletion = { period: 30, attempts: 60 };

    /** update() reconciles the instance with AWS, so it runs every time. */
    protected override isIdempotentUpdateEnabled(): boolean {
        return false;
    }

    private validateDefinition(): void {
        if (!validateInstanceIdentifier(this.definition.db_instance_identifier)) {
            throw new Error(
                `Invalid instance identifier: ${this.definition.db_instance_identifier}. ` +
                `Must be 1-63 characters, start with a letter, contain only letters, numbers, and hyphens.`
            );
        }
        if (!this.definition.db_cluster_identifier) {
            throw new Error("db_cluster_identifier is required: Neptune instances belong to a cluster");
        }
    }

    override create(): void {
        this.validateDefinition();
        const id = this.definition.db_instance_identifier;
        const { resource: info, existing } = ensureOwned<InstanceInfo>({
            find: () => {
                const found = this.describeInstance(id);
                if (found?.engine && found.engine !== NEPTUNE_ENGINE) {
                    throw new Error(`DB instance ${id} exists but is an ${found.engine} instance, not a Neptune one`);
                }
                if (found?.clusterId && found.clusterId !== this.definition.db_cluster_identifier) {
                    throw new Error(`Neptune instance ${id} exists in cluster ${found.clusterId}, not ${this.definition.db_cluster_identifier}`);
                }
                return found;
            },
            create: () => this.createInstance(id),
            ownerOf: (i) => this.ownerOf(i.arn),
            owner: this.path,
            adopt: this.definition.adopt,
            ownedBefore: !!this.state.db_instance_arn && !this.state.existing,
            what: `Neptune instance ${id}`,
        });
        this.state.existing = existing;
        this.applyInfo(info);
        cli.output(`Neptune instance ${id} is ${info.status}`);
    }

    private createInstance(id: string): InstanceInfo {
        const d = this.definition;
        const params: Record<string, string> = {
            DBInstanceIdentifier: id,
            DBClusterIdentifier: d.db_cluster_identifier,
            DBInstanceClass: d.db_instance_class,
            Engine: NEPTUNE_ENGINE,
        };
        setParam(params, "EngineVersion", d.engine_version);
        setParam(params, "AvailabilityZone", d.availability_zone);
        setParam(params, "DBParameterGroupName", d.db_parameter_group_name);
        setParam(params, "PreferredMaintenanceWindow", d.preferred_maintenance_window);
        setParam(params, "AutoMinorVersionUpgrade", d.auto_minor_version_upgrade);
        setParam(params, "PromotionTier", d.promotion_tier);
        setParam(params, "EnablePerformanceInsights", d.enable_performance_insights);
        setParam(params, "PerformanceInsightsRetentionPeriod", d.performance_insights_retention_period);
        tagParams(params, this.createTags(d.tags));
        cli.output(`Creating Neptune instance ${id} (${d.db_instance_class}) in cluster ${d.db_cluster_identifier}`);
        // Not resent: a create that may have gone through is looked up instead.
        const created = child(this.send("CreateDBInstance", params, false), "DBInstance");
        if (!created) throw new Error("CreateDBInstance answered without a DBInstance");
        return this.parseInstance(created);
    }

    override checkReadiness(): boolean {
        if (!this.state.db_instance_identifier) return false;
        const info = this.describeInstance(this.state.db_instance_identifier);
        if (!info) return false;
        this.applyInfo(info);
        if (INSTANCE_FAILED.indexOf(info.status) >= 0) {
            throw new Error(`Neptune instance ${info.id} is ${info.status}`);
        }
        return info.status === "available";
    }

    checkLiveness(): boolean {
        return this.checkReadiness();
    }

    override update(): void {
        if (leaveAdopted(this.state.existing, `Neptune instance ${this.state.db_instance_identifier}`, "update")) return;
        this.validateDefinition();
        const id = this.state.db_instance_identifier;
        const live = id ? this.describeInstance(id) : undefined;
        if (!live) {
            cli.output("Neptune instance not found; creating it");
            this.create();
            return;
        }
        if (live.clusterId && live.clusterId !== this.definition.db_cluster_identifier) {
            cli.output(`db_cluster_identifier changed to ${this.definition.db_cluster_identifier}; an instance can't move to another cluster, it stays in ${live.clusterId}`);
        }
        const d = this.definition;
        const p: Record<string, string> = {};
        const wantClass = d.db_instance_class;
        if (wantClass && wantClass !== live.instanceClass && wantClass !== live.pendingClass) {
            p.DBInstanceClass = wantClass;
        }
        if (d.db_parameter_group_name && d.db_parameter_group_name !== live.parameterGroup) {
            p.DBParameterGroupName = d.db_parameter_group_name;
        }
        if (d.preferred_maintenance_window && d.preferred_maintenance_window.toLowerCase() !== (live.maintenanceWindow ?? "").toLowerCase()) {
            p.PreferredMaintenanceWindow = d.preferred_maintenance_window;
        }
        if (d.auto_minor_version_upgrade !== undefined && d.auto_minor_version_upgrade !== live.autoMinorVersionUpgrade) {
            p.AutoMinorVersionUpgrade = String(d.auto_minor_version_upgrade);
        }
        if (d.promotion_tier !== undefined && Number(d.promotion_tier) !== live.promotionTier) {
            p.PromotionTier = String(d.promotion_tier);
        }
        if (d.enable_performance_insights !== undefined && d.enable_performance_insights !== live.performanceInsights) {
            p.EnablePerformanceInsights = String(d.enable_performance_insights);
        }
        if (Object.keys(p).length > 0) {
            const immediately = d.apply_immediately !== false;
            cli.output(`Modifying Neptune instance ${live.id}: ${Object.keys(p).join(", ")}${immediately ? "" : " (in the next maintenance window)"}`);
            this.send("ModifyDBInstance", { DBInstanceIdentifier: live.id, ApplyImmediately: String(immediately), ...p }, true);
        }
        if (live.arn) this.syncTags(live.arn, d.tags);
        this.applyInfo(this.describeInstance(live.id) ?? live);
        cli.output(`Neptune instance ${live.id} is up to date`);
    }

    override delete(): void {
        // self, not this, in arrow functions here: on the Goja in Monk 4.0.3 a
        // method like this one hands its catch this instead of the error.
        const self = this;
        const id = this.state.db_instance_identifier;
        if (!id) {
            cli.output("Neptune instance was never created; nothing to delete");
            return;
        }
        if (leaveAdopted(this.state.existing, `Neptune instance ${id}`, "delete")) return;
        const live = this.describeInstance(id);
        if (!live) {
            cli.output(`Neptune instance ${id} is gone already`);
            return;
        }
        if (live.status === "deleting") {
            cli.output(`Neptune instance ${id} is being deleted`);
            return;
        }
        cli.output(`Deleting Neptune instance ${id}`);
        try {
            deleteIfExists(() => { self.send("DeleteDBInstance", { DBInstanceIdentifier: id, SkipFinalSnapshot: "true" }, true); });
        } catch (e) {
            // A delete resent after a lost answer finds the instance being deleted.
            if (!/^InvalidDBInstanceState/.test(errorCode(e) ?? "") || this.describeInstance(id)?.status !== "deleting") throw e;
        }
        this.state.status = "deleting";
    }

    /** The instance is gone. */
    checkDeleted(): boolean {
        const id = this.state.db_instance_identifier;
        if (!id || this.state.existing) return true;
        const live = this.describeInstance(id);
        if (!live) return true;
        this.state.status = live.status as InstanceStatus;
        return false;
    }

    /** The instance with this identifier, or undefined if there is none. */
    private describeInstance(id: string): InstanceInfo | undefined {
        try {
            const result = this.send("DescribeDBInstances", { DBInstanceIdentifier: id }, true);
            const n = listOf(result, "DBInstances")[0];
            return n ? this.parseInstance(n) : undefined;
        } catch (e) {
            if (isNotFound(e)) return undefined;
            throw e;
        }
    }

    /** Whether the instance is its cluster's writer, as the cluster says. */
    private isWriter(instanceId: string, clusterId: string | undefined): boolean | undefined {
        if (!clusterId) return undefined;
        try {
            const result = this.send("DescribeDBClusters", { DBClusterIdentifier: clusterId }, true);
            const member = listOf(listOf(result, "DBClusters")[0], "DBClusterMembers")
                .find((m) => textOf(m, "DBInstanceIdentifier") === instanceId);
            return member ? textOf(member, "IsClusterWriter") === "true" : undefined;
        } catch (e) {
            if (isNotFound(e)) return undefined;
            throw e;
        }
    }

    private applyInfo(info: InstanceInfo): void {
        this.state.db_instance_arn = info.arn;
        this.state.db_instance_identifier = info.id;
        this.state.db_cluster_identifier = info.clusterId ?? this.definition.db_cluster_identifier;
        this.state.status = info.status as InstanceStatus;
        this.state.endpoint_address = info.address;
        this.state.endpoint_port = info.port ?? (info.address ? NEPTUNE_DEFAULT_PORT : undefined);
        this.state.db_instance_class = info.instanceClass;
        this.state.engine_version = info.engineVersion;
        this.state.availability_zone = info.availabilityZone;
        this.state.instance_create_time = info.createTime;
        this.state.dbi_resource_id = info.resourceId;
        // Only the cluster says which instance is the writer; ask it once the instance runs.
        if (info.status === "available") {
            const writer = this.isWriter(info.id, info.clusterId);
            if (writer !== undefined) this.state.is_cluster_writer = writer;
        }
    }

    private requireInstance(): InstanceInfo {
        const id = this.state.db_instance_identifier;
        if (!id) throw new Error("Instance not created yet");
        const info = this.describeInstance(id);
        if (!info) throw new Error(`Instance ${id} not found`);
        return info;
    }

    // ==================== Actions ====================

    /**
     * Wait until the instance has a status (default available; "deleted"
     * waits until it is gone), checking every 30 seconds for up to timeout
     * seconds (default 1800)
     */
    @action("wait-status")
    waitStatus(args?: Args): void {
        const id = this.state.db_instance_identifier;
        if (!id) throw new Error("Instance not created yet");
        const want = args?.status || "available";
        const attempts = Math.ceil((Number(args?.timeout) || 1800) / 30);
        for (let attempt = 1; ; attempt++) {
            const info = this.describeInstance(id);
            const status = info ? info.status : "deleted";
            if (info) this.applyInfo(info);
            if (status === want) {
                cli.output(`Neptune instance ${id} is ${status}`);
                return;
            }
            if (INSTANCE_FAILED.indexOf(status) >= 0) throw new Error(`Neptune instance ${id} is ${status}`);
            if (status === "deleted" || attempt >= attempts) throw new Error(`Neptune instance ${id} is ${status}, not ${want}`);
            sleep(30000);
        }
    }

    /**
     * Get detailed instance information
     */
    @action("get-info")
    getInfo(_args?: Args): void {
        const info = this.requireInstance();
        const writer = this.isWriter(info.id, info.clusterId);
        cli.output("==================================================");
        cli.output(`Neptune Instance: ${info.id}`);
        cli.output("==================================================");
        cli.output(`ARN: ${info.arn}`);
        cli.output(`Cluster: ${info.clusterId}`);
        cli.output(`Status: ${info.status}`);
        cli.output(`Class: ${info.instanceClass}${info.pendingClass ? ` (changing to ${info.pendingClass})` : ""}`);
        cli.output(`Engine Version: ${info.engineVersion}`);
        cli.output("");
        cli.output("Endpoint:");
        cli.output(`  Address: ${info.address ?? "(not yet assigned)"}`);
        cli.output(`  Port: ${info.port ?? NEPTUNE_DEFAULT_PORT}`);
        cli.output("");
        cli.output(`Availability Zone: ${info.availabilityZone}`);
        cli.output(`Is Writer: ${writer ?? "unknown"}`);
        cli.output(`Created: ${info.createTime}`);
        cli.output("==================================================");
    }

    /**
     * Reboot the instance
     */
    @action("reboot")
    reboot(args?: Args): void {
        const info = this.requireInstance();
        const params: Record<string, string> = { DBInstanceIdentifier: info.id };
        if (args?.force_failover === "true") params.ForceFailover = "true";
        this.send("RebootDBInstance", params, false);
        cli.output(`Instance ${info.id} is rebooting`);
    }

    /**
     * Make this instance the cluster's writer, by failing the cluster over to it
     */
    @action("promote")
    promote(_args?: Args): void {
        const info = this.requireInstance();
        if (!info.clusterId) throw new Error("Cannot promote: cluster identifier not found");
        if (this.isWriter(info.id, info.clusterId)) {
            cli.output("This instance is already the cluster writer");
            return;
        }
        this.send("FailoverDBCluster", {
            DBClusterIdentifier: info.clusterId,
            TargetDBInstanceIdentifier: info.id,
        }, false);
        cli.output(`Failover initiated to promote ${info.id} to writer`);
    }

    /**
     * Where the instance's logs are: Neptune publishes audit and slow query
     * logs to CloudWatch Logs when the cluster exports them.
     */
    @action("get-logs")
    getLogs(_args?: Args): void {
        const info = this.requireInstance();
        const result = info.clusterId ? this.send("DescribeDBClusters", { DBClusterIdentifier: info.clusterId }, true) : undefined;
        const exports = textsOf(listOf(result, "DBClusters")[0], "EnabledCloudwatchLogsExports");
        cli.output("==================================================");
        cli.output(`Logs of Instance: ${info.id}`);
        cli.output("==================================================");
        if (exports.length === 0) {
            cli.output("The cluster exports no logs to CloudWatch Logs.");
            cli.output("Set enable_cloudwatch_logs_exports: [audit, slowquery] on the cluster to export them.");
        } else {
            for (const log of exports) {
                cli.output(`${log}: CloudWatch Logs group /aws/neptune/${info.clusterId}/${log}, stream ${info.id}`);
            }
        }
        cli.output("==================================================");
    }

    // ==================== Cost Estimation ====================

    /** The instance's monthly compute cost. */
    private estimate(): { info: InstanceInfo; rate: InstanceRate; units: number; total: number; ioOptimized: boolean; note: string } {
        const info = this.requireInstance();
        const instanceClass = info.instanceClass || this.definition.db_instance_class;
        if (!instanceClass) throw new Error("Instance class not available for cost estimation");
        const result = info.clusterId ? this.send("DescribeDBClusters", { DBClusterIdentifier: info.clusterId }, true) : undefined;
        const cluster = listOf(result, "DBClusters")[0];
        const ioOptimized = textOf(cluster, "StorageType") === "iopt1";
        const rate = instanceRate(this.region, instanceClass, ioOptimized);
        let units = 1;
        let note = "running all month";
        if (instanceClass === "db.serverless") {
            const used = neptuneMetric(this.region, "ServerlessDatabaseCapacity", "Average", "DBInstanceIdentifier", info.id);
            const min = Number(textOf(child(cluster, "ServerlessV2ScalingConfiguration"), "MinCapacity") ?? "1") || 1;
            units = used ?? min;
            note = used !== undefined ? `${units.toFixed(2)} NCUs on average over the last 30 days` : `the cluster's minimum of ${min} NCUs (no CloudWatch data yet)`;
        }
        return { info, rate, units, total: rate.hourly * units * HOURS_PER_MONTH, ioOptimized, note };
    }

    @action("get-cost-estimate")
    getCostEstimate(_args?: Args): void {
        const e = this.estimate();
        cli.output(`Cost estimate for Neptune instance ${e.info.id} (${this.region})`);
        cli.output("============================================================");
        cli.output(`Cluster: ${e.info.clusterId ?? "N/A"}`);
        cli.output(`Instance class: ${e.info.instanceClass}`);
        cli.output(`Cluster storage: ${e.ioOptimized ? "I/O-Optimized" : "Standard"}`);
        cli.output("");
        cli.output(`Compute: $${e.rate.hourly.toFixed(4)} per ${e.rate.unit}, ${e.note}`);
        cli.output("============================================================");
        cli.output(`Estimated monthly cost: $${e.total.toFixed(2)}`);
        cli.output("");
        cli.output(`Prices: ${e.rate.source}`);
        cli.output("Storage, I/O and backups are billed once per cluster: see the aws-neptune/cluster's costs.");
        cli.output("T3/T4g instances may also pay for CPU credits beyond their baseline. Data transfer is not included.");
    }

    /**
     * Returns cost information in standardized format for Monk's billing system:
     * the instance's compute (the cluster reports storage and I/O).
     */
    @action("costs")
    costs(_args?: Args): void {
        let result: any;
        try {
            if (this.state.existing) {
                // Someone else's instance: not billed to this stack.
                cli.output(JSON.stringify({ type: "aws-neptune-instance", costs: { month: { amount: "0", currency: "USD" } } }));
                return;
            }
            const e = this.estimate();
            result = { type: "aws-neptune-instance", costs: { month: { amount: e.total.toFixed(2), currency: "USD" } } };
        } catch (err) {
            result = { type: "aws-neptune-instance", costs: { month: { amount: "0", currency: "USD", error: err instanceof Error ? err.message : String(err) } } };
        }
        cli.output(JSON.stringify(result));
    }
}
