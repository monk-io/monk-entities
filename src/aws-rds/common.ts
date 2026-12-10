import { XNode, at, bool, child, children, num, rdsTags, text } from "./rds-base.ts";

/**
 * Whether identifier is a valid DB instance identifier: 1-63 letters,
 * digits or hyphens, starting with a letter, without a trailing hyphen or
 * two hyphens in a row.
 */
export function validateDBInstanceIdentifier(identifier: string): boolean {
    if (!identifier || identifier.length > 63) return false;
    if (identifier.endsWith("-") || identifier.includes("--")) return false;
    return /^[a-zA-Z][a-zA-Z0-9-]*$/.test(identifier);
}

/** Whether storageSize (GB) is at least the minimum RDS takes for engine: 20 GB. */
export function validateStorageSize(_engine: string, storageSize: number): boolean {
    return storageSize >= 20;
}

/** The RDS engine identifier for a friendlier name (postgresql → postgres). */
export function normalizeEngine(engine: string): string {
    const engineMap: Record<string, string> = {
        postgresql: "postgres",
        oracle: "oracle-ee",
        sqlserver: "sqlserver-se",
    };
    const e = engine.toLowerCase();
    return engineMap[e] ?? e;
}

/** The port an engine listens on by default. */
export function getDefaultPort(engine: string): number {
    const e = normalizeEngine(engine);
    if (e.startsWith("postgres")) return 5432;
    if (e.startsWith("oracle")) return 1521;
    if (e.startsWith("sqlserver")) return 1433;
    if (e.startsWith("db2")) return 50000;
    return 3306;
}

/** A DB instance, as DescribeDBInstances gives it. */
export interface DBInstanceInfo {
    identifier: string;
    arn?: string;
    status?: string;
    engine?: string;
    engineVersion?: string;
    instanceClass?: string;
    allocatedStorage?: number;
    storageType?: string;
    iops?: number;
    multiAZ?: boolean;
    publiclyAccessible?: boolean;
    backupRetentionPeriod?: number;
    preferredBackupWindow?: string;
    preferredMaintenanceWindow?: string;
    autoMinorVersionUpgrade?: boolean;
    deletionProtection?: boolean;
    storageEncrypted?: boolean;
    masterUsername?: string;
    dbName?: string;
    endpointAddress?: string;
    endpointPort?: number;
    createTime?: string;
    latestRestorableTime?: string;
    securityGroupIds: { id: string; status?: string }[];
    subnetGroup?: string;
    vpcId?: string;
    tags: Record<string, string>;
    /** Changes waiting to be applied, by field name. */
    pending: Record<string, string>;
}

/** A <DBInstance> element as a DBInstanceInfo. */
export function parseDBInstance(n: XNode): DBInstanceInfo {
    const pending: Record<string, string> = {};
    for (const c of children(child(n, "PendingModifiedValues"))) pending[c.name] = c.text;
    return {
        identifier: text(n, "DBInstanceIdentifier") ?? "",
        arn: text(n, "DBInstanceArn"),
        status: text(n, "DBInstanceStatus"),
        engine: text(n, "Engine"),
        engineVersion: text(n, "EngineVersion"),
        instanceClass: text(n, "DBInstanceClass"),
        allocatedStorage: num(text(n, "AllocatedStorage")),
        storageType: text(n, "StorageType"),
        iops: num(text(n, "Iops")),
        multiAZ: bool(text(n, "MultiAZ")),
        publiclyAccessible: bool(text(n, "PubliclyAccessible")),
        backupRetentionPeriod: num(text(n, "BackupRetentionPeriod")),
        preferredBackupWindow: text(n, "PreferredBackupWindow"),
        preferredMaintenanceWindow: text(n, "PreferredMaintenanceWindow"),
        autoMinorVersionUpgrade: bool(text(n, "AutoMinorVersionUpgrade")),
        deletionProtection: bool(text(n, "DeletionProtection")),
        storageEncrypted: bool(text(n, "StorageEncrypted")),
        masterUsername: text(n, "MasterUsername"),
        dbName: text(n, "DBName"),
        endpointAddress: text(n, "Endpoint", "Address"),
        endpointPort: num(text(n, "Endpoint", "Port")),
        createTime: text(n, "InstanceCreateTime"),
        latestRestorableTime: text(n, "LatestRestorableTime"),
        securityGroupIds: children(child(n, "VpcSecurityGroups"), "VpcSecurityGroupMembership").map((m) => ({
            id: text(m, "VpcSecurityGroupId") ?? "",
            status: text(m, "Status"),
        })),
        subnetGroup: text(n, "DBSubnetGroup", "DBSubnetGroupName"),
        vpcId: text(at(n, "DBSubnetGroup"), "VpcId"),
        tags: rdsTags(child(n, "TagList")),
        pending,
    };
}

/** A DB snapshot, as DescribeDBSnapshots gives it. */
export interface DBSnapshot {
    /** Snapshot identifier */
    db_snapshot_identifier?: string;
    /** Source instance identifier */
    db_instance_identifier?: string;
    /** Snapshot creation timestamp */
    snapshot_create_time?: string;
    /** Database engine */
    engine?: string;
    /** Engine version */
    engine_version?: string;
    /** Snapshot status (available, creating, deleting, ...) */
    status?: string;
    /** Allocated storage in GB */
    allocated_storage?: number;
    /** Availability zone */
    availability_zone?: string;
    /** VPC ID */
    vpc_id?: string;
    /** Snapshot type (manual, automated, shared) */
    snapshot_type?: string;
    /** Progress percentage (0-100) */
    percent_progress?: number;
    /** Storage type */
    storage_type?: string;
    /** Whether the snapshot is encrypted */
    encrypted?: boolean;
    /** KMS key ID if encrypted */
    kms_key_id?: string;
    /** Snapshot ARN */
    db_snapshot_arn?: string;
}

/** A <DBSnapshot> element as a DBSnapshot. */
export function parseDBSnapshot(n: XNode): DBSnapshot {
    return {
        db_snapshot_identifier: text(n, "DBSnapshotIdentifier"),
        db_instance_identifier: text(n, "DBInstanceIdentifier"),
        snapshot_create_time: text(n, "SnapshotCreateTime"),
        engine: text(n, "Engine"),
        engine_version: text(n, "EngineVersion"),
        status: text(n, "Status"),
        allocated_storage: num(text(n, "AllocatedStorage")),
        availability_zone: text(n, "AvailabilityZone"),
        vpc_id: text(n, "VpcId"),
        snapshot_type: text(n, "SnapshotType"),
        percent_progress: num(text(n, "PercentProgress")),
        storage_type: text(n, "StorageType"),
        encrypted: bool(text(n, "Encrypted")),
        kms_key_id: text(n, "KmsKeyId"),
        db_snapshot_arn: text(n, "DBSnapshotArn"),
    };
}
