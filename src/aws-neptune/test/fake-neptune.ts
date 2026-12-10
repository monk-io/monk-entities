// A fake of the AWS APIs the aws-neptune package calls: Neptune through the
// RDS Query API (clusters, instances, subnet and cluster parameter groups,
// snapshots, tags) and the EC2 security group calls, both answered in XML
// as AWS answers. Clusters and instances stay "creating" for a few
// Describe calls before they are "available", and "deleting" for a few
// before they are gone, as the real ones do over minutes. A cluster can't
// be deleted while it has instances that aren't being deleted, and a
// security group can't while a cluster uses it.
import { fakeApi, Request, Response, Test } from "monk/test";

export const RDS = "https://rds.us-east-1.amazonaws.com";
export const EC2 = "https://ec2.us-east-1.amazonaws.com";
export const PRICING = "https://api.pricing.us-east-1.amazonaws.com";
export const CLOUDWATCH = "https://monitoring.us-east-1.amazonaws.com";
const ACCOUNT = "123456789012";
const ARN = `arn:aws:rds:us-east-1:${ACCOUNT}`;

export interface FakeCluster {
    id: string;
    status: string;
    polls: number;
    engineVersion: string;
    port: number;
    subnetGroup: string;
    parameterGroup: string;
    securityGroups: string[];
    backupRetention: number;
    deletionProtection: boolean;
    iamAuth: boolean;
    storageType: string;
    logExports: string[];
    serverless?: { min: number; max: number };
    finalSnapshot?: string;
}

export interface FakeInstance {
    id: string;
    cluster: string;
    status: string;
    polls: number;
    instanceClass: string;
    promotionTier: number;
    autoMinor: boolean;
    pendingClass?: string;
}

export interface FakeSecurityGroup {
    id: string;
    name: string;
    vpc: string;
    tags: Record<string, string>;
    rules: { cidr?: string; group?: string; port: number }[];
}

export interface NeptuneState {
    clusters: Map<string, FakeCluster>;
    instances: Map<string, FakeInstance>;
    subnetGroups: Map<string, { name: string; text: string; subnets: string[] }>;
    paramGroups: Map<string, { name: string; family: string; params: Record<string, string> }>;
    snapshots: Map<string, { id: string; cluster: string; kind: string }>;
    /** Tags by ARN. */
    tags: Map<string, Record<string, string>>;
    groups: Map<string, FakeSecurityGroup>;
    /** Subnets the account has, by ID, with their VPC. */
    subnets: Record<string, string>;
    defaultVpc: string;
    /** How many Describe calls a create or delete takes. */
    pollsToChange: number;
    next: number;
    /** The calls that changed something, in order: "CreateDBCluster c1", ... */
    changes: string[];
}

/** The form body of a Query API request. */
export function form(req: Request): Record<string, string> {
    const out: Record<string, string> = {};
    for (const pair of req.body.split("&")) {
        if (!pair) continue;
        const at = pair.indexOf("=");
        const k = decodeURIComponent((at < 0 ? pair : pair.slice(0, at)).replace(/\+/g, " "));
        out[k] = at < 0 ? "" : decodeURIComponent(pair.slice(at + 1).replace(/\+/g, " "));
    }
    return out;
}

function esc(s: string): string {
    return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function ok(action: string, result: string): Response {
    return {
        status: 200,
        headers: { "Content-Type": "text/xml" },
        body: `<${action}Response xmlns="http://rds.amazonaws.com/doc/2014-10-31/">\n  <${action}Result>\n${result}\n  </${action}Result>\n  <ResponseMetadata><RequestId>r-1</RequestId></ResponseMetadata>\n</${action}Response>\n`,
    };
}

function fail(status: number, code: string, message: string): Response {
    return {
        status,
        headers: { "Content-Type": "text/xml" },
        body: `<ErrorResponse xmlns="http://rds.amazonaws.com/doc/2014-10-31/">\n  <Error>\n    <Type>Sender</Type>\n    <Code>${code}</Code>\n    <Message>${esc(message)}</Message>\n  </Error>\n  <RequestId>r-1</RequestId>\n</ErrorResponse>\n`,
    };
}

/** The values of a list param: name.1, name.2, ... */
function list(p: Record<string, string>, name: string): string[] {
    const out: string[] = [];
    for (let i = 1; p[`${name}.${i}`] !== undefined; i++) out.push(p[`${name}.${i}`]);
    return out;
}

function tagsOf(p: Record<string, string>): Record<string, string> {
    const out: Record<string, string> = {};
    for (let i = 1; p[`Tags.Tag.${i}.Key`] !== undefined; i++) out[p[`Tags.Tag.${i}.Key`]] = p[`Tags.Tag.${i}.Value`] ?? "";
    return out;
}

function clusterXml(s: NeptuneState, c: FakeCluster): string {
    const members = [...s.instances.values()].filter((i) => i.cluster === c.id);
    return `<DBCluster>
  <BackupRetentionPeriod>${c.backupRetention}</BackupRetentionPeriod>
  <DBClusterIdentifier>${c.id}</DBClusterIdentifier>
  <DBClusterParameterGroup>${c.parameterGroup}</DBClusterParameterGroup>
  <DBSubnetGroup>${c.subnetGroup}</DBSubnetGroup>
  <Status>${c.status}</Status>
  <Endpoint>${c.id}.cluster-cxyz.us-east-1.neptune.amazonaws.com</Endpoint>
  <ReaderEndpoint>${c.id}.cluster-ro-cxyz.us-east-1.neptune.amazonaws.com</ReaderEndpoint>
  <MultiAZ>false</MultiAZ>
  <Engine>neptune</Engine>
  <EngineVersion>${c.engineVersion}</EngineVersion>
  <Port>${c.port}</Port>
  <PreferredBackupWindow>07:00-07:30</PreferredBackupWindow>
  <PreferredMaintenanceWindow>sun:05:00-sun:05:30</PreferredMaintenanceWindow>
  <DBClusterMembers>${members.map((m, i) => `<DBClusterMember><DBInstanceIdentifier>${m.id}</DBInstanceIdentifier><IsClusterWriter>${i === 0}</IsClusterWriter><DBClusterParameterGroupStatus>in-sync</DBClusterParameterGroupStatus><PromotionTier>${m.promotionTier}</PromotionTier></DBClusterMember>`).join("")}</DBClusterMembers>
  <VpcSecurityGroups>${c.securityGroups.map((g) => `<VpcSecurityGroupMembership><VpcSecurityGroupId>${g}</VpcSecurityGroupId><Status>active</Status></VpcSecurityGroupMembership>`).join("")}</VpcSecurityGroups>
  <HostedZoneId>ZUFXD4SLT2LS7</HostedZoneId>
  <StorageEncrypted>false</StorageEncrypted>
  <DbClusterResourceId>cluster-${c.id.toUpperCase()}</DbClusterResourceId>
  <DBClusterArn>${ARN}:cluster:${c.id}</DBClusterArn>
  <IAMDatabaseAuthenticationEnabled>${c.iamAuth}</IAMDatabaseAuthenticationEnabled>
  <ClusterCreateTime>2026-12-10T10:00:00.000Z</ClusterCreateTime>
  <EnabledCloudwatchLogsExports>${c.logExports.map((l) => `<member>${l}</member>`).join("")}</EnabledCloudwatchLogsExports>
  <DeletionProtection>${c.deletionProtection}</DeletionProtection>
  ${c.serverless ? `<ServerlessV2ScalingConfiguration><MinCapacity>${c.serverless.min}</MinCapacity><MaxCapacity>${c.serverless.max}</MaxCapacity></ServerlessV2ScalingConfiguration>` : ""}
  <StorageType>${c.storageType}</StorageType>
</DBCluster>`;
}

function instanceXml(i: FakeInstance): string {
    const endpoint = i.status === "creating" ? "" : `<Endpoint><Address>${i.id}.cxyz.us-east-1.neptune.amazonaws.com</Address><Port>8182</Port><HostedZoneId>ZUFXD4SLT2LS7</HostedZoneId></Endpoint>`;
    return `<DBInstance>
  <DBInstanceIdentifier>${i.id}</DBInstanceIdentifier>
  <DBInstanceClass>${i.instanceClass}</DBInstanceClass>
  <Engine>neptune</Engine>
  <DBInstanceStatus>${i.status}</DBInstanceStatus>
  ${endpoint}
  <InstanceCreateTime>2026-12-10T10:10:00.000Z</InstanceCreateTime>
  <VpcSecurityGroups><VpcSecurityGroupMembership><VpcSecurityGroupId>sg-x</VpcSecurityGroupId><Status>active</Status></VpcSecurityGroupMembership></VpcSecurityGroups>
  <DBParameterGroups><DBParameterGroup><DBParameterGroupName>default.neptune1.4</DBParameterGroupName><ParameterApplyStatus>in-sync</ParameterApplyStatus></DBParameterGroup></DBParameterGroups>
  <AvailabilityZone>us-east-1a</AvailabilityZone>
  <DBSubnetGroup><DBSubnetGroupName>default</DBSubnetGroupName><VpcId>vpc-default</VpcId><SubnetGroupStatus>Complete</SubnetGroupStatus></DBSubnetGroup>
  <PreferredMaintenanceWindow>sun:05:00-sun:05:30</PreferredMaintenanceWindow>
  <PendingModifiedValues>${i.pendingClass ? `<DBInstanceClass>${i.pendingClass}</DBInstanceClass>` : ""}</PendingModifiedValues>
  <EngineVersion>1.4.8.0</EngineVersion>
  <AutoMinorVersionUpgrade>${i.autoMinor}</AutoMinorVersionUpgrade>
  <DBClusterIdentifier>${i.cluster}</DBClusterIdentifier>
  <DbiResourceId>db-${i.id.toUpperCase()}</DbiResourceId>
  <PromotionTier>${i.promotionTier}</PromotionTier>
  <DBInstanceArn>${ARN}:db:${i.id}</DBInstanceArn>
  <PerformanceInsightsEnabled>false</PerformanceInsightsEnabled>
</DBInstance>`;
}

function subnetGroupXml(s: NeptuneState, g: { name: string; text: string; subnets: string[] }): string {
    return `<DBSubnetGroup><DBSubnetGroupName>${g.name}</DBSubnetGroupName><DBSubnetGroupDescription>${esc(g.text)}</DBSubnetGroupDescription><VpcId>${s.subnets[g.subnets[0]] ?? s.defaultVpc}</VpcId><SubnetGroupStatus>Complete</SubnetGroupStatus><Subnets>${g.subnets.map((id) => `<Subnet><SubnetIdentifier>${id}</SubnetIdentifier><SubnetAvailabilityZone><Name>us-east-1a</Name></SubnetAvailabilityZone><SubnetStatus>Active</SubnetStatus></Subnet>`).join("")}</Subnets><DBSubnetGroupArn>${ARN}:subgrp:${g.name}</DBSubnetGroupArn></DBSubnetGroup>`;
}

function paramGroupXml(g: { name: string; family: string }): string {
    return `<DBClusterParameterGroup><DBClusterParameterGroupName>${g.name}</DBClusterParameterGroupName><DBParameterGroupFamily>${g.family}</DBParameterGroupFamily><Description>x</Description><DBClusterParameterGroupArn>${ARN}:cluster-pg:${g.name}</DBClusterParameterGroupArn></DBClusterParameterGroup>`;
}

/** The parameters a neptune1.4 cluster parameter group has, with their defaults (none: engine default). */
const PARAMETERS = ["neptune_enable_audit_log", "neptune_query_timeout", "neptune_streams", "neptune_lab_mode"];

/** One Describe of something changing moves it along. */
function tick(s: NeptuneState): void {
    for (const c of [...s.clusters.values()]) {
        if (c.status === "creating" && ++c.polls >= s.pollsToChange) c.status = "available";
        if (c.status === "deleting" && ++c.polls >= s.pollsToChange) s.clusters.delete(c.id);
    }
    for (const i of [...s.instances.values()]) {
        if (i.status === "creating" && ++i.polls >= s.pollsToChange) i.status = "available";
        if (i.status === "modifying" && ++i.polls >= s.pollsToChange) {
            i.status = "available";
            if (i.pendingClass) { i.instanceClass = i.pendingClass; i.pendingClass = undefined; }
        }
        if (i.status === "deleting" && ++i.polls >= s.pollsToChange) s.instances.delete(i.id);
    }
}

function rdsCall(s: NeptuneState, req: Request): Response {
    const p = form(req);
    const a = p.Action;
    const change = (what: string) => s.changes.push(`${a} ${what}`);
    switch (a) {
        case "DescribeDBClusters": {
            tick(s);
            const c = s.clusters.get(p.DBClusterIdentifier);
            if (p.DBClusterIdentifier && !c) return fail(404, "DBClusterNotFoundFault", `DBCluster ${p.DBClusterIdentifier} not found.`);
            const all = c ? [c] : [...s.clusters.values()];
            return ok(a, `<DBClusters>${all.map((x) => clusterXml(s, x)).join("")}</DBClusters>`);
        }
        case "CreateDBCluster": {
            const id = p.DBClusterIdentifier;
            if (s.clusters.has(id)) return fail(400, "DBClusterAlreadyExistsFault", "DB Cluster already exists");
            if (p.DBSubnetGroupName && !s.subnetGroups.has(p.DBSubnetGroupName)) return fail(404, "DBSubnetGroupNotFoundFault", `DB subnet group '${p.DBSubnetGroupName}' does not exist.`);
            const c: FakeCluster = {
                id, status: "creating", polls: 0,
                engineVersion: p.EngineVersion ?? "1.4.8.0",
                port: Number(p.Port ?? 8182),
                subnetGroup: p.DBSubnetGroupName ?? "default",
                parameterGroup: p.DBClusterParameterGroupName ?? "default.neptune1.4",
                securityGroups: list(p, "VpcSecurityGroupIds.VpcSecurityGroupId"),
                backupRetention: Number(p.BackupRetentionPeriod ?? 1),
                deletionProtection: p.DeletionProtection === "true",
                iamAuth: p.EnableIAMDatabaseAuthentication === "true",
                storageType: p.StorageType ?? "standard",
                logExports: list(p, "EnableCloudwatchLogsExports.member"),
                serverless: p["ServerlessV2ScalingConfiguration.MinCapacity"] ? { min: Number(p["ServerlessV2ScalingConfiguration.MinCapacity"]), max: Number(p["ServerlessV2ScalingConfiguration.MaxCapacity"]) } : undefined,
            };
            s.clusters.set(id, c);
            s.tags.set(`${ARN}:cluster:${id}`, tagsOf(p));
            change(id);
            return ok(a, clusterXml(s, c));
        }
        case "ModifyDBCluster": {
            const c = s.clusters.get(p.DBClusterIdentifier);
            if (!c) return fail(404, "DBClusterNotFoundFault", `DBCluster ${p.DBClusterIdentifier} not found.`);
            if (c.status !== "available") return fail(400, "InvalidDBClusterStateFault", `DbCluster ${c.id} is not currently in the available state.`);
            if (p.BackupRetentionPeriod) c.backupRetention = Number(p.BackupRetentionPeriod);
            if (p.DeletionProtection) c.deletionProtection = p.DeletionProtection === "true";
            if (p.EnableIAMDatabaseAuthentication) c.iamAuth = p.EnableIAMDatabaseAuthentication === "true";
            if (p.DBClusterParameterGroupName) c.parameterGroup = p.DBClusterParameterGroupName;
            const sgs = list(p, "VpcSecurityGroupIds.VpcSecurityGroupId");
            if (sgs.length > 0) c.securityGroups = sgs;
            const enable = list(p, "CloudwatchLogsExportConfiguration.EnableLogTypes.member");
            const disable = list(p, "CloudwatchLogsExportConfiguration.DisableLogTypes.member");
            c.logExports = c.logExports.filter((l) => disable.indexOf(l) < 0).concat(enable.filter((l) => c.logExports.indexOf(l) < 0));
            change(c.id);
            return ok(a, clusterXml(s, c));
        }
        case "DeleteDBCluster": {
            const c = s.clusters.get(p.DBClusterIdentifier);
            if (!c) return fail(404, "DBClusterNotFoundFault", `DBCluster ${p.DBClusterIdentifier} not found.`);
            if (c.status === "deleting") return fail(400, "InvalidDBClusterStateFault", "Cluster is already being deleted.");
            if (c.deletionProtection) return fail(400, "InvalidParameterCombination", "Cannot delete protected Cluster, please disable deletion protection and try again.");
            if ([...s.instances.values()].some((i) => i.cluster === c.id && i.status !== "deleting")) {
                return fail(400, "InvalidDBClusterStateFault", "Cluster cannot be deleted, it still contains DB instances in non-deleting state.");
            }
            if (p.SkipFinalSnapshot !== "true") {
                if (!p.FinalDBSnapshotIdentifier) return fail(400, "InvalidParameterValue", "FinalDBSnapshotIdentifier is required unless SkipFinalSnapshot is set.");
                s.snapshots.set(p.FinalDBSnapshotIdentifier, { id: p.FinalDBSnapshotIdentifier, cluster: c.id, kind: "manual" });
                c.finalSnapshot = p.FinalDBSnapshotIdentifier;
            }
            c.status = "deleting";
            c.polls = 0;
            change(c.id);
            return ok(a, clusterXml(s, c));
        }
        case "StopDBCluster":
        case "StartDBCluster": {
            const c = s.clusters.get(p.DBClusterIdentifier);
            if (!c) return fail(404, "DBClusterNotFoundFault", `DBCluster ${p.DBClusterIdentifier} not found.`);
            c.status = a === "StopDBCluster" ? "stopped" : "available";
            change(c.id);
            return ok(a, clusterXml(s, c));
        }
        case "FailoverDBCluster": {
            const c = s.clusters.get(p.DBClusterIdentifier);
            if (!c) return fail(404, "DBClusterNotFoundFault", `DBCluster ${p.DBClusterIdentifier} not found.`);
            const target = p.TargetDBInstanceIdentifier;
            if (target) {
                const i = s.instances.get(target);
                if (!i) return fail(404, "DBInstanceNotFound", `DBInstance ${target} not found.`);
                // The writer is the first member: move the target to the front.
                s.instances.delete(target);
                const rest = [...s.instances.entries()];
                s.instances.clear();
                s.instances.set(target, i);
                for (const [k, v] of rest) s.instances.set(k, v);
            }
            change(c.id);
            return ok(a, clusterXml(s, c));
        }
        case "CreateDBClusterSnapshot": {
            const id = p.DBClusterSnapshotIdentifier;
            if (s.snapshots.has(id)) return fail(400, "DBClusterSnapshotAlreadyExistsFault", "Cannot create the snapshot because a snapshot with the identifier already exists.");
            s.snapshots.set(id, { id, cluster: p.DBClusterIdentifier, kind: "manual" });
            change(id);
            return ok(a, `<DBClusterSnapshot><DBClusterSnapshotIdentifier>${id}</DBClusterSnapshotIdentifier><Status>creating</Status></DBClusterSnapshot>`);
        }
        case "DescribeDBClusterSnapshots": {
            const snaps = [...s.snapshots.values()].filter((x) => !p.DBClusterIdentifier || x.cluster === p.DBClusterIdentifier);
            return ok(a, `<DBClusterSnapshots>${snaps.map((x) => `<DBClusterSnapshot><DBClusterSnapshotIdentifier>${x.id}</DBClusterSnapshotIdentifier><DBClusterIdentifier>${x.cluster}</DBClusterIdentifier><Status>available</Status><SnapshotType>${x.kind}</SnapshotType></DBClusterSnapshot>`).join("")}</DBClusterSnapshots>`);
        }
        case "DescribeDBInstances": {
            tick(s);
            if (p.DBInstanceIdentifier) {
                const i = s.instances.get(p.DBInstanceIdentifier);
                if (!i) return fail(404, "DBInstanceNotFound", `DBInstance ${p.DBInstanceIdentifier} not found.`);
                return ok(a, `<DBInstances>${instanceXml(i)}</DBInstances>`);
            }
            const cluster = p["Filters.Filter.1.Name"] === "db-cluster-id" ? p["Filters.Filter.1.Values.Value.1"] : undefined;
            const all = [...s.instances.values()].filter((i) => !cluster || i.cluster === cluster);
            return ok(a, `<DBInstances>${all.map(instanceXml).join("")}</DBInstances>`);
        }
        case "CreateDBInstance": {
            const id = p.DBInstanceIdentifier;
            if (s.instances.has(id)) return fail(400, "DBInstanceAlreadyExists", "DB instance already exists");
            const c = s.clusters.get(p.DBClusterIdentifier);
            if (!c) return fail(404, "DBClusterNotFoundFault", `DBCluster ${p.DBClusterIdentifier} not found.`);
            const i: FakeInstance = { id, cluster: c.id, status: "creating", polls: 0, instanceClass: p.DBInstanceClass, promotionTier: Number(p.PromotionTier ?? 1), autoMinor: p.AutoMinorVersionUpgrade !== "false" };
            s.instances.set(id, i);
            s.tags.set(`${ARN}:db:${id}`, tagsOf(p));
            change(id);
            return ok(a, instanceXml(i));
        }
        case "ModifyDBInstance": {
            const i = s.instances.get(p.DBInstanceIdentifier);
            if (!i) return fail(404, "DBInstanceNotFound", `DBInstance ${p.DBInstanceIdentifier} not found.`);
            if (p.DBInstanceClass) {
                if (p.ApplyImmediately === "true") { i.pendingClass = p.DBInstanceClass; i.status = "modifying"; i.polls = 0; }
                else i.pendingClass = p.DBInstanceClass;
            }
            if (p.PromotionTier) i.promotionTier = Number(p.PromotionTier);
            if (p.AutoMinorVersionUpgrade) i.autoMinor = p.AutoMinorVersionUpgrade === "true";
            change(i.id);
            return ok(a, instanceXml(i));
        }
        case "RebootDBInstance": {
            const i = s.instances.get(p.DBInstanceIdentifier);
            if (!i) return fail(404, "DBInstanceNotFound", `DBInstance ${p.DBInstanceIdentifier} not found.`);
            change(i.id);
            return ok(a, instanceXml(i));
        }
        case "DeleteDBInstance": {
            const i = s.instances.get(p.DBInstanceIdentifier);
            if (!i) return fail(404, "DBInstanceNotFound", `DBInstance ${p.DBInstanceIdentifier} not found.`);
            if (i.status === "deleting") return fail(400, "InvalidDBInstanceState", "Instance is already being deleted.");
            i.status = "deleting";
            i.polls = 0;
            change(i.id);
            return ok(a, instanceXml(i));
        }
        case "ListTagsForResource": {
            const tags = s.tags.get(p.ResourceName);
            if (!tags) return fail(404, "DBClusterNotFoundFault", `Resource ${p.ResourceName} not found.`);
            return ok(a, `<TagList>${Object.entries(tags).map(([k, v]) => `<Tag><Key>${esc(k)}</Key><Value>${esc(v)}</Value></Tag>`).join("")}</TagList>`);
        }
        case "AddTagsToResource": {
            const tags = s.tags.get(p.ResourceName);
            if (!tags) return fail(404, "DBClusterNotFoundFault", `Resource ${p.ResourceName} not found.`);
            Object.assign(tags, tagsOf(p));
            change(p.ResourceName);
            return { status: 200, headers: {}, body: `<AddTagsToResourceResponse><ResponseMetadata><RequestId>r-1</RequestId></ResponseMetadata></AddTagsToResourceResponse>` };
        }
        case "RemoveTagsFromResource": {
            const tags = s.tags.get(p.ResourceName);
            if (!tags) return fail(404, "DBClusterNotFoundFault", `Resource ${p.ResourceName} not found.`);
            for (const k of list(p, "TagKeys.member")) delete tags[k];
            change(p.ResourceName);
            return { status: 200, headers: {}, body: `<RemoveTagsFromResourceResponse><ResponseMetadata><RequestId>r-1</RequestId></ResponseMetadata></RemoveTagsFromResourceResponse>` };
        }
        case "CreateDBSubnetGroup": {
            const name = p.DBSubnetGroupName;
            if (s.subnetGroups.has(name)) return fail(400, "DBSubnetGroupAlreadyExists", `The DB subnet group '${name}' already exists.`);
            const subnets = list(p, "SubnetIds.SubnetIdentifier");
            const missing = subnets.find((x) => !(x in s.subnets));
            if (missing) return fail(400, "InvalidSubnet", `The subnet ${missing} does not exist.`);
            const g = { name, text: p.DBSubnetGroupDescription, subnets };
            s.subnetGroups.set(name, g);
            s.tags.set(`${ARN}:subgrp:${name}`, tagsOf(p));
            change(name);
            return ok(a, subnetGroupXml(s, g));
        }
        case "DescribeDBSubnetGroups": {
            const g = s.subnetGroups.get(p.DBSubnetGroupName);
            if (p.DBSubnetGroupName && !g) return fail(404, "DBSubnetGroupNotFoundFault", `DB subnet group '${p.DBSubnetGroupName}' not found.`);
            const all = g ? [g] : [...s.subnetGroups.values()];
            return ok(a, `<DBSubnetGroups>${all.map((x) => subnetGroupXml(s, x)).join("")}</DBSubnetGroups>`);
        }
        case "ModifyDBSubnetGroup": {
            const g = s.subnetGroups.get(p.DBSubnetGroupName);
            if (!g) return fail(404, "DBSubnetGroupNotFoundFault", `DB subnet group '${p.DBSubnetGroupName}' not found.`);
            g.subnets = list(p, "SubnetIds.SubnetIdentifier");
            if (p.DBSubnetGroupDescription !== undefined) g.text = p.DBSubnetGroupDescription;
            change(g.name);
            return ok(a, subnetGroupXml(s, g));
        }
        case "DeleteDBSubnetGroup": {
            const g = s.subnetGroups.get(p.DBSubnetGroupName);
            if (!g) return fail(404, "DBSubnetGroupNotFoundFault", `DB subnet group '${p.DBSubnetGroupName}' not found.`);
            if ([...s.clusters.values()].some((c) => c.subnetGroup === g.name)) return fail(400, "InvalidDBSubnetGroupStateFault", "Cannot delete the subnet group because at least one database cluster is still using it.");
            s.subnetGroups.delete(g.name);
            change(g.name);
            return { status: 200, headers: {}, body: `<DeleteDBSubnetGroupResponse><ResponseMetadata><RequestId>r-1</RequestId></ResponseMetadata></DeleteDBSubnetGroupResponse>` };
        }
        case "CreateDBClusterParameterGroup": {
            const name = p.DBClusterParameterGroupName;
            if (s.paramGroups.has(name)) return fail(400, "DBParameterGroupAlreadyExists", `Parameter group ${name} already exists`);
            const g = { name, family: p.DBParameterGroupFamily, params: {} };
            s.paramGroups.set(name, g);
            s.tags.set(`${ARN}:cluster-pg:${name}`, tagsOf(p));
            change(name);
            return ok(a, paramGroupXml(g));
        }
        case "DescribeDBClusterParameterGroups": {
            const g = s.paramGroups.get(p.DBClusterParameterGroupName);
            if (p.DBClusterParameterGroupName && !g) return fail(404, "DBParameterGroupNotFound", `DBClusterParameterGroup not found: ${p.DBClusterParameterGroupName}`);
            const all = g ? [g] : [...s.paramGroups.values()];
            return ok(a, `<DBClusterParameterGroups>${all.map(paramGroupXml).join("")}</DBClusterParameterGroups>`);
        }
        case "DescribeDBClusterParameters": {
            const g = s.paramGroups.get(p.DBClusterParameterGroupName);
            if (!g) return fail(404, "DBParameterGroupNotFound", `DBClusterParameterGroup not found: ${p.DBClusterParameterGroupName}`);
            // Two pages, as AWS pages long lists.
            const names = p.Marker === "page-2" ? PARAMETERS.slice(2) : PARAMETERS.slice(0, 2);
            const params = names.map((n) => `<Parameter><ParameterName>${n}</ParameterName>${g.params[n] !== undefined ? `<ParameterValue>${g.params[n]}</ParameterValue>` : ""}<Source>${g.params[n] !== undefined ? "user" : "engine-default"}</Source><IsModifiable>true</IsModifiable><ApplyType>static</ApplyType></Parameter>`).join("");
            return ok(a, `<Parameters>${params}</Parameters>${p.Marker === "page-2" ? "" : "<Marker>page-2</Marker>"}`);
        }
        case "ModifyDBClusterParameterGroup": {
            const g = s.paramGroups.get(p.DBClusterParameterGroupName);
            if (!g) return fail(404, "DBParameterGroupNotFound", `DBClusterParameterGroup not found: ${p.DBClusterParameterGroupName}`);
            for (let i = 1; p[`Parameters.Parameter.${i}.ParameterName`] !== undefined; i++) {
                const n = p[`Parameters.Parameter.${i}.ParameterName`];
                if (PARAMETERS.indexOf(n) < 0) return fail(400, "InvalidParameterValue", `Could not find parameter with name: ${n}`);
                g.params[n] = p[`Parameters.Parameter.${i}.ParameterValue`];
            }
            change(g.name);
            return ok(a, `<DBClusterParameterGroupName>${g.name}</DBClusterParameterGroupName>`);
        }
        case "ResetDBClusterParameterGroup": {
            const g = s.paramGroups.get(p.DBClusterParameterGroupName);
            if (!g) return fail(404, "DBParameterGroupNotFound", `DBClusterParameterGroup not found: ${p.DBClusterParameterGroupName}`);
            if (p.ResetAllParameters === "true") g.params = {};
            for (let i = 1; p[`Parameters.Parameter.${i}.ParameterName`] !== undefined; i++) delete g.params[p[`Parameters.Parameter.${i}.ParameterName`]];
            change(g.name);
            return ok(a, `<DBClusterParameterGroupName>${g.name}</DBClusterParameterGroupName>`);
        }
        case "DeleteDBClusterParameterGroup": {
            const g = s.paramGroups.get(p.DBClusterParameterGroupName);
            if (!g) return fail(404, "DBParameterGroupNotFound", `DBClusterParameterGroup not found: ${p.DBClusterParameterGroupName}`);
            if ([...s.clusters.values()].some((c) => c.parameterGroup === g.name)) return fail(400, "InvalidDBParameterGroupState", "One or more database clusters are still members of this parameter group, so the group cannot be deleted.");
            s.paramGroups.delete(g.name);
            change(g.name);
            return { status: 200, headers: {}, body: `<DeleteDBClusterParameterGroupResponse><ResponseMetadata><RequestId>r-1</RequestId></ResponseMetadata></DeleteDBClusterParameterGroupResponse>` };
        }
    }
    return fail(400, "InvalidAction", `Could not find operation ${a}`);
}

function ec2Ok(action: string, result: string): Response {
    return { status: 200, headers: { "Content-Type": "text/xml" }, body: `<${action}Response xmlns="http://ec2.amazonaws.com/doc/2016-11-15/"><requestId>r-1</requestId>${result}</${action}Response>` };
}

function ec2Fail(code: string, message: string): Response {
    return { status: 400, headers: { "Content-Type": "text/xml" }, body: `<Response><Errors><Error><Code>${code}</Code><Message>${esc(message)}</Message></Error></Errors><RequestID>r-1</RequestID></Response>` };
}

function groupXml(g: FakeSecurityGroup): string {
    const ports = [...new Set(g.rules.map((r) => r.port))];
    const perms = ports.map((port) => {
        const rs = g.rules.filter((r) => r.port === port);
        return `<item><ipProtocol>tcp</ipProtocol><fromPort>${port}</fromPort><toPort>${port}</toPort><groups>${rs.filter((r) => r.group).map((r) => `<item><userId>${ACCOUNT}</userId><groupId>${r.group}</groupId></item>`).join("")}</groups><ipRanges>${rs.filter((r) => r.cidr).map((r) => `<item><cidrIp>${r.cidr}</cidrIp></item>`).join("")}</ipRanges><ipv6Ranges/><prefixListIds/></item>`;
    }).join("");
    const tags = Object.entries(g.tags).map(([k, v]) => `<item><key>${esc(k)}</key><value>${esc(v)}</value></item>`).join("");
    return `<item><ownerId>${ACCOUNT}</ownerId><groupId>${g.id}</groupId><groupName>${esc(g.name)}</groupName><groupDescription>x</groupDescription><ipPermissions>${perms}</ipPermissions><ipPermissionsEgress><item><ipProtocol>-1</ipProtocol><groups/><ipRanges><item><cidrIp>0.0.0.0/0</cidrIp></item></ipRanges></item></ipPermissionsEgress><vpcId>${g.vpc}</vpcId>${tags ? `<tagSet>${tags}</tagSet>` : ""}</item>`;
}

/** The (cidr or group) rules of an Authorize/RevokeSecurityGroupIngress call. */
function rulesOf(p: Record<string, string>): { cidr?: string; group?: string; port: number }[] {
    const out: { cidr?: string; group?: string; port: number }[] = [];
    for (let i = 1; p[`IpPermissions.${i}.IpProtocol`] !== undefined; i++) {
        const port = Number(p[`IpPermissions.${i}.FromPort`]);
        for (let j = 1; p[`IpPermissions.${i}.IpRanges.${j}.CidrIp`] !== undefined; j++) out.push({ cidr: p[`IpPermissions.${i}.IpRanges.${j}.CidrIp`], port });
        for (let j = 1; p[`IpPermissions.${i}.Groups.${j}.GroupId`] !== undefined; j++) out.push({ group: p[`IpPermissions.${i}.Groups.${j}.GroupId`], port });
    }
    return out;
}

function ec2Call(s: NeptuneState, req: Request): Response {
    const p = form(req);
    const a = p.Action;
    switch (a) {
        case "DescribeVpcs": {
            const isDefault = p["Filter.1.Name"] === "isDefault";
            const vpcs = isDefault ? [s.defaultVpc] : (p["Filter.1.Value.1"] === "shop-vpc" ? ["vpc-shop"] : []);
            return ec2Ok(a, `<vpcSet>${vpcs.map((v) => `<item><vpcId>${v}</vpcId><isDefault>${v === s.defaultVpc}</isDefault></item>`).join("")}</vpcSet>`);
        }
        case "DescribeSecurityGroups": {
            let groups = [...s.groups.values()];
            if (p["GroupId.1"]) {
                groups = groups.filter((g) => g.id === p["GroupId.1"]);
                if (groups.length === 0) return ec2Fail("InvalidGroup.NotFound", `The security group '${p["GroupId.1"]}' does not exist`);
            }
            for (let f = 1; p[`Filter.${f}.Name`] !== undefined; f++) {
                const values: string[] = [];
                for (let v = 1; p[`Filter.${f}.Value.${v}`] !== undefined; v++) values.push(p[`Filter.${f}.Value.${v}`]);
                const name = p[`Filter.${f}.Name`];
                groups = groups.filter((g) => values.indexOf(name === "group-name" ? g.name : name === "vpc-id" ? g.vpc : "") >= 0);
            }
            return ec2Ok(a, `<securityGroupInfo>${groups.map(groupXml).join("")}</securityGroupInfo>`);
        }
        case "CreateSecurityGroup": {
            const vpc = p.VpcId ?? s.defaultVpc;
            if ([...s.groups.values()].some((g) => g.name === p.GroupName && g.vpc === vpc)) {
                return ec2Fail("InvalidGroup.Duplicate", `The security group '${p.GroupName}' already exists for VPC '${vpc}'`);
            }
            const id = `sg-${(++s.next).toString().padStart(8, "0")}`;
            const tags: Record<string, string> = {};
            for (let i = 1; p[`TagSpecification.1.Tag.${i}.Key`] !== undefined; i++) tags[p[`TagSpecification.1.Tag.${i}.Key`]] = p[`TagSpecification.1.Tag.${i}.Value`];
            s.groups.set(id, { id, name: p.GroupName, vpc, tags, rules: [] });
            s.changes.push(`${a} ${p.GroupName}`);
            return ec2Ok(a, `<return>true</return><groupId>${id}</groupId>`);
        }
        case "DeleteSecurityGroup": {
            const g = s.groups.get(p.GroupId);
            if (!g) return ec2Fail("InvalidGroup.NotFound", `The security group '${p.GroupId}' does not exist`);
            if ([...s.clusters.values()].some((c) => c.securityGroups.indexOf(g.id) >= 0)) {
                return ec2Fail("DependencyViolation", `resource ${g.id} has a dependent object`);
            }
            s.groups.delete(g.id);
            s.changes.push(`${a} ${g.id}`);
            return ec2Ok(a, "<return>true</return>");
        }
        case "AuthorizeSecurityGroupIngress": {
            const g = s.groups.get(p.GroupId);
            if (!g) return ec2Fail("InvalidGroup.NotFound", `The security group '${p.GroupId}' does not exist`);
            const rules = rulesOf(p);
            if (rules.some((r) => g.rules.some((x) => x.port === r.port && x.cidr === r.cidr && x.group === r.group))) {
                return ec2Fail("InvalidPermission.Duplicate", "the specified rule already exists");
            }
            g.rules.push(...rules);
            s.changes.push(`${a} ${rules.map((r) => r.cidr ?? r.group).join(",")}`);
            return ec2Ok(a, "<return>true</return>");
        }
        case "RevokeSecurityGroupIngress": {
            const g = s.groups.get(p.GroupId);
            if (!g) return ec2Fail("InvalidGroup.NotFound", `The security group '${p.GroupId}' does not exist`);
            const rules = rulesOf(p);
            g.rules = g.rules.filter((x) => !rules.some((r) => x.port === r.port && x.cidr === r.cidr && x.group === r.group));
            s.changes.push(`${a} ${rules.map((r) => r.cidr ?? r.group).join(",")}`);
            return ec2Ok(a, "<return>true</return>");
        }
    }
    return ec2Fail("InvalidAction", `The action ${a} is not valid for this web service.`);
}

export const neptune = fakeApi<NeptuneState>(RDS, () => {
    const st: NeptuneState = {
        clusters: new Map(),
        instances: new Map(),
        subnetGroups: new Map(),
        paramGroups: new Map(),
        snapshots: new Map(),
        tags: new Map(),
        groups: new Map(),
        subnets: { "subnet-a": "vpc-shop", "subnet-b": "vpc-shop", "subnet-c": "vpc-shop" },
        defaultVpc: "vpc-default",
        pollsToChange: 3,
        next: 0,
        changes: [],
    };
    return { state: st, routes: { "POST /": (req) => rdsCall(st, req) } };
});

/**
 * The fake Neptune API, with EC2's security group calls answered from the
 * same state (so a cluster keeps its security group from being deleted),
 * and AWS credentials.
 */
export function useNeptune(t: Test) {
    t.provider("aws", { Access: "AKIAEXAMPLE", Secret: "secret" });
    const api = t.use(neptune);
    t.http.handle(`POST ${EC2}/`, (req) => ec2Call(api.state, req));
    return api;
}

/** A Price List product, as GetProducts gives it (one JSON string per product). */
export function product(family: string, attributes: Record<string, string>, usd: string, unit: string): string {
    return JSON.stringify({
        product: { productFamily: family, attributes },
        terms: { OnDemand: { "T.1": { priceDimensions: { "T.1.1": { unit, pricePerUnit: { USD: usd } } } } } },
    });
}
