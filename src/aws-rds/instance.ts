import { action, Args } from "monkec/base";
import { ensureCreated, ensureOwned, leaveAdopted, deleteIfExists } from "monkec/resilience";
import cli from "cli";
import secret from "secret";
import { AWSRDSRegionalEntity, OWNER_TAG, Params, awsErrorCode, child, children, errorText, flatStrings, listParams, tagParams, text } from "./rds-base.ts";
import { DBInstanceInfo, DBSnapshot, getDefaultPort, normalizeEngine, parseDBInstance, parseDBSnapshot, validateDBInstanceIdentifier, validateStorageSize } from "./common.ts";
import { deleteSecurityGroup, ensureSecurityGroup, findSecurityGroupByName, syncIngress } from "./security-group.ts";
import { HOURS_PER_MONTH, LIST_PRICES, cloudWatchAverage, fetchBackupRate, fetchRDSRates } from "./pricing.ts";

/**
 * Definition of an RDS DB instance.
 * @interface RDSInstanceDefinition
 */
export interface RDSInstanceDefinition {
    /** @description AWS region for the RDS instance */
    region: string;
    /** @description DB instance identifier (1-63 chars, starts with letter) */
    db_instance_identifier: string;
    /** @description Instance class (e.g., db.t4g.micro) */
    db_instance_class: string;
    /** @description Database engine (e.g., mysql, postgres, mariadb) */
    engine: string;
    /** @description Master username for the database */
    master_username: string;
    /** @description Allocated storage in GB (at least 20) */
    allocated_storage: number;
    /** @description Engine version; a major version (e.g., "16") matches any minor version of it */
    engine_version?: string;
    /** @description Database port (defaults to the engine's) */
    port?: number;
    /** @description Name of a database to create on the instance */
    db_name?: string;
    /**
     * @description Monk secret holding the master password (default: `<db_instance_identifier>-master-password`).
     * A password is generated into it when it is empty.
     */
    password_secret_ref?: string;
    /** @description VPC security group IDs to associate (no security group is created then) */
    vpc_security_group_ids?: string[];
    /** @description DB subnet group name */
    db_subnet_group_name?: string;
    /** @description Backup retention period (days, 0 disables automated backups) */
    backup_retention_period?: number;
    /** @description Preferred backup window (UTC, hh24:mi-hh24:mi) */
    preferred_backup_window?: string;
    /** @description Preferred maintenance window (UTC, ddd:hh24:mi-ddd:hh24:mi) */
    preferred_maintenance_window?: string;
    /** @description Enable automatic minor version upgrades */
    auto_minor_version_upgrade?: boolean;
    /** @description Multi-AZ deployment */
    multi_az?: boolean;
    /** @description Public accessibility */
    publicly_accessible?: boolean;
    /** @description Storage type (e.g., gp2, gp3, io1) */
    storage_type?: string;
    /** @description Enable storage encryption (set at creation only) */
    storage_encrypted?: boolean;
    /** @description KMS key ID for encryption (set at creation only) */
    kms_key_id?: string;
    /** @description Enable deletion protection (the instance can't be deleted while it is on) */
    deletion_protection?: boolean;
    /** @description Skip the final snapshot on delete (default true) */
    skip_final_snapshot?: boolean;
    /** @description Final snapshot identifier when not skipping (default `<db_instance_identifier>-final-<time>`) */
    final_db_snapshot_identifier?: string;
    /** @description Resource tags for the instance */
    tags?: Record<string, string>;
    /**
     * @description Create a security group for the instance (default: true when vpc_security_group_ids is not set).
     * It is named security_group_name and deleted with the instance.
     */
    auto_create_security_group?: boolean;
    /** @description Name for the auto-created security group (default `<db_instance_identifier>-sg`) */
    security_group_name?: string;
    /** @description Description for the auto-created security group */
    security_group_description?: string;
    /** @description VPC ID to use when creating or resolving security groups (default: the region's default VPC) */
    vpc_id?: string;
    /**
     * @description CIDR blocks allowed in on the DB port of the auto-created security group.
     * When set (or allowed_security_group_names is), the group's rules on that port are kept to exactly these;
     * leave both unset to manage the rules with rds-access-list instead.
     */
    allowed_cidr_blocks?: string[];
    /** @description Security group names allowed in on the DB port of the auto-created security group */
    allowed_security_group_names?: string[];
    /** @description Use an RDS instance with this identifier (or a security group named security_group_name) that someone else made, as it is: Monk never modifies, deletes it or changes its password. Without it, such an instance or group is refused */
    adopt?: boolean;
}

/**
 * State of an RDS DB instance.
 * @interface RDSInstanceState
 */
export interface RDSInstanceState {
    /** @description Someone else made the instance and the definition adopts it (adopt: true): it is never modified or deleted */
    existing: boolean;
    /** @description DB instance identifier */
    db_instance_identifier?: string;
    /** @description DB instance ARN */
    db_instance_arn?: string;
    /** @description Current DB instance status (e.g., available) */
    db_instance_status?: string;
    /** @description Endpoint address */
    endpoint_address?: string;
    /** @description Endpoint port */
    endpoint_port?: number;
    /** @description Allocated storage in GB */
    allocated_storage?: number;
    /** @description Instance creation timestamp */
    creation_time?: string;
    /** @description When this entity last changed the instance */
    last_modified?: string;
    /** @description ID of the security group created or used for the instance (if any) */
    created_security_group_id?: string;
    /** @description Whether that security group existed before (then it is not deleted) */
    created_security_group_existing?: boolean;
    /** @description The master password was generated by this entity into its secret, which is removed when the instance is deleted without a final snapshot */
    password_generated?: boolean;
}

/** Statuses an instance doesn't get out of by waiting. */
const FAILED = ["failed", "incompatible-restore", "incompatible-parameters", "incompatible-network", "incompatible-option-group", "inaccessible-encryption-credentials", "storage-full"];

/**
 * @description AWS RDS Instance entity.
 * Creates and manages Amazon RDS database instances (MySQL, PostgreSQL,
 * MariaDB, Oracle, SQL Server).
 *
 * ## Secrets
 * - Reads/writes: the secret named by `password_secret_ref` (default `<db_instance_identifier>-master-password`)
 *   holds the master password; one is generated when it is empty. The password is never in state or output.
 *
 * ## State Fields for Composition
 * - `state.db_instance_identifier` - Instance identifier
 * - `state.endpoint_address` - Database connection hostname
 * - `state.endpoint_port` - Database connection port
 * - `state.db_instance_arn` - Instance ARN for IAM policies
 * - `state.created_security_group_id` - ID of the instance's security group (for rds-access-list)
 *
 * ## Composing with Other Entities
 * - `aws-rds/rds-access-list` - opens the instance's security group to clients at runtime
 * - `aws-rds/db-subnet-group` - places the instance in chosen subnets
 *
 * An instance with this identifier that someone else made (it doesn't
 * carry the entity's monk.io/owner tag) is refused unless adopt: true, and
 * then used as it is: its state is read, but it is never modified, its
 * password is never changed, and it is not deleted.
 */
export class RDSInstance extends AWSRDSRegionalEntity<RDSInstanceDefinition, RDSInstanceState> {
    static readonly readiness = { period: 20, initialDelay: 30, attempts: 90 };

    // Deleting an instance takes 5-10 minutes, then its security group can go.
    static readonly deletion = { period: 20, attempts: 90 };

    private get id(): string {
        return this.definition.db_instance_identifier;
    }

    private get secretRef(): string {
        return this.definition.password_secret_ref || `${this.id}-master-password`;
    }

    private get port(): number {
        return this.definition.port || getDefaultPort(this.definition.engine);
    }

    /** The instance by identifier; undefined if it doesn't exist. */
    protected describeInstance(identifier: string): DBInstanceInfo | undefined {
        try {
            const r = this.rds("DescribeDBInstances", { DBInstanceIdentifier: identifier }, true);
            const n = children(child(r, "DBInstances"), "DBInstance")[0];
            return n ? parseDBInstance(n) : undefined;
        } catch (e) {
            if (awsErrorCode(e) === "DBInstanceNotFound" || awsErrorCode(e) === "DBInstanceNotFoundFault") return undefined;
            throw e;
        }
    }

    private record(inst: DBInstanceInfo): void {
        this.state.db_instance_identifier = inst.identifier;
        this.state.db_instance_arn = inst.arn;
        this.state.db_instance_status = inst.status;
        if (inst.endpointAddress) this.state.endpoint_address = inst.endpointAddress;
        if (inst.endpointPort) this.state.endpoint_port = inst.endpointPort;
        this.state.allocated_storage = inst.allocatedStorage;
        this.state.creation_time = inst.createTime;
    }

    /** The master password from its secret; one is generated into the secret when it is empty. */
    private getOrCreatePassword(): string {
        let password: string | undefined;
        try {
            password = secret.get(this.secretRef);
        } catch (_e) {
            password = undefined;
        }
        if (password) return password;
        // RDS takes printable ASCII except / @ " and space; keep to letters and digits.
        let generated = "";
        for (let i = 0; i < 10 && generated.length < 20; i++) {
            generated += secret.randString(32).replace(/[^A-Za-z0-9]/g, "");
        }
        generated = generated.slice(0, 20);
        secret.set(this.secretRef, generated);
        this.state.password_generated = true;
        return generated;
    }

    private createParams(password: string, securityGroupIds: string[]): Params {
        const d = this.definition;
        const p: Params = {
            DBInstanceIdentifier: this.id,
            DBInstanceClass: d.db_instance_class,
            Engine: normalizeEngine(d.engine),
            MasterUsername: d.master_username,
            MasterUserPassword: password,
            AllocatedStorage: d.allocated_storage,
            EngineVersion: d.engine_version,
            Port: this.port,
            DBName: d.db_name,
            DBSubnetGroupName: d.db_subnet_group_name,
            BackupRetentionPeriod: d.backup_retention_period,
            PreferredBackupWindow: d.preferred_backup_window,
            PreferredMaintenanceWindow: d.preferred_maintenance_window,
            AutoMinorVersionUpgrade: d.auto_minor_version_upgrade,
            MultiAZ: d.multi_az,
            PubliclyAccessible: d.publicly_accessible,
            StorageType: d.storage_type,
            StorageEncrypted: d.storage_encrypted,
            KmsKeyId: d.kms_key_id,
            DeletionProtection: d.deletion_protection,
            ...listParams("VpcSecurityGroupIds", securityGroupIds),
            ...tagParams({ ...flatStrings(d.tags), [OWNER_TAG]: this.path }),
        };
        return p;
    }

    /** Whether the definition asks for a security group to be made for the instance. */
    private wantsOwnSecurityGroup(): boolean {
        return !this.definition.vpc_security_group_ids?.length && this.definition.auto_create_security_group !== false;
    }

    private get securityGroupName(): string {
        return this.definition.security_group_name || `${this.id}-sg`;
    }

    /** Whether this entity keeps the rules of its security group (allowed_* set). */
    private managesRules(): boolean {
        return this.definition.allowed_cidr_blocks !== undefined || this.definition.allowed_security_group_names !== undefined;
    }

    private syncRules(): void {
        const sg = this.state.created_security_group_id;
        if (!sg || this.state.created_security_group_existing || !this.managesRules()) return;
        const r = syncIngress(this.region, sg, this.port, [...(this.definition.allowed_cidr_blocks ?? [])], [...(this.definition.allowed_security_group_names ?? [])], this.definition.vpc_id);
        if (r.added || r.removed) cli.output(`security group ${sg}: ${r.added} rule(s) added, ${r.removed} removed on port ${this.port}`);
    }

    /** The security groups the instance is created with; makes its own when asked to. */
    private securityGroupsForCreate(): string[] {
        const d = this.definition;
        if (d.vpc_security_group_ids?.length) return [...d.vpc_security_group_ids];
        if (!this.wantsOwnSecurityGroup()) return [];
        const sg = ensureSecurityGroup(
            this.region,
            this.securityGroupName,
            d.security_group_description || `Security group for RDS instance ${this.id}`,
            this.path,
            d.vpc_id,
            d.adopt,
        );
        this.state.created_security_group_id = sg.id;
        this.state.created_security_group_existing = !sg.owned;
        if (!sg.owned) cli.output(`security group ${this.securityGroupName} (${sg.id}) existed before; using it as it is`);
        this.syncRules();
        return [sg.id];
    }

    override create(): void {
        const d = this.definition;
        if (!validateDBInstanceIdentifier(this.id)) {
            throw new Error(`Invalid DB instance identifier: ${this.id}. Must be 1-63 letters, digits or hyphens, start with a letter, and not end with a hyphen or contain two hyphens in a row.`);
        }
        if (!validateStorageSize(d.engine, d.allocated_storage)) {
            throw new Error(`Invalid storage size: ${d.allocated_storage}GB. RDS needs at least 20GB.`);
        }

        const { resource, existing, created } = ensureOwned<DBInstanceInfo>({
            find: () => this.describeInstance(this.id),
            create: () => {
                const password = this.getOrCreatePassword();
                const sgs = this.securityGroupsForCreate();
                const r = this.rds("CreateDBInstance", this.createParams(password, sgs), false);
                const n = child(r, "DBInstance");
                if (!n) throw new Error(`CreateDBInstance ${this.id} answered without the instance`);
                return parseDBInstance(n);
            },
            ownerOf: (i) => i.tags[OWNER_TAG],
            owner: this.path,
            adopt: d.adopt,
            ownedBefore: !!this.state.db_instance_arn && !this.state.existing,
            what: `RDS instance ${this.id}`,
            verifyAttempts: 5,
            verifyDelayMs: 5000,
        });
        this.state.existing = existing;
        this.record(resource);
        if (existing) return;
        if (!created && this.wantsOwnSecurityGroup() && !this.state.created_security_group_id) {
            const sg = findSecurityGroupByName(this.region, this.securityGroupName, d.vpc_id);
            if (sg && resource.securityGroupIds.some((m) => m.id === sg.id)) {
                this.state.created_security_group_id = sg.id;
                this.state.created_security_group_existing = sg.tags[OWNER_TAG] !== this.path;
            }
        }
        this.state.last_modified = new Date().toISOString();
        cli.output(`${created ? "creating" : "found"} RDS instance ${this.id} (${resource.status ?? "unknown"})`);
    }

    /** The changes ModifyDBInstance needs to bring inst to the definition. */
    private modifyParams(inst: DBInstanceInfo): Params {
        const d = this.definition;
        const p: Params = {};
        const pending = inst.pending;
        const cls = pending.DBInstanceClass ?? inst.instanceClass;
        if (d.db_instance_class && d.db_instance_class !== cls) p.DBInstanceClass = d.db_instance_class;

        const storage = Number(pending.AllocatedStorage ?? inst.allocatedStorage ?? 0);
        if (d.allocated_storage > storage) p.AllocatedStorage = d.allocated_storage;
        else if (d.allocated_storage < storage) cli.output(`RDS can't shrink storage: ${this.id} keeps ${storage}GB (asked for ${d.allocated_storage}GB)`);

        const version = pending.EngineVersion ?? inst.engineVersion ?? "";
        if (d.engine_version && version !== d.engine_version && !version.startsWith(`${d.engine_version}.`)) {
            p.EngineVersion = d.engine_version;
            if (d.engine_version.split(".")[0] !== version.split(".")[0]) p.AllowMajorVersionUpgrade = true;
        }

        const retention = pending.BackupRetentionPeriod !== undefined ? Number(pending.BackupRetentionPeriod) : inst.backupRetentionPeriod;
        if (d.backup_retention_period !== undefined && d.backup_retention_period !== retention) p.BackupRetentionPeriod = d.backup_retention_period;
        if (d.preferred_backup_window && d.preferred_backup_window !== inst.preferredBackupWindow) p.PreferredBackupWindow = d.preferred_backup_window;
        if (d.preferred_maintenance_window && d.preferred_maintenance_window.toLowerCase() !== (inst.preferredMaintenanceWindow ?? "").toLowerCase()) {
            p.PreferredMaintenanceWindow = d.preferred_maintenance_window;
        }
        if (d.auto_minor_version_upgrade !== undefined && d.auto_minor_version_upgrade !== inst.autoMinorVersionUpgrade) p.AutoMinorVersionUpgrade = d.auto_minor_version_upgrade;
        const multiAZ = pending.MultiAZ !== undefined ? pending.MultiAZ === "true" : inst.multiAZ;
        if (d.multi_az !== undefined && d.multi_az !== multiAZ) p.MultiAZ = d.multi_az;
        if (d.publicly_accessible !== undefined && d.publicly_accessible !== inst.publiclyAccessible) p.PubliclyAccessible = d.publicly_accessible;
        if (d.deletion_protection !== undefined && d.deletion_protection !== inst.deletionProtection) p.DeletionProtection = d.deletion_protection;
        const storageType = pending.StorageType ?? inst.storageType;
        if (d.storage_type && d.storage_type !== storageType) p.StorageType = d.storage_type;
        if (d.port && inst.endpointPort && d.port !== inst.endpointPort) p.DBPortNumber = d.port;

        const wantSgs = d.vpc_security_group_ids?.length ? [...d.vpc_security_group_ids]
            : this.state.created_security_group_id ? [this.state.created_security_group_id] : undefined;
        if (wantSgs) {
            const have = inst.securityGroupIds.filter((m) => m.status !== "removing").map((m) => m.id).sort();
            if (wantSgs.slice().sort().join(",") !== have.join(",")) Object.assign(p, listParams("VpcSecurityGroupIds", wantSgs));
        }
        return p;
    }

    /** The instance once it is available, waiting up to 10 minutes; throws if it isn't by then. */
    private whenAvailable(inst: DBInstanceInfo): DBInstanceInfo {
        let cur: DBInstanceInfo | undefined = inst;
        for (let i = 0; i < 20 && cur && cur.status !== "available"; i++) {
            if (FAILED.indexOf(cur.status ?? "") >= 0) throw new Error(`RDS instance ${this.id} is ${cur.status}`);
            cli.output(`RDS instance ${this.id} is ${cur.status}; waiting for it to be available before changing it`);
            sleep(30000);
            cur = this.describeInstance(this.id);
        }
        if (!cur) throw new Error(`RDS instance ${this.id} is gone`);
        if (cur.status !== "available") throw new Error(`RDS instance ${this.id} is still ${cur.status}; its changes are made on the next update`);
        return cur;
    }

    override update(): void {
        if (leaveAdopted(this.state.existing, `RDS instance ${this.id}`, "update")) {
            const inst = this.describeInstance(this.id);
            if (inst) this.record(inst);
            return;
        }
        let inst = this.describeInstance(this.id);
        if (!inst) {
            cli.output(`RDS instance ${this.id} is gone; creating it again`);
            this.create();
            return;
        }
        this.record(inst);
        this.syncRules();

        let changes = this.modifyParams(inst);
        if (Object.keys(changes).length > 0) {
            inst = this.whenAvailable(inst);
            changes = this.modifyParams(inst);
        }
        if (Object.keys(changes).length > 0) {
            const r = this.rds("ModifyDBInstance", { DBInstanceIdentifier: this.id, ApplyImmediately: true, ...changes }, true);
            const n = child(r, "DBInstance");
            if (n) this.record(parseDBInstance(n));
            this.state.last_modified = new Date().toISOString();
            const names = Object.keys(changes).map((k) => k.replace(/\.member\.\d+$/, "")).filter((k, i, a) => a.indexOf(k) === i);
            cli.output(`modifying RDS instance ${this.id}: ${names.join(", ")}`);
        }

        if (inst.arn) this.syncRdsTags(inst.arn, inst.tags, flatStrings(this.definition.tags));
    }

    override delete(): void {
        // self, not this, in arrow functions here: on the Goja in Monk 4.0.3 a
        // method like this one hands its catch this instead of the error.
        const self = this;
        if (leaveAdopted(this.state.existing, `RDS instance ${this.id}`, "delete")) return;
        if (!this.state.db_instance_identifier) {
            cli.output(`RDS instance ${this.id} was never created; nothing to delete`);
            return;
        }
        const inst = this.describeInstance(this.id);
        if (!inst) {
            cli.output(`RDS instance ${this.id} is already deleted`);
            return;
        }
        if (inst.status === "deleting") {
            cli.output(`RDS instance ${this.id} is being deleted`);
            return;
        }
        const skip = this.definition.skip_final_snapshot ?? true;
        const params: Params = { DBInstanceIdentifier: this.id, SkipFinalSnapshot: skip };
        if (!skip) {
            params.FinalDBSnapshotIdentifier = this.definition.final_db_snapshot_identifier
                || `${this.id}-final-${new Date().toISOString().replace(/[^0-9]/g, "").slice(0, 14)}`;
        }
        try {
            if (deleteIfExists(() => { self.rds("DeleteDBInstance", params, true); })) {
                cli.output(`deleting RDS instance ${this.id}${skip ? "" : ` (final snapshot ${params.FinalDBSnapshotIdentifier})`}`);
            } else {
                cli.output(`RDS instance ${this.id} is already deleted`);
            }
        } catch (e) {
            // A delete resent after a lost answer finds the instance being deleted already.
            if (awsErrorCode(e) === "InvalidDBInstanceState" && /already being deleted/i.test(errorText(e))) {
                cli.output(`RDS instance ${this.id} is being deleted`);
                return;
            }
            if (awsErrorCode(e) === "InvalidParameterCombination" && /deletion protection/i.test(errorText(e))) {
                throw new Error(`RDS instance ${this.id} has deletion protection on; set deletion_protection: false and update before deleting`);
            }
            throw e;
        }
    }

    /**
     * Removes the password secret once the instance is gone, if this entity
     * generated the password and no final snapshot was kept: an instance
     * restored from a snapshot has its master password, so it stays then.
     * A password the user put in the secret is theirs, and stays too.
     */
    private removeGeneratedPassword(): void {
        if (!this.state.password_generated || this.state.existing) return;
        if (!(this.definition.skip_final_snapshot ?? true)) {
            cli.output(`kept Monk secret ${this.secretRef}: it holds the password of the final snapshot`);
            return;
        }
        try {
            secret.remove(this.secretRef);
            cli.output(`removed Monk secret ${this.secretRef}`);
        } catch (_e) {
            // Removed already.
        }
        this.state.password_generated = undefined;
    }

    /** Deleted once the instance is gone and its own security group with it. */
    checkDeleted(): boolean {
        if (!this.state.existing && this.state.db_instance_identifier) {
            const inst = this.describeInstance(this.id);
            if (inst) {
                cli.output(`RDS instance ${this.id} is ${inst.status}`);
                return false;
            }
        }
        const sg = this.state.created_security_group_id;
        if (sg && !this.state.created_security_group_existing && !this.state.existing) {
            // The instance's network interface holds on to the group for a minute or so after it is gone.
            let deleted = deleteSecurityGroup(this.region, sg);
            for (let i = 0; i < 6 && !deleted; i++) {
                sleep(15000);
                deleted = deleteSecurityGroup(this.region, sg);
            }
            if (!deleted) {
                cli.output(`security group ${sg} is still in use; deleting it later`);
                return false;
            }
            cli.output(`deleted security group ${sg}`);
        }
        this.state.created_security_group_id = undefined;
        this.state.created_security_group_existing = undefined;
        this.removeGeneratedPassword();
        this.state.db_instance_identifier = undefined;
        this.state.db_instance_status = undefined;
        this.state.endpoint_address = undefined;
        this.state.endpoint_port = undefined;
        return true;
    }

    override checkReadiness(): boolean {
        const inst = this.describeInstance(this.id);
        if (!inst) return false;
        this.record(inst);
        if (FAILED.indexOf(inst.status ?? "") >= 0) throw new Error(`RDS instance ${this.id} is ${inst.status}`);
        return inst.status === "available";
    }

    override checkLiveness(): boolean {
        return this.checkReadiness();
    }

    /**
     * Waits until the instance has a status (default available), or is gone
     * with status=deleted; checks every 30 seconds for up to timeout minutes
     * (default 30).
     */
    @action("wait-status")
    waitStatus(args?: Args): void {
        const want = String(args?.status ?? "available");
        const minutes = Number(args?.timeout ?? 30) || 30;
        let last = "";
        for (let i = 0; i <= minutes * 2; i++) {
            if (i > 0) sleep(30000);
            const inst = this.describeInstance(this.id);
            const status = inst?.status ?? "deleted";
            if (inst) this.record(inst);
            if (status !== last) cli.output(`RDS instance ${this.id}: ${status}`);
            last = status;
            if (status === want) return;
            if (FAILED.indexOf(status) >= 0) throw new Error(`RDS instance ${this.id} is ${status}`);
            if (want !== "deleted" && status === "deleted") throw new Error(`RDS instance ${this.id} not found`);
        }
        throw new Error(`RDS instance ${this.id} is still ${last} after ${minutes} minutes`);
    }

    /** The instance, which must exist, for actions. */
    private instanceForAction(): DBInstanceInfo {
        const inst = this.describeInstance(this.id);
        if (!inst) throw new Error(`RDS instance ${this.id} not found`);
        return inst;
    }

    @action("get-instance-info")
    getInstanceInfo(_args?: Args): void {
        const inst = this.instanceForAction();
        this.record(inst);
        cli.output("=== DB Instance Information ===");
        cli.output(`Identifier: ${inst.identifier}`);
        cli.output(`Status: ${inst.status ?? "unknown"}`);
        cli.output(`Engine: ${inst.engine ?? "unknown"} ${inst.engineVersion ?? ""}`);
        cli.output(`Class: ${inst.instanceClass ?? "N/A"}`);
        cli.output(`Storage: ${inst.allocatedStorage ?? 0}GB (${inst.storageType ?? "N/A"})`);
        cli.output(`Master Username: ${inst.masterUsername ?? "N/A"}`);
        cli.output(`Endpoint: ${inst.endpointAddress ? `${inst.endpointAddress}:${inst.endpointPort}` : "Not available"}`);
        cli.output(`Multi-AZ: ${inst.multiAZ ? "Yes" : "No"}`);
        cli.output(`Publicly Accessible: ${inst.publiclyAccessible ? "Yes" : "No"}`);
        cli.output(`Backup Retention: ${inst.backupRetentionPeriod ?? 0} days`);
        cli.output(`Preferred Backup Window: ${inst.preferredBackupWindow ?? "N/A"}`);
        cli.output(`Preferred Maintenance Window: ${inst.preferredMaintenanceWindow ?? "N/A"}`);
        cli.output(`Deletion Protection: ${inst.deletionProtection ? "Yes" : "No"}`);
        cli.output(`Managed by this entity: ${this.state.existing ? "No (existed before)" : "Yes"}`);
        if (inst.securityGroupIds.length > 0) {
            cli.output("Security Groups:");
            for (const sg of inst.securityGroupIds) cli.output(`  - ${sg.id} (${sg.status ?? "unknown"})`);
        }
        if (Object.keys(inst.pending).length > 0) {
            cli.output(`Pending changes: ${Object.entries(inst.pending).map(([k, v]) => `${k}=${v}`).join(", ")}`);
        }
        cli.output("=== End DB Instance Information ===");
    }

    @action("get-connection-info")
    getConnectionInfo(_args?: Args): void {
        const inst = this.instanceForAction();
        if (!inst.endpointAddress) {
            cli.output(`RDS instance ${this.id} has no endpoint yet (${inst.status})`);
            return;
        }
        const host = inst.endpointAddress;
        const port = inst.endpointPort;
        const user = inst.masterUsername;
        cli.output("=== Connection Information ===");
        cli.output(`Host: ${host}`);
        cli.output(`Port: ${port}`);
        cli.output(`Database Engine: ${inst.engine}`);
        cli.output(`Master Username: ${user}`);
        if (!this.state.existing) cli.output(`Password: in Monk secret ${this.secretRef}`);
        cli.output(`Connection String: ${inst.engine}://${user}@${host}:${port}/${inst.dbName ?? ""}`);
        if (inst.engine === "mysql" || inst.engine === "mariadb") {
            cli.output(`MySQL/MariaDB CLI: mysql -h ${host} -P ${port} -u ${user} -p`);
        } else if (inst.engine === "postgres") {
            cli.output(`PostgreSQL CLI: psql -h ${host} -p ${port} -U ${user} -d ${inst.dbName ?? "postgres"}`);
        }
        cli.output("=== End Connection Information ===");
    }

    /**
     * Sets the instance's master password to the one in its Monk secret
     * (generating one into the secret when it is empty). Pass rotate=true
     * to generate a new password first. Not for instances that existed
     * before this entity.
     */
    @action("update-password")
    updatePassword(args?: Args): void {
        if (this.state.existing) {
            throw new Error(`RDS instance ${this.id} existed before this entity; its password is not changed`);
        }
        // A change in progress (an earlier password change too) must finish first.
        const inst = this.whenAvailable(this.instanceForAction());
        if (String(args?.rotate ?? "") === "true") {
            secret.set(this.secretRef, "");
        }
        const password = this.getOrCreatePassword();
        const r = this.rds("ModifyDBInstance", { DBInstanceIdentifier: inst.identifier, MasterUserPassword: password, ApplyImmediately: true }, false);
        const n = child(r, "DBInstance");
        if (n) this.record(parseDBInstance(n));
        this.state.last_modified = new Date().toISOString();
        cli.output(`master password of RDS instance ${this.id} set from Monk secret ${this.secretRef}; it takes effect within a few minutes`);
    }

    @action("get-backup-info")
    getBackupInfo(_args?: Args): void {
        const inst = this.instanceForAction();
        const retention = inst.backupRetentionPeriod ?? 0;
        cli.output(`=== Backup Information: ${this.id} (${this.region}) ===`);
        cli.output(`Backup Retention Period: ${retention} days`);
        cli.output(`Automated Backups: ${retention > 0 ? "Enabled" : "Disabled (set backup_retention_period > 0)"}`);
        cli.output(`Preferred Backup Window: ${inst.preferredBackupWindow ?? "Not set"}`);
        if (inst.latestRestorableTime) cli.output(`Latest Restorable Time: ${inst.latestRestorableTime}`);
        cli.output("Manual snapshots: monk do <path>/create-snapshot, monk do <path>/list-snapshots");
    }

    private describeSnapshot(snapshotId: string): DBSnapshot | undefined {
        try {
            const r = this.rds("DescribeDBSnapshots", { DBSnapshotIdentifier: snapshotId }, true);
            const n = children(child(r, "DBSnapshots"), "DBSnapshot")[0];
            return n ? parseDBSnapshot(n) : undefined;
        } catch (e) {
            if (awsErrorCode(e) === "DBSnapshotNotFound" || awsErrorCode(e) === "DBSnapshotNotFoundFault") return undefined;
            throw e;
        }
    }

    private listSnapshotsOf(snapshotType?: string): DBSnapshot[] {
        const out: DBSnapshot[] = [];
        let marker: string | undefined;
        for (let page = 0; page < 50; page++) {
            const r = this.rds("DescribeDBSnapshots", { DBInstanceIdentifier: this.id, SnapshotType: snapshotType, MaxRecords: 100, Marker: marker }, true);
            out.push(...children(child(r, "DBSnapshots"), "DBSnapshot").map(parseDBSnapshot));
            marker = text(r, "Marker");
            if (!marker) break;
        }
        return out;
    }

    /**
     * Creates a manual snapshot of the instance.
     * Args: snapshot_id (default `<db_instance_identifier>-snapshot-<time>`), description.
     */
    @action("create-snapshot")
    createSnapshot(args?: Args): void {
        this.instanceForAction();
        const snapshotId = (args?.snapshot_id as string) || `${this.id}-snapshot-${Date.now()}`;
        const tags: Record<string, string> = { CreatedBy: "monk-rds-entity" };
        if (args?.description) tags.Description = String(args.description);
        const { resource, adopted } = ensureCreated<DBSnapshot>({ // adoption: ok an action's new snapshot; one found first is an error
            find: () => this.describeSnapshot(snapshotId),
            create: () => {
                const r = this.rds("CreateDBSnapshot", { DBInstanceIdentifier: this.id, DBSnapshotIdentifier: snapshotId, ...tagParams(tags) }, false);
                const n = child(r, "DBSnapshot");
                return n ? parseDBSnapshot(n) : { db_snapshot_identifier: snapshotId, status: "creating" };
            },
            what: `snapshot ${snapshotId}`,
        });
        if (adopted) throw new Error(`snapshot ${snapshotId} already exists (${resource.status})`);
        cli.output(`creating snapshot ${snapshotId} of RDS instance ${this.id} (${resource.status ?? "creating"}); see list-snapshots for its progress`);
    }

    /**
     * Lists the instance's snapshots, newest first.
     * Args: limit (default 10), snapshot_type (manual, automated, shared).
     */
    @action("list-snapshots")
    listSnapshots(args?: Args): void {
        const limit = Number(args?.limit) || 10;
        const snapshots = this.listSnapshotsOf(args?.snapshot_type as string | undefined);
        snapshots.sort((a, b) => (b.snapshot_create_time ?? "").localeCompare(a.snapshot_create_time ?? ""));
        cli.output(`Snapshots of ${this.id}: ${snapshots.length}${snapshots.length > limit ? ` (showing ${limit})` : ""}`);
        for (const s of snapshots.slice(0, limit)) {
            const progress = s.percent_progress !== undefined && s.percent_progress < 100 ? `, ${s.percent_progress}%` : "";
            cli.output(`- ${s.db_snapshot_identifier}: ${s.status ?? "unknown"}${progress}, ${s.snapshot_type ?? "manual"}, created ${s.snapshot_create_time ?? "N/A"}, ${s.allocated_storage ?? 0} GB`);
        }
    }

    /** Shows one snapshot. Args: snapshot_id (required). */
    @action("describe-snapshot")
    describeSnapshotAction(args?: Args): void {
        const snapshotId = args?.snapshot_id as string | undefined;
        if (!snapshotId) throw new Error("'snapshot_id' is required, e.g. monk do <path>/describe-snapshot snapshot_id=my-snapshot");
        const s = this.describeSnapshot(snapshotId);
        if (!s) throw new Error(`Snapshot ${snapshotId} not found`);
        cli.output(`Snapshot ${s.db_snapshot_identifier}`);
        cli.output(`   Source Instance: ${s.db_instance_identifier}`);
        cli.output(`   Status: ${s.status ?? "unknown"}`);
        cli.output(`   Type: ${s.snapshot_type ?? "manual"}`);
        cli.output(`   Created: ${s.snapshot_create_time ?? "N/A"}`);
        cli.output(`   Engine: ${s.engine ?? "N/A"} ${s.engine_version ?? ""}`);
        cli.output(`   Storage: ${s.allocated_storage ?? 0} GB (${s.storage_type ?? "N/A"})`);
        cli.output(`   Encrypted: ${s.encrypted ? "Yes" : "No"}`);
        if (s.percent_progress !== undefined) cli.output(`   Progress: ${s.percent_progress}%`);
        if (s.db_snapshot_arn) cli.output(`   ARN: ${s.db_snapshot_arn}`);
    }

    /** Deletes a manual snapshot, permanently. Args: snapshot_id (required). */
    @action("delete-snapshot")
    deleteSnapshot(args?: Args): void {
        const snapshotId = args?.snapshot_id as string | undefined;
        if (!snapshotId) throw new Error("'snapshot_id' is required, e.g. monk do <path>/delete-snapshot snapshot_id=my-snapshot");
        const s = this.describeSnapshot(snapshotId);
        if (!s) throw new Error(`Snapshot ${snapshotId} not found`);
        if (s.snapshot_type === "automated") {
            throw new Error("Automated snapshots can't be deleted; they follow backup_retention_period. Only manual snapshots can be deleted.");
        }
        if (deleteIfExists(() => { this.rds("DeleteDBSnapshot", { DBSnapshotIdentifier: snapshotId }, true); })) {
            cli.output(`deleting snapshot ${snapshotId}`);
        } else {
            cli.output(`snapshot ${snapshotId} is already deleted`);
        }
    }

    /**
     * Restores a NEW instance from a snapshot; this instance is not affected,
     * and the new one is not managed by Monk.
     * Args: snapshot_id, target_id (required); instance_class, port,
     * availability_zone, db_subnet_group_name, multi_az, publicly_accessible,
     * storage_type, vpc_security_group_ids (comma-separated).
     */
    @action("restore")
    restoreFromSnapshot(args?: Args): void {
        const snapshotId = args?.snapshot_id as string | undefined;
        const target = (args?.target_id || args?.target_instance_id) as string | undefined;
        if (!snapshotId) throw new Error("'snapshot_id' is required for restore");
        if (!target) throw new Error("'target_id' is required for restore");
        if (!validateDBInstanceIdentifier(target)) throw new Error(`Invalid DB instance identifier: ${target}`);
        const s = this.describeSnapshot(snapshotId);
        if (!s) throw new Error(`Snapshot ${snapshotId} not found`);
        if (s.status !== "available") throw new Error(`Snapshot ${snapshotId} is not available for restore (status: ${s.status})`);
        const bool = (v: unknown) => (v === undefined ? undefined : String(v) === "true");
        const sgs = args?.vpc_security_group_ids ? String(args.vpc_security_group_ids).split(",").map((x) => x.trim()).filter((x) => x) : [];
        const params: Params = {
            DBSnapshotIdentifier: snapshotId,
            DBInstanceIdentifier: target,
            DBInstanceClass: args?.instance_class as string | undefined,
            Port: args?.port ? Number(args.port) : undefined,
            AvailabilityZone: args?.availability_zone as string | undefined,
            DBSubnetGroupName: args?.db_subnet_group_name as string | undefined,
            MultiAZ: bool(args?.multi_az),
            PubliclyAccessible: bool(args?.publicly_accessible),
            StorageType: args?.storage_type as string | undefined,
            ...listParams("VpcSecurityGroupIds", sgs),
            ...tagParams({ RestoredFrom: snapshotId, RestoredBy: "monk-rds-entity" }),
        };
        const { resource, adopted } = ensureCreated<DBInstanceInfo>({ // adoption: ok an action's new instance; one found first is an error
            find: () => this.describeInstance(target),
            create: () => {
                const n = child(this.rds("RestoreDBInstanceFromDBSnapshot", params, false), "DBInstance");
                return n ? parseDBInstance(n) : { identifier: target, securityGroupIds: [], tags: {}, pending: {}, status: "creating" };
            },
            what: `RDS instance ${target}`,
        });
        if (adopted) throw new Error(`Cannot restore: DB instance ${target} already exists`);
        cli.output(`restoring RDS instance ${target} from snapshot ${snapshotId} (${resource.status ?? "creating"}); it is not managed by Monk`);
        cli.output(`check it with: monk do <path>/get-restore-status instance_id=${target}`);
    }

    /** Shows the status of an instance restored with restore. Args: instance_id (required). */
    @action("get-restore-status")
    getRestoreStatus(args?: Args): void {
        const instanceId = (args?.instance_id || args?.target_id) as string | undefined;
        if (!instanceId) throw new Error("'instance_id' is required");
        const inst = this.describeInstance(instanceId);
        if (!inst) throw new Error(`Instance ${instanceId} not found`);
        cli.output(`Instance ${inst.identifier}: ${inst.status ?? "unknown"}`);
        cli.output(`   Engine: ${inst.engine ?? "N/A"} ${inst.engineVersion ?? ""}, class ${inst.instanceClass ?? "N/A"}, ${inst.allocatedStorage ?? 0} GB`);
        cli.output(`   Endpoint: ${inst.endpointAddress ? `${inst.endpointAddress}:${inst.endpointPort}` : "not available yet"}`);
    }

    /** The instance's monthly costs, from list prices and CloudWatch. */
    private estimate(inst: DBInstanceInfo, detailed: boolean): any {
        const d = this.definition;
        const instanceClass = inst.instanceClass || d.db_instance_class;
        const engine = inst.engine || normalizeEngine(d.engine);
        const storage = inst.allocatedStorage ?? d.allocated_storage;
        const storageType = inst.storageType || d.storage_type || "gp2";
        const multiAZ = inst.multiAZ ?? d.multi_az ?? false;
        const rates = fetchRDSRates(this.region, engine, instanceClass, storageType, multiAZ);
        if (rates.instanceHourly === undefined) throw new Error(`no instance price: ${rates.sources.instance}`);

        const instanceMonthly = rates.instanceHourly * HOURS_PER_MONTH;
        const storageMonthly = storage * rates.storagePerGBMonth;
        const iops = storageType === "io1" || storageType === "io2" ? (inst.iops ?? 0) : 0;
        const iopsMonthly = iops * rates.iopsPerMonth;

        const retention = inst.backupRetentionPeriod ?? d.backup_retention_period ?? 0;
        let backupGB = 0;
        let backupRate = 0;
        let backupSource = "automated backups disabled";
        if (retention > 0) {
            const billed = cloudWatchAverage(this.region, inst.identifier, "TotalBackupStorageBilled");
            const b = fetchBackupRate(this.region, engine);
            backupRate = b.rate;
            backupGB = billed ? billed / 1073741824 : 0;
            backupSource = billed ? `CloudWatch TotalBackupStorageBilled; rate: ${b.source}` : "backup storage within the free allowance, or not reported by CloudWatch";
        }
        const backupMonthly = backupGB * backupRate;
        const total = instanceMonthly + storageMonthly + iopsMonthly + backupMonthly;
        const round = (x: number) => Math.round(x * 100) / 100;
        if (!detailed) return { total };

        const metric = (m: string) => cloudWatchAverage(this.region, inst.identifier, m);
        const outAvg = metric("NetworkTransmitThroughput");
        const outGB = outAvg ? (outAvg * 30 * 24 * 3600) / 1073741824 : 0;
        return {
            db_instance_identifier: inst.identifier,
            region: this.region,
            summary: {
                instance_class: instanceClass,
                engine,
                allocated_storage_gb: storage,
                storage_type: storageType,
                multi_az: multiAZ,
                estimated_monthly_cost_usd: round(total),
            },
            instance_costs: { hourly_rate: rates.instanceHourly, hours_per_month: HOURS_PER_MONTH, monthly_cost_usd: round(instanceMonthly), source: rates.sources.instance },
            storage_costs: { allocated_gb: storage, rate_per_gb_month: rates.storagePerGBMonth, monthly_cost_usd: round(storageMonthly), source: rates.sources.storage },
            iops_costs: { provisioned_iops: iops, rate_per_iops_month: rates.iopsPerMonth, monthly_cost_usd: round(iopsMonthly), note: iops ? rates.sources.iops : "IOPS included with gp2/gp3 baseline" },
            backup_costs: { retention_days: retention, billed_gb: round(backupGB), rate_per_gb_month: backupRate, monthly_cost_usd: round(backupMonthly), source: backupSource },
            network_out: {
                gb_last_30_days: round(outGB),
                note: `not in the total: all traffic the instance sent (CloudWatch NetworkTransmitThroughput), most of it usually free inside the VPC; internet egress is $${LIST_PRICES.transferOutGB}/GB`,
            },
            cloudwatch_last_30_days: {
                cpu_utilization_avg: metric("CPUUtilization"),
                database_connections_avg: metric("DatabaseConnections"),
            },
            disclaimer: "On-demand prices from the AWS Price List API; reserved instances, savings plans, extra gp3 IOPS/throughput and data transfer are not included.",
        };
    }

    /**
     * Detailed monthly cost estimate: instance hours (AWS Price List API),
     * storage, provisioned IOPS and billed backup storage (CloudWatch).
     */
    @action("get-cost-estimate")
    getCostEstimate(_args?: Args): void {
        const inst = this.instanceForAction();
        cli.output(`RDS Cost Estimate:\n${JSON.stringify(this.estimate(inst, true), null, 2)}`);
    }

    /** Monthly cost in Monk's billing format; amount 0 with error when it can't be estimated. */
    @action("costs")
    costs(): void {
        const result = (amount: string, error?: string) => ({
            type: "aws-rds-instance",
            costs: { month: error ? { amount, currency: "USD", error } : { amount, currency: "USD" } },
        });
        if (!this.state.db_instance_identifier || this.state.existing) {
            cli.output(JSON.stringify(result("0")));
            return;
        }
        try {
            const inst = this.describeInstance(this.id);
            if (!inst) {
                cli.output(JSON.stringify(result("0")));
                return;
            }
            cli.output(JSON.stringify(result(this.estimate(inst, false).total.toFixed(2))));
        } catch (e) {
            cli.output(JSON.stringify(result("0", errorText(e))));
        }
    }
}
