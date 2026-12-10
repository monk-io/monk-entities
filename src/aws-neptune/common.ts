/**
 * Common types and utilities for AWS Neptune entities: identifiers,
 * defaults, and the EC2 calls for the security groups that guard clusters.
 */

import { XmlNode, errorCode, listOf, sendQuery, textOf, OWNER_TAG } from "./neptune-base.ts";

/**
 * Neptune cluster status values
 */
export type ClusterStatus =
    | 'available'
    | 'backing-up'
    | 'creating'
    | 'deleting'
    | 'failing-over'
    | 'maintenance'
    | 'migrating'
    | 'modifying'
    | 'rebooting'
    | 'resetting-master-credentials'
    | 'renaming'
    | 'starting'
    | 'stopped'
    | 'stopping'
    | 'upgrading';

/**
 * Neptune instance status values
 */
export type InstanceStatus =
    | 'available'
    | 'backing-up'
    | 'creating'
    | 'deleting'
    | 'failed'
    | 'maintenance'
    | 'modifying'
    | 'rebooting'
    | 'renaming'
    | 'resetting-master-credentials'
    | 'starting'
    | 'stopped'
    | 'stopping'
    | 'storage-optimization'
    | 'upgrading';

/**
 * Neptune instance classes
 */
export type InstanceClass =
    | 'db.r5.large'
    | 'db.r5.xlarge'
    | 'db.r5.2xlarge'
    | 'db.r5.4xlarge'
    | 'db.r5.8xlarge'
    | 'db.r5.12xlarge'
    | 'db.r5.16xlarge'
    | 'db.r5.24xlarge'
    | 'db.r6g.large'
    | 'db.r6g.xlarge'
    | 'db.r6g.2xlarge'
    | 'db.r6g.4xlarge'
    | 'db.r6g.8xlarge'
    | 'db.r6g.12xlarge'
    | 'db.r6g.16xlarge'
    | 'db.t3.medium'
    | 'db.t4g.medium'
    | 'db.serverless';

/** Cluster statuses from which a cluster won't become available by itself. */
export const CLUSTER_FAILED = ['inaccessible-encryption-credentials', 'incompatible-parameters', 'migration-failed', 'failed'];

/** Instance statuses from which an instance won't become available by itself. */
export const INSTANCE_FAILED = [
    'failed', 'incompatible-network', 'incompatible-option-group', 'incompatible-parameters',
    'incompatible-restore', 'inaccessible-encryption-credentials', 'restore-error', 'storage-full',
];

/**
 * Validates a Neptune cluster identifier: 1-63 letters, digits and hyphens,
 * starting with a letter, not ending with a hyphen nor holding two in a row.
 */
export function validateClusterIdentifier(identifier: string): boolean {
    if (!identifier || identifier.length < 1 || identifier.length > 63) {
        return false;
    }
    if (!/^[a-zA-Z]/.test(identifier)) {
        return false;
    }
    if (!/^[a-zA-Z0-9-]+$/.test(identifier)) {
        return false;
    }
    if (identifier.endsWith('-') || identifier.includes('--')) {
        return false;
    }
    return true;
}

/**
 * Validates a Neptune instance identifier (same rules as a cluster's).
 */
export function validateInstanceIdentifier(identifier: string): boolean {
    return validateClusterIdentifier(identifier);
}

/**
 * Default port for Neptune
 */
export const NEPTUNE_DEFAULT_PORT = 8182;

/**
 * Default engine for Neptune
 */
export const NEPTUNE_ENGINE = 'neptune';

// ==================== EC2: security groups ====================

/** One ingress rule of a security group. */
export interface IngressRule {
    protocol: string;
    fromPort?: number;
    toPort?: number;
    cidrs: string[];
    groupIds: string[];
}

/** A security group as DescribeSecurityGroups reports it. */
export interface SecurityGroup {
    id: string;
    name: string;
    vpcId?: string;
    tags: Record<string, string>;
    ingress: IngressRule[];
}

/** Sends one EC2 call; see sendQuery for what is retried. */
export function ec2(region: string, action: string, params: Record<string, string>, idempotent: boolean): XmlNode {
    return sendQuery("ec2", region, "2016-11-15", action, params, idempotent);
}

/** Converts a single IPv4 address to CIDR notation: 192.168.1.1 -> 192.168.1.1/32. */
export function normalizeToCidr(ipOrCidr: string): string {
    const s = ipOrCidr.trim();
    if (s.includes('/')) return s;
    if (/^(\d{1,3}\.){3}\d{1,3}$/.test(s)) return `${s}/32`;
    return s;
}

function parseSecurityGroup(item: XmlNode): SecurityGroup {
    const tags: Record<string, string> = {};
    for (const t of listOf(item, "tagSet")) {
        const k = textOf(t, "key");
        if (k !== undefined) tags[k] = textOf(t, "value") ?? "";
    }
    const ingress: IngressRule[] = listOf(item, "ipPermissions").map((p) => {
        const from = textOf(p, "fromPort");
        const to = textOf(p, "toPort");
        return {
            protocol: textOf(p, "ipProtocol") ?? "",
            fromPort: from !== undefined ? parseInt(from, 10) : undefined,
            toPort: to !== undefined ? parseInt(to, 10) : undefined,
            cidrs: listOf(p, "ipRanges").map((r) => textOf(r, "cidrIp") ?? "").filter((c) => c !== ""),
            groupIds: listOf(p, "groups").map((g) => textOf(g, "groupId") ?? "").filter((g) => g !== ""),
        };
    });
    return {
        id: textOf(item, "groupId") ?? "",
        name: textOf(item, "groupName") ?? "",
        vpcId: textOf(item, "vpcId"),
        tags,
        ingress,
    };
}

/** The security groups DescribeSecurityGroups gives for params. */
export function describeSecurityGroups(region: string, params: Record<string, string>): SecurityGroup[] {
    const groups: SecurityGroup[] = [];
    let token: string | undefined;
    for (let page = 0; page < 50; page++) {
        const p: Record<string, string> = { ...params };
        if (token) p.NextToken = token;
        const result = ec2(region, "DescribeSecurityGroups", p, true);
        groups.push(...listOf(result, "securityGroupInfo").map(parseSecurityGroup));
        token = textOf(result, "nextToken");
        if (!token) break;
    }
    return groups;
}

/** The security group with this ID, or undefined if there is none. */
export function getSecurityGroup(region: string, groupId: string): SecurityGroup | undefined {
    try {
        return describeSecurityGroups(region, { "GroupId.1": groupId })[0];
    } catch (e) {
        if (errorCode(e) === "InvalidGroup.NotFound" || errorCode(e) === "InvalidGroupId.Malformed") return undefined;
        throw e;
    }
}

/** The ID of the account's default VPC in region, if it has one. */
export function getDefaultVpc(region: string): string | undefined {
    const result = ec2(region, "DescribeVpcs", { "Filter.1.Name": "isDefault", "Filter.1.Value.1": "true" }, true);
    return textOf(listOf(result, "vpcSet")[0], "vpcId");
}

/** The ID of the VPC whose Name tag is vpcName, if there is one. */
export function findVpcByName(region: string, vpcName: string): string | undefined {
    const result = ec2(region, "DescribeVpcs", { "Filter.1.Name": "tag:Name", "Filter.1.Value.1": vpcName }, true);
    return textOf(listOf(result, "vpcSet")[0], "vpcId");
}

/** The security group named groupName in vpcId, if there is one. */
export function findSecurityGroupByName(region: string, groupName: string, vpcId: string | undefined): SecurityGroup | undefined {
    const params: Record<string, string> = { "Filter.1.Name": "group-name", "Filter.1.Value.1": groupName };
    if (vpcId) {
        params["Filter.2.Name"] = "vpc-id";
        params["Filter.2.Value.1"] = vpcId;
    }
    return describeSecurityGroups(region, params)[0];
}

/**
 * Creates a security group in vpcId (the default VPC when not given),
 * tagged with its owner. Not resent: use with ensureCreated.
 */
export function createSecurityGroup(region: string, groupName: string, groupDescription: string, vpcId: string | undefined, owner: string): string {
    const params: Record<string, string> = {
        GroupName: groupName,
        GroupDescription: groupDescription,
        "TagSpecification.1.ResourceType": "security-group",
        "TagSpecification.1.Tag.1.Key": OWNER_TAG,
        "TagSpecification.1.Tag.1.Value": owner,
    };
    if (vpcId) params.VpcId = vpcId;
    const groupId = textOf(ec2(region, "CreateSecurityGroup", params, false), "groupId");
    if (!groupId) throw new Error("CreateSecurityGroup answered without a groupId");
    return groupId;
}

/**
 * Deletes a security group; false if it is gone already. Throws
 * DependencyViolation while something (a cluster's network interfaces)
 * still uses it.
 */
export function deleteSecurityGroup(region: string, groupId: string): boolean {
    try {
        ec2(region, "DeleteSecurityGroup", { GroupId: groupId }, true);
        return true;
    } catch (e) {
        if (errorCode(e) === "InvalidGroup.NotFound") return false;
        throw e;
    }
}

function ingressParams(groupId: string, port: number, cidrs: string[], groupIds: string[]): Record<string, string> {
    const params: Record<string, string> = { GroupId: groupId };
    let i = 1;
    const add = (key: string, value: string) => {
        const base = `IpPermissions.${i}`;
        params[`${base}.IpProtocol`] = "tcp";
        params[`${base}.FromPort`] = String(port);
        params[`${base}.ToPort`] = String(port);
        params[`${base}.${key}`] = value;
        i++;
    };
    for (const c of cidrs) add("IpRanges.1.CidrIp", c);
    for (const g of groupIds) add("Groups.1.GroupId", g);
    return params;
}

/** Allows TCP to port from cidrs and groupIds; rules there already are fine. */
export function authorizeSecurityGroupIngress(region: string, groupId: string, port: number, cidrs: string[], groupIds: string[]): void {
    if (cidrs.length === 0 && groupIds.length === 0) return;
    try {
        ec2(region, "AuthorizeSecurityGroupIngress", ingressParams(groupId, port, cidrs, groupIds), true);
    } catch (e) {
        if (errorCode(e) !== "InvalidPermission.Duplicate") throw e;
    }
}

/** Removes the TCP rules to port from cidrs and groupIds; rules gone already are fine. */
export function revokeSecurityGroupIngress(region: string, groupId: string, port: number, cidrs: string[], groupIds: string[]): void {
    if (cidrs.length === 0 && groupIds.length === 0) return;
    try {
        ec2(region, "RevokeSecurityGroupIngress", ingressParams(groupId, port, cidrs, groupIds), true);
    } catch (e) {
        if (errorCode(e) !== "InvalidPermission.NotFound") throw e;
    }
}

/** The CIDRs and security groups a group lets in on TCP port. */
export function currentRules(group: SecurityGroup, port: number): { cidrs: string[]; sgIds: string[] } {
    const cidrs: string[] = [];
    const sgIds: string[] = [];
    for (const r of group.ingress) {
        if (r.protocol !== "tcp" || r.fromPort !== port || r.toPort !== port) continue;
        cidrs.push(...r.cidrs);
        sgIds.push(...r.groupIds);
    }
    return { cidrs, sgIds };
}

/**
 * The IDs of the security groups named groupNames: in vpcId, or anywhere
 * if none there has the name.
 */
export function resolveSecurityGroupNames(region: string, groupNames: string[], vpcId: string | undefined): string[] {
    if (groupNames.length === 0) return [];
    const params: Record<string, string> = { "Filter.1.Name": "group-name" };
    groupNames.forEach((n, i) => { params[`Filter.1.Value.${i + 1}`] = n; });
    if (vpcId) {
        const inVpc = describeSecurityGroups(region, { ...params, "Filter.2.Name": "vpc-id", "Filter.2.Value.1": vpcId });
        if (inVpc.length > 0) return inVpc.map((g) => g.id);
    }
    return describeSecurityGroups(region, params).map((g) => g.id);
}

/** Who is let in on a port: CIDR blocks and security group IDs. */
export interface AccessRules {
    cidrs: string[];
    sgIds: string[];
}

/**
 * Makes the group's TCP rules for port exactly the allowed CIDRs and
 * security groups (given by name). Returns what changed.
 */
export function updateSecurityGroupRules(region: string, group: SecurityGroup, port: number, allowedCidrs: string[], allowedSgNames: string[], vpcId: string | undefined): { added: AccessRules; removed: AccessRules } {
    const cidrs = allowedCidrs.map(normalizeToCidr);
    const have = currentRules(group, port);
    const sgIds = resolveSecurityGroupNames(region, allowedSgNames, vpcId ?? group.vpcId);
    if (allowedSgNames.length > 0 && sgIds.length === 0) {
        throw new Error(`None of the security groups ${allowedSgNames.join(", ")} exists`);
    }
    const added = {
        cidrs: cidrs.filter((c) => have.cidrs.indexOf(c) < 0),
        sgIds: sgIds.filter((g) => have.sgIds.indexOf(g) < 0),
    };
    const removed = {
        cidrs: have.cidrs.filter((c) => cidrs.indexOf(c) < 0),
        sgIds: have.sgIds.filter((g) => sgIds.indexOf(g) < 0),
    };
    revokeSecurityGroupIngress(region, group.id, port, removed.cidrs, removed.sgIds);
    authorizeSecurityGroupIngress(region, group.id, port, added.cidrs, added.sgIds);
    return { added, removed };
}

