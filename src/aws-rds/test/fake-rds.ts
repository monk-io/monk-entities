// Fakes of the APIs the aws-rds package calls, for its offline tests:
// RDS (instances, snapshots, subnet groups, tags) and EC2 (security groups,
// the default VPC), both Query APIs answering in XML, plus the AWS Price
// List API and CloudWatch GetMetricStatistics for the cost actions.
//
// Instances take time as in RDS: a create, modify or delete takes `ticks`
// DescribeDBInstances calls to finish. A security group stays in use for
// `sgHold` DeleteSecurityGroup calls after its instance is gone, as RDS's
// network interfaces linger.
import { fakeApi, json, text, Request, Response } from "monk/test";

export const RDS = "https://rds.us-east-1.amazonaws.com";
export const EC2 = "https://ec2.us-east-1.amazonaws.com";
export const PRICING = "https://api.pricing.us-east-1.amazonaws.com";
export const CLOUDWATCH = "https://monitoring.us-east-1.amazonaws.com";
const ACCOUNT = "123456789012";
export const DEFAULT_VPC = "vpc-default";

/** The form body of a Query API request. */
export function form(req: Request): Record<string, string> {
    const out: Record<string, string> = {};
    for (const pair of (req.body ?? "").split("&")) {
        if (!pair) continue;
        const at = pair.indexOf("=");
        const k = decodeURIComponent((at < 0 ? pair : pair.slice(0, at)).replace(/\+/g, " "));
        out[k] = at < 0 ? "" : decodeURIComponent(pair.slice(at + 1).replace(/\+/g, " "));
    }
    return out;
}

function esc(s: string): string {
    return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function members(p: Record<string, string>, name: string): string[] {
    const out: string[] = [];
    for (let i = 1; p[`${name}.member.${i}`] !== undefined; i++) out.push(p[`${name}.member.${i}`]);
    return out;
}

function tagsOf(p: Record<string, string>): Record<string, string> {
    const out: Record<string, string> = {};
    for (let i = 1; p[`Tags.member.${i}.Key`] !== undefined; i++) out[p[`Tags.member.${i}.Key`]] = p[`Tags.member.${i}.Value`] ?? "";
    return out;
}

function rdsOk(action: string, result: string): Response {
    return {
        status: 200,
        headers: { "Content-Type": "text/xml" },
        body: `<${action}Response xmlns="http://rds.amazonaws.com/doc/2014-10-31/">\n  <${action}Result>\n${result}\n  </${action}Result>\n  <ResponseMetadata>\n    <RequestId>r-1</RequestId>\n  </ResponseMetadata>\n</${action}Response>\n`,
    };
}

export function rdsFail(status: number, code: string, message: string): Response {
    return {
        status,
        headers: { "Content-Type": "text/xml" },
        body: `<ErrorResponse xmlns="http://rds.amazonaws.com/doc/2014-10-31/">\n  <Error>\n    <Type>Sender</Type>\n    <Code>${code}</Code>\n    <Message>${esc(message)}</Message>\n  </Error>\n  <RequestId>r-1</RequestId>\n</ErrorResponse>\n`,
    };
}

export interface FakeInstance {
    id: string;
    arn: string;
    status: string;
    /** DescribeDBInstances calls until the operation in progress is done. */
    busy: number;
    /** What the instance becomes when it is done: available, or gone. */
    then: "available" | "gone";
    engine: string;
    engineVersion: string;
    instanceClass: string;
    storage: number;
    storageType: string;
    multiAZ: boolean;
    publiclyAccessible: boolean;
    backupRetention: number;
    backupWindow: string;
    maintenanceWindow: string;
    autoMinor: boolean;
    deletionProtection: boolean;
    masterUsername: string;
    password: string;
    dbName?: string;
    port: number;
    subnetGroup: string;
    securityGroups: string[];
    tags: Record<string, string>;
    /** Changes applied when the modify in progress is done. */
    pending: Record<string, string>;
}

export interface FakeSnapshot {
    id: string;
    instance: string;
    status: string;
    type: string;
    created: string;
}

export interface FakeSubnetGroup {
    name: string;
    description: string;
    subnets: string[];
    tags: Record<string, string>;
}

export interface RDSState {
    instances: Map<string, FakeInstance>;
    snapshots: Map<string, FakeSnapshot>;
    subnetGroups: Map<string, FakeSubnetGroup>;
    /** How many describes an operation takes. */
    ticks: number;
    /** The calls that changed something, in order: "CreateDBInstance db1", ... */
    changes: string[];
}

const DEFAULT_SUBNETS = ["subnet-a", "subnet-b"];

function instanceXml(i: FakeInstance): string {
    const pending = Object.entries(i.pending).map(([k, v]) => `<${k}>${esc(v)}</${k}>`).join("");
    const endpoint = i.status === "creating" ? "" :
        `<Endpoint><Address>${i.id}.abc123.us-east-1.rds.amazonaws.com</Address><Port>${i.port}</Port><HostedZoneId>Z2R2ITUGPM61AM</HostedZoneId></Endpoint>`;
    return `      <DBInstance>
        <DBInstanceIdentifier>${i.id}</DBInstanceIdentifier>
        <DBInstanceArn>${i.arn}</DBInstanceArn>
        <DBInstanceClass>${i.instanceClass}</DBInstanceClass>
        <Engine>${i.engine}</Engine>
        <EngineVersion>${i.engineVersion}</EngineVersion>
        <DBInstanceStatus>${i.status}</DBInstanceStatus>
        <MasterUsername>${esc(i.masterUsername)}</MasterUsername>
        ${i.dbName ? `<DBName>${i.dbName}</DBName>` : ""}
        ${endpoint}
        <AllocatedStorage>${i.storage}</AllocatedStorage>
        <StorageType>${i.storageType}</StorageType>
        <InstanceCreateTime>2026-12-10T12:00:00.000Z</InstanceCreateTime>
        <PreferredBackupWindow>${i.backupWindow}</PreferredBackupWindow>
        <BackupRetentionPeriod>${i.backupRetention}</BackupRetentionPeriod>
        <VpcSecurityGroups>${i.securityGroups.map((g) => `<VpcSecurityGroupMembership><VpcSecurityGroupId>${g}</VpcSecurityGroupId><Status>active</Status></VpcSecurityGroupMembership>`).join("")}</VpcSecurityGroups>
        <DBSubnetGroup><DBSubnetGroupName>${i.subnetGroup}</DBSubnetGroupName><VpcId>${DEFAULT_VPC}</VpcId><SubnetGroupStatus>Complete</SubnetGroupStatus></DBSubnetGroup>
        <PreferredMaintenanceWindow>${i.maintenanceWindow}</PreferredMaintenanceWindow>
        <PendingModifiedValues>${pending}</PendingModifiedValues>
        <MultiAZ>${i.multiAZ}</MultiAZ>
        <AutoMinorVersionUpgrade>${i.autoMinor}</AutoMinorVersionUpgrade>
        <PubliclyAccessible>${i.publiclyAccessible}</PubliclyAccessible>
        <StorageEncrypted>false</StorageEncrypted>
        <DeletionProtection>${i.deletionProtection}</DeletionProtection>
        <ListenerEndpoint><Address>listener.example</Address><Port>1</Port></ListenerEndpoint>
        <TagList>${Object.entries(i.tags).map(([k, v]) => `<Tag><Key>${esc(k)}</Key><Value>${esc(v)}</Value></Tag>`).join("")}</TagList>
      </DBInstance>`;
}

function snapshotXml(s: FakeSnapshot, inst?: FakeInstance): string {
    return `      <DBSnapshot>
        <DBSnapshotIdentifier>${s.id}</DBSnapshotIdentifier>
        <DBInstanceIdentifier>${s.instance}</DBInstanceIdentifier>
        <SnapshotCreateTime>${s.created}</SnapshotCreateTime>
        <Engine>${inst?.engine ?? "postgres"}</Engine>
        <EngineVersion>${inst?.engineVersion ?? "16.4"}</EngineVersion>
        <AllocatedStorage>${inst?.storage ?? 20}</AllocatedStorage>
        <Status>${s.status}</Status>
        <SnapshotType>${s.type}</SnapshotType>
        <PercentProgress>${s.status === "available" ? 100 : 40}</PercentProgress>
        <StorageType>gp3</StorageType>
        <Encrypted>false</Encrypted>
        <DBSnapshotArn>arn:aws:rds:us-east-1:${ACCOUNT}:snapshot:${s.id}</DBSnapshotArn>
      </DBSnapshot>`;
}

function subnetGroupXml(g: FakeSubnetGroup): string {
    return `      <DBSubnetGroup>
        <DBSubnetGroupName>${g.name}</DBSubnetGroupName>
        <DBSubnetGroupDescription>${esc(g.description)}</DBSubnetGroupDescription>
        <VpcId>${DEFAULT_VPC}</VpcId>
        <SubnetGroupStatus>Complete</SubnetGroupStatus>
        <Subnets>${g.subnets.map((s) => `<Subnet><SubnetIdentifier>${s}</SubnetIdentifier><SubnetStatus>Active</SubnetStatus></Subnet>`).join("")}</Subnets>
        <DBSubnetGroupArn>arn:aws:rds:us-east-1:${ACCOUNT}:subgrp:${g.name}</DBSubnetGroupArn>
      </DBSubnetGroup>`;
}

/** Moves an instance on by one describe. */
function tick(s: RDSState, i: FakeInstance): void {
    if (i.busy > 0) i.busy--;
    if (i.busy > 0) return;
    if (i.then === "gone") {
        s.instances.delete(i.id);
        return;
    }
    if (i.status !== "available") {
        for (const [k, v] of Object.entries(i.pending)) {
            if (k === "DBInstanceClass") i.instanceClass = v;
            if (k === "AllocatedStorage") i.storage = Number(v);
            if (k === "EngineVersion") i.engineVersion = v;
            if (k === "MultiAZ") i.multiAZ = v === "true";
            if (k === "StorageType") i.storageType = v;
            if (k === "BackupRetentionPeriod") i.backupRetention = Number(v);
        }
        i.pending = {};
        i.status = "available";
    }
}

function resourceTags(s: RDSState, arn: string): Record<string, string> | undefined {
    for (const i of s.instances.values()) if (i.arn === arn) return i.tags;
    for (const g of s.subnetGroups.values()) if (`arn:aws:rds:us-east-1:${ACCOUNT}:subgrp:${g.name}` === arn) return g.tags;
    return undefined;
}

function rdsCall(s: RDSState, ec2: EC2State | undefined, req: Request): Response {
    const p = form(req);
    const action = p.Action;
    const inst = p.DBInstanceIdentifier !== undefined ? s.instances.get(p.DBInstanceIdentifier) : undefined;
    const noInstance = () => rdsFail(404, "DBInstanceNotFound", `DBInstance ${p.DBInstanceIdentifier} not found.`);
    switch (action) {
        case "DescribeDBInstances": {
            if (p.DBInstanceIdentifier !== undefined) {
                if (!inst) return noInstance();
                tick(s, inst);
                if (!s.instances.has(inst.id)) return noInstance();
                return rdsOk(action, `    <DBInstances>\n${instanceXml(inst)}\n    </DBInstances>`);
            }
            return rdsOk(action, `    <DBInstances>\n${[...s.instances.values()].map(instanceXml).join("\n")}\n    </DBInstances>`);
        }
        case "CreateDBInstance": {
            if (inst) return rdsFail(400, "DBInstanceAlreadyExists", "DB instance already exists");
            if (!p.MasterUserPassword) return rdsFail(400, "InvalidParameterValue", "The parameter MasterUserPassword must be provided");
            if (/[\/@" ]/.test(p.MasterUserPassword)) return rdsFail(400, "InvalidParameterValue", "The parameter MasterUserPassword is not a valid password.");
            const sgs = members(p, "VpcSecurityGroupIds");
            for (const g of sgs) if (ec2 && !ec2.groups.has(g)) return rdsFail(400, "InvalidParameterValue", `Invalid security group , groupId= ${g}`);
            const i: FakeInstance = {
                id: p.DBInstanceIdentifier,
                arn: `arn:aws:rds:us-east-1:${ACCOUNT}:db:${p.DBInstanceIdentifier}`,
                status: "creating",
                busy: s.ticks,
                then: "available",
                engine: p.Engine,
                engineVersion: p.EngineVersion ? (p.EngineVersion.includes(".") ? p.EngineVersion : `${p.EngineVersion}.4`) : "16.4",
                instanceClass: p.DBInstanceClass,
                storage: Number(p.AllocatedStorage),
                storageType: p.StorageType ?? "gp2",
                multiAZ: p.MultiAZ === "true",
                publiclyAccessible: p.PubliclyAccessible === "true",
                backupRetention: p.BackupRetentionPeriod !== undefined ? Number(p.BackupRetentionPeriod) : 1,
                backupWindow: p.PreferredBackupWindow ?? "07:00-07:30",
                maintenanceWindow: (p.PreferredMaintenanceWindow ?? "sun:05:00-sun:05:30").toLowerCase(),
                autoMinor: p.AutoMinorVersionUpgrade !== "false",
                deletionProtection: p.DeletionProtection === "true",
                masterUsername: p.MasterUsername,
                password: p.MasterUserPassword,
                dbName: p.DBName,
                port: Number(p.Port ?? 5432),
                subnetGroup: p.DBSubnetGroupName ?? "default",
                securityGroups: sgs.length ? sgs : ["sg-default"],
                tags: tagsOf(p),
                pending: {},
            };
            s.instances.set(i.id, i);
            s.changes.push(`CreateDBInstance ${i.id}`);
            return rdsOk(action, instanceXml(i));
        }
        case "ModifyDBInstance": {
            if (!inst) return noInstance();
            if (inst.status !== "available") return rdsFail(400, "InvalidDBInstanceState", `Database instance is not in available state.`);
            const changed: string[] = [];
            const later = (k: string, v: string | undefined) => {
                if (v === undefined) return;
                inst.pending[k] = v;
                changed.push(k);
            };
            later("DBInstanceClass", p.DBInstanceClass);
            later("AllocatedStorage", p.AllocatedStorage);
            later("EngineVersion", p.EngineVersion);
            later("MultiAZ", p.MultiAZ);
            later("StorageType", p.StorageType);
            later("BackupRetentionPeriod", p.BackupRetentionPeriod);
            if (p.EngineVersion && p.EngineVersion.split(".")[0] !== inst.engineVersion.split(".")[0] && p.AllowMajorVersionUpgrade !== "true") {
                return rdsFail(400, "InvalidParameterCombination", "The AllowMajorVersionUpgrade flag must be present when upgrading to a new major version.");
            }
            const now = (k: string, v: string | undefined, set: (v: string) => void) => {
                if (v === undefined) return;
                set(v);
                changed.push(k);
            };
            now("PreferredBackupWindow", p.PreferredBackupWindow, (v) => { inst.backupWindow = v; });
            now("PreferredMaintenanceWindow", p.PreferredMaintenanceWindow, (v) => { inst.maintenanceWindow = v.toLowerCase(); });
            now("AutoMinorVersionUpgrade", p.AutoMinorVersionUpgrade, (v) => { inst.autoMinor = v === "true"; });
            now("PubliclyAccessible", p.PubliclyAccessible, (v) => { inst.publiclyAccessible = v === "true"; });
            now("DeletionProtection", p.DeletionProtection, (v) => { inst.deletionProtection = v === "true"; });
            now("DBPortNumber", p.DBPortNumber, (v) => { inst.port = Number(v); });
            now("MasterUserPassword", p.MasterUserPassword, (v) => { inst.password = v; inst.pending.MasterUserPassword = "****"; });
            const sgs = members(p, "VpcSecurityGroupIds");
            if (sgs.length) {
                inst.securityGroups = sgs;
                changed.push("VpcSecurityGroupIds");
            }
            if (Object.keys(inst.pending).length > 0) {
                inst.status = "modifying";
                inst.busy = s.ticks;
                inst.then = "available";
            }
            s.changes.push(`ModifyDBInstance ${inst.id} ${changed.join(",")}`);
            return rdsOk(action, instanceXml(inst));
        }
        case "DeleteDBInstance": {
            if (!inst) return noInstance();
            if (inst.status === "deleting") return rdsFail(400, "InvalidDBInstanceState", `Instance ${inst.id} is already being deleted.`);
            if (inst.deletionProtection) return rdsFail(400, "InvalidParameterCombination", "Cannot delete protected DB Instance, please disable deletion protection and try again.");
            if (p.SkipFinalSnapshot !== "true") {
                if (!p.FinalDBSnapshotIdentifier) return rdsFail(400, "InvalidParameterCombination", "FinalDBSnapshotIdentifier is required unless SkipFinalSnapshot is specified.");
                s.snapshots.set(p.FinalDBSnapshotIdentifier, { id: p.FinalDBSnapshotIdentifier, instance: inst.id, status: "available", type: "manual", created: "2026-12-10T13:00:00.000Z" });
            }
            inst.status = "deleting";
            inst.busy = s.ticks;
            inst.then = "gone";
            if (ec2) for (const g of inst.securityGroups) ec2.held.set(g, ec2.sgHold);
            s.changes.push(`DeleteDBInstance ${inst.id}`);
            return rdsOk(action, instanceXml(inst));
        }
        case "ListTagsForResource": {
            const tags = resourceTags(s, p.ResourceName);
            if (!tags) return rdsFail(404, "DBInstanceNotFound", `${p.ResourceName} not found`);
            return rdsOk(action, `    <TagList>${Object.entries(tags).map(([k, v]) => `<Tag><Key>${esc(k)}</Key><Value>${esc(v)}</Value></Tag>`).join("")}</TagList>`);
        }
        case "AddTagsToResource": {
            const tags = resourceTags(s, p.ResourceName);
            if (!tags) return rdsFail(404, "DBInstanceNotFound", `${p.ResourceName} not found`);
            Object.assign(tags, tagsOf(p));
            s.changes.push(`AddTagsToResource ${Object.keys(tagsOf(p)).join(",")}`);
            return rdsOk(action, "");
        }
        case "RemoveTagsFromResource": {
            const tags = resourceTags(s, p.ResourceName);
            if (!tags) return rdsFail(404, "DBInstanceNotFound", `${p.ResourceName} not found`);
            for (const k of members(p, "TagKeys")) delete tags[k];
            s.changes.push(`RemoveTagsFromResource ${members(p, "TagKeys").join(",")}`);
            return rdsOk(action, "");
        }
        case "DescribeDBSnapshots": {
            if (p.DBSnapshotIdentifier !== undefined) {
                const snap = s.snapshots.get(p.DBSnapshotIdentifier);
                if (!snap) return rdsFail(404, "DBSnapshotNotFound", `DBSnapshot ${p.DBSnapshotIdentifier} not found.`);
                if (snap.status === "creating") snap.status = "available";
                return rdsOk(action, `    <DBSnapshots>\n${snapshotXml(snap, s.instances.get(snap.instance))}\n    </DBSnapshots>`);
            }
            const list = [...s.snapshots.values()].filter((x) => (!p.DBInstanceIdentifier || x.instance === p.DBInstanceIdentifier) && (!p.SnapshotType || x.type === p.SnapshotType));
            return rdsOk(action, `    <DBSnapshots>\n${list.map((x) => snapshotXml(x, s.instances.get(x.instance))).join("\n")}\n    </DBSnapshots>`);
        }
        case "CreateDBSnapshot": {
            if (!inst) return noInstance();
            if (s.snapshots.has(p.DBSnapshotIdentifier)) return rdsFail(400, "DBSnapshotAlreadyExists", "Cannot create the snapshot because a snapshot with the identifier already exists.");
            const snap: FakeSnapshot = { id: p.DBSnapshotIdentifier, instance: inst.id, status: "creating", type: "manual", created: "2026-12-10T14:00:00.000Z" };
            s.snapshots.set(snap.id, snap);
            s.changes.push(`CreateDBSnapshot ${snap.id}`);
            return rdsOk(action, snapshotXml(snap, inst));
        }
        case "DeleteDBSnapshot": {
            const snap = s.snapshots.get(p.DBSnapshotIdentifier);
            if (!snap) return rdsFail(404, "DBSnapshotNotFound", `DBSnapshot ${p.DBSnapshotIdentifier} not found.`);
            s.snapshots.delete(snap.id);
            s.changes.push(`DeleteDBSnapshot ${snap.id}`);
            return rdsOk(action, snapshotXml({ ...snap, status: "deleted" }));
        }
        case "RestoreDBInstanceFromDBSnapshot": {
            const snap = s.snapshots.get(p.DBSnapshotIdentifier);
            if (!snap) return rdsFail(404, "DBSnapshotNotFound", `DBSnapshot ${p.DBSnapshotIdentifier} not found.`);
            if (inst) return rdsFail(400, "DBInstanceAlreadyExists", "DB instance already exists");
            const src = s.instances.get(snap.instance);
            const i: FakeInstance = {
                ...(src ?? {} as FakeInstance),
                id: p.DBInstanceIdentifier,
                arn: `arn:aws:rds:us-east-1:${ACCOUNT}:db:${p.DBInstanceIdentifier}`,
                status: "creating",
                busy: s.ticks,
                then: "available",
                instanceClass: p.DBInstanceClass ?? src?.instanceClass ?? "db.t4g.micro",
                securityGroups: members(p, "VpcSecurityGroupIds").length ? members(p, "VpcSecurityGroupIds") : ["sg-default"],
                tags: tagsOf(p),
                pending: {},
            };
            s.instances.set(i.id, i);
            s.changes.push(`RestoreDBInstanceFromDBSnapshot ${i.id}`);
            return rdsOk(action, instanceXml(i));
        }
        case "DescribeDBSubnetGroups": {
            const g = s.subnetGroups.get(p.DBSubnetGroupName);
            if (!g) return rdsFail(404, "DBSubnetGroupNotFoundFault", `DBSubnetGroup ${p.DBSubnetGroupName} not found.`);
            return rdsOk(action, `    <DBSubnetGroups>\n${subnetGroupXml(g)}\n    </DBSubnetGroups>`);
        }
        case "CreateDBSubnetGroup": {
            if (s.subnetGroups.has(p.DBSubnetGroupName)) return rdsFail(400, "DBSubnetGroupAlreadyExists", `The DB subnet group '${p.DBSubnetGroupName}' already exists.`);
            const subnets = members(p, "SubnetIds");
            if (subnets.length < 2) return rdsFail(400, "DBSubnetGroupDoesNotCoverEnoughAZs", "The DB subnet group doesn't meet Availability Zone (AZ) coverage requirement.");
            const g: FakeSubnetGroup = { name: p.DBSubnetGroupName, description: p.DBSubnetGroupDescription, subnets, tags: tagsOf(p) };
            s.subnetGroups.set(g.name, g);
            s.changes.push(`CreateDBSubnetGroup ${g.name}`);
            return rdsOk(action, subnetGroupXml(g));
        }
        case "ModifyDBSubnetGroup": {
            const g = s.subnetGroups.get(p.DBSubnetGroupName);
            if (!g) return rdsFail(404, "DBSubnetGroupNotFoundFault", `DBSubnetGroup ${p.DBSubnetGroupName} not found.`);
            g.subnets = members(p, "SubnetIds");
            if (p.DBSubnetGroupDescription !== undefined) g.description = p.DBSubnetGroupDescription;
            s.changes.push(`ModifyDBSubnetGroup ${g.name}`);
            return rdsOk(action, subnetGroupXml(g));
        }
        case "DeleteDBSubnetGroup": {
            const g = s.subnetGroups.get(p.DBSubnetGroupName);
            if (!g) return rdsFail(404, "DBSubnetGroupNotFoundFault", `DBSubnetGroup ${p.DBSubnetGroupName} not found.`);
            if ([...s.instances.values()].some((i) => i.subnetGroup === g.name)) {
                return rdsFail(400, "InvalidDBSubnetGroupStateFault", `Cannot delete the subnet group '${g.name}' because at least one database instance is still using it.`);
            }
            s.subnetGroups.delete(g.name);
            s.changes.push(`DeleteDBSubnetGroup ${g.name}`);
            return rdsOk(action, "");
        }
    }
    return rdsFail(400, "InvalidAction", `Could not find operation ${action}`);
}

function ec2Ok(action: string, inner: string): Response {
    return {
        status: 200,
        headers: { "Content-Type": "text/xml;charset=UTF-8" },
        body: `<?xml version="1.0" encoding="UTF-8"?>\n<${action}Response xmlns="http://ec2.amazonaws.com/doc/2016-11-15/">\n    <requestId>r-1</requestId>\n${inner}\n</${action}Response>`,
    };
}

export function ec2Fail(code: string, message: string): Response {
    return {
        status: 400,
        headers: { "Content-Type": "text/xml;charset=UTF-8" },
        body: `<?xml version="1.0" encoding="UTF-8"?>\n<Response><Errors><Error><Code>${code}</Code><Message>${esc(message)}</Message></Error></Errors><RequestID>r-1</RequestID></Response>`,
    };
}

export interface FakeRule {
    port: number;
    cidrs: string[];
    groups: string[];
}

export interface FakeGroup {
    id: string;
    name: string;
    vpcId: string;
    tags: Record<string, string>;
    rules: FakeRule[];
}

export interface EC2State {
    groups: Map<string, FakeGroup>;
    next: number;
    /** DeleteSecurityGroup calls a group stays in use for after its instance is deleted. */
    sgHold: number;
    held: Map<string, number>;
    changes: string[];
}

function groupXml(g: FakeGroup): string {
    const perms = g.rules.map((r) => `<item><ipProtocol>tcp</ipProtocol><fromPort>${r.port}</fromPort><toPort>${r.port}</toPort>` +
        `<groups>${r.groups.map((x) => `<item><userId>${ACCOUNT}</userId><groupId>${x}</groupId></item>`).join("")}</groups>` +
        `<ipRanges>${r.cidrs.map((c) => `<item><cidrIp>${c}</cidrIp></item>`).join("")}</ipRanges><ipv6Ranges/><prefixListIds/></item>`).join("");
    return `<item><ownerId>${ACCOUNT}</ownerId><groupId>${g.id}</groupId><groupName>${esc(g.name)}</groupName><groupDescription>x</groupDescription>` +
        `<vpcId>${g.vpcId}</vpcId><ipPermissions>${perms}</ipPermissions>` +
        `<ipPermissionsEgress><item><ipProtocol>-1</ipProtocol><groups/><ipRanges><item><cidrIp>0.0.0.0/0</cidrIp></item></ipRanges></item></ipPermissionsEgress>` +
        `<tagSet>${Object.entries(g.tags).map(([k, v]) => `<item><key>${esc(k)}</key><value>${esc(v)}</value></item>`).join("")}</tagSet></item>`;
}

/** The rules a permissions request names: port, CIDR blocks and source groups. */
function permissions(p: Record<string, string>): { port: number; cidr?: string; group?: string }[] {
    const out: { port: number; cidr?: string; group?: string }[] = [];
    for (let i = 1; p[`IpPermissions.${i}.IpProtocol`] !== undefined; i++) {
        const port = Number(p[`IpPermissions.${i}.FromPort`]);
        for (let j = 1; p[`IpPermissions.${i}.IpRanges.${j}.CidrIp`] !== undefined; j++) out.push({ port, cidr: p[`IpPermissions.${i}.IpRanges.${j}.CidrIp`] });
        for (let j = 1; p[`IpPermissions.${i}.Groups.${j}.GroupId`] !== undefined; j++) out.push({ port, group: p[`IpPermissions.${i}.Groups.${j}.GroupId`] });
    }
    return out;
}

function has(g: FakeGroup, x: { port: number; cidr?: string; group?: string }): boolean {
    return g.rules.some((r) => r.port === x.port && (x.cidr ? r.cidrs.includes(x.cidr) : r.groups.includes(x.group!)));
}

function ec2Call(s: EC2State, rds: RDSState | undefined, req: Request): Response {
    const p = form(req);
    const action = p.Action;
    switch (action) {
        case "DescribeVpcs":
            return ec2Ok(action, `<vpcSet><item><vpcId>${DEFAULT_VPC}</vpcId><cidrBlock>172.31.0.0/16</cidrBlock><isDefault>true</isDefault></item></vpcSet>`);
        case "DescribeSecurityGroups": {
            let list = [...s.groups.values()];
            const ids: string[] = [];
            for (let i = 1; p[`GroupId.${i}`] !== undefined; i++) ids.push(p[`GroupId.${i}`]);
            if (ids.length) {
                for (const id of ids) if (!s.groups.has(id)) return ec2Fail("InvalidGroup.NotFound", `The security group '${id}' does not exist`);
                list = list.filter((g) => ids.includes(g.id));
            }
            for (let f = 1; p[`Filter.${f}.Name`] !== undefined; f++) {
                const values: string[] = [];
                for (let v = 1; p[`Filter.${f}.Value.${v}`] !== undefined; v++) values.push(p[`Filter.${f}.Value.${v}`]);
                const name = p[`Filter.${f}.Name`];
                list = list.filter((g) => name === "group-name" ? values.includes(g.name) : name === "vpc-id" ? values.includes(g.vpcId) : true);
            }
            return ec2Ok(action, `<securityGroupInfo>${list.map(groupXml).join("")}</securityGroupInfo>`);
        }
        case "CreateSecurityGroup": {
            const vpc = p.VpcId ?? DEFAULT_VPC;
            if ([...s.groups.values()].some((g) => g.name === p.GroupName && g.vpcId === vpc)) {
                return ec2Fail("InvalidGroup.Duplicate", `The security group '${p.GroupName}' already exists for VPC '${vpc}'`);
            }
            const tags: Record<string, string> = {};
            for (let i = 1; p[`TagSpecification.1.Tag.${i}.Key`] !== undefined; i++) tags[p[`TagSpecification.1.Tag.${i}.Key`]] = p[`TagSpecification.1.Tag.${i}.Value`];
            const g: FakeGroup = { id: `sg-${String(++s.next).padStart(4, "0")}`, name: p.GroupName, vpcId: vpc, tags, rules: [] };
            s.groups.set(g.id, g);
            s.changes.push(`CreateSecurityGroup ${g.name}`);
            return ec2Ok(action, `<return>true</return><groupId>${g.id}</groupId>`);
        }
        case "AuthorizeSecurityGroupIngress": {
            const g = s.groups.get(p.GroupId);
            if (!g) return ec2Fail("InvalidGroup.NotFound", `The security group '${p.GroupId}' does not exist`);
            const perms = permissions(p);
            if (perms.some((x) => has(g, x))) return ec2Fail("InvalidPermission.Duplicate", "the specified rule already exists");
            for (const x of perms) {
                let r = g.rules.find((r) => r.port === x.port);
                if (!r) g.rules.push(r = { port: x.port, cidrs: [], groups: [] });
                if (x.cidr) r.cidrs.push(x.cidr);
                if (x.group) r.groups.push(x.group);
            }
            s.changes.push(`AuthorizeSecurityGroupIngress ${perms.map((x) => x.cidr ?? x.group).join(",")}`);
            return ec2Ok(action, "<return>true</return>");
        }
        case "RevokeSecurityGroupIngress": {
            const g = s.groups.get(p.GroupId);
            if (!g) return ec2Fail("InvalidGroup.NotFound", `The security group '${p.GroupId}' does not exist`);
            const perms = permissions(p);
            if (perms.some((x) => !has(g, x))) return ec2Fail("InvalidPermission.NotFound", "The specified rule does not exist in this security group.");
            for (const x of perms) {
                const r = g.rules.find((r) => r.port === x.port)!;
                r.cidrs = r.cidrs.filter((c) => c !== x.cidr);
                r.groups = r.groups.filter((c) => c !== x.group);
            }
            g.rules = g.rules.filter((r) => r.cidrs.length || r.groups.length);
            s.changes.push(`RevokeSecurityGroupIngress ${perms.map((x) => x.cidr ?? x.group).join(",")}`);
            return ec2Ok(action, "<return>true</return>");
        }
        case "DeleteSecurityGroup": {
            const g = s.groups.get(p.GroupId);
            if (!g) return ec2Fail("InvalidGroup.NotFound", `The security group '${p.GroupId}' does not exist`);
            const inUse = rds && [...rds.instances.values()].some((i) => i.securityGroups.includes(g.id));
            const hold = s.held.get(g.id) ?? 0;
            if (inUse || hold > 0) {
                if (!inUse) s.held.set(g.id, hold - 1);
                return ec2Fail("DependencyViolation", `resource ${g.id} has a dependent object`);
            }
            s.groups.delete(g.id);
            s.changes.push(`DeleteSecurityGroup ${g.id}`);
            return ec2Ok(action, "<return>true</return>");
        }
    }
    return ec2Fail("InvalidAction", `The action ${action} is not valid for this web service.`);
}

export const rds = fakeApi<RDSState>(RDS, () => {
    const st: RDSState = {
        instances: new Map(),
        snapshots: new Map(),
        subnetGroups: new Map([["default", { name: "default", description: "default", subnets: DEFAULT_SUBNETS, tags: {} }]]),
        ticks: 2,
        changes: [],
    };
    return { state: st, routes: { "POST /": (req) => rdsCall(st, linked.ec2, req) } };
});

export const ec2 = fakeApi<EC2State>(EC2, () => {
    const st: EC2State = { groups: new Map(), next: 0, sgHold: 1, held: new Map(), changes: [] };
    return { state: st, routes: { "POST /": (req) => ec2Call(st, linked.rds, req) } };
});

/**
 * The RDS and EC2 fakes of the running test, so one can look at the other
 * (a security group is in use while an instance has it). Set by link().
 */
const linked: { rds?: RDSState; ec2?: EC2State } = {};

/** Makes the RDS and EC2 fakes of a test see each other. */
export function link(r: RDSState, e: EC2State): void {
    linked.rds = r;
    linked.ec2 = e;
}

/** us-east-1 prices the pricing fake answers with, as the Price List API gave them in December 2026. */
export const PRICES: Record<string, number> = {
    "InstanceUsage:db.t4g.micro": 0.016,
    "Multi-AZUsage:db.t4g.micro": 0.032,
    "InstanceUsage:db.m5.large": 0.178,
    "RDS:GP2-Storage": 0.115,
    "RDS:GP3-Storage": 0.115,
    "RDS:Multi-AZ-GP3-Storage": 0.23,
    "RDS:PIOPS-Storage": 0.125,
    "RDS:PIOPS": 0.10,
    "RDS:ChargedBackupUsage": 0.095,
};

function product(usagetype: string, attrs: Record<string, string>, usd: number): string {
    return JSON.stringify({
        product: { productFamily: attrs.productFamily ?? "Database Instance", attributes: { ...attrs, usagetype } },
        terms: { OnDemand: { "SKU.TERM": { priceDimensions: { "SKU.TERM.DIM": { unit: "Hrs", pricePerUnit: { USD: String(usd) } } } } } },
    });
}

export const pricing = fakeApi(PRICING, () => {
    const state = { requests: [] as Record<string, string>[] };
    return {
        state,
        routes: {
            "POST /": (req: Request) => {
                const b = req.json();
                const f: Record<string, string> = {};
                for (const x of b.Filters ?? []) f[x.Field] = x.Value;
                state.requests.push(f);
                const items: string[] = [];
                if (f.regionCode === "us-east-1") {
                    if (f.instanceType) {
                        const maz = f.deploymentOption === "Multi-AZ";
                        // The real API also lists the reserved-capacity "UnusedBox" product.
                        items.push(product(`UnusedBox:${f.instanceType}`, f, 9.99));
                        const usage = `${maz ? "Multi-AZUsage" : "InstanceUsage"}:${f.instanceType}`;
                        if (PRICES[usage] !== undefined) items.push(product(usage, f, PRICES[usage]));
                    } else if (f.productFamily === "Database Storage") {
                        const vt: Record<string, string> = { "General Purpose": "GP2", "General Purpose-GP3": "GP3" };
                        const key = f.volumeType?.startsWith("Provisioned IOPS") ? "RDS:PIOPS-Storage" : `RDS:${f.deploymentOption === "Multi-AZ" ? "Multi-AZ-" : ""}${vt[f.volumeType] ?? "GP2"}-Storage`;
                        if (PRICES[key] !== undefined) items.push(product(key, f, PRICES[key]));
                    } else if (f.productFamily === "Provisioned IOPS") {
                        items.push(product("RDS:PIOPS", f, PRICES["RDS:PIOPS"]));
                    } else if (f.productFamily === "Storage Snapshot") {
                        items.push(product("RDSCustom:ChargedBackupUsage", f, 0.5));
                        items.push(product("RDS:ChargedBackupUsage", f, PRICES["RDS:ChargedBackupUsage"]));
                    }
                }
                return json(200, { PriceList: items, FormatVersion: "aws_v1" });
            },
        },
    };
});

export const cloudwatch = fakeApi(CLOUDWATCH, () => {
    const state = { averages: {} as Record<string, number>, instances: [] as string[] };
    return {
        state,
        routes: {
            "POST /": (req: Request) => {
                const q = form(req);
                if (q.Action !== "GetMetricStatistics" || q.Namespace !== "AWS/RDS") {
                    return text(400, "<ErrorResponse><Error><Code>InvalidAction</Code></Error></ErrorResponse>");
                }
                state.instances.push(q["Dimensions.member.1.Value"]);
                const avg = state.averages[q.MetricName];
                const points = avg === undefined ? "" : `<member><Timestamp>2026-11-10T00:00:00Z</Timestamp><Average>${avg}</Average><Unit>None</Unit></member>`;
                return text(200, `<GetMetricStatisticsResponse xmlns="http://monitoring.amazonaws.com/doc/2010-08-01/"><GetMetricStatisticsResult><Datapoints>${points}</Datapoints><Label>${q.MetricName}</Label></GetMetricStatisticsResult></GetMetricStatisticsResponse>`);
            },
        },
    };
});
