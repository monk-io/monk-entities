import { ensureOwned } from "monkec/resilience";
import { awsErrorCode, children, child, ec2Call, text, XNode, Params, OWNER_TAG } from "./rds-base.ts";

/** A VPC security group, as DescribeSecurityGroups gives it. */
export interface SecurityGroupInfo {
    id: string;
    name: string;
    vpcId?: string;
    tags: Record<string, string>;
    /** Ingress rules: protocol, ports, CIDR blocks and source group IDs. */
    ingress: { protocol: string; fromPort?: number; toPort?: number; cidrs: string[]; groupIds: string[] }[];
}

/** "1.2.3.4" becomes "1.2.3.4/32"; CIDR blocks stay as they are. */
export function normalizeToCidr(ipOrCidr: string): string {
    const s = ipOrCidr.trim();
    if (s.includes("/")) return s;
    if (/^(\d{1,3}\.){3}\d{1,3}$/.test(s)) return `${s}/32`;
    return s;
}

function items(n: XNode | undefined, list: string): XNode[] {
    return children(child(n, list), "item");
}

function parseGroup(item: XNode): SecurityGroupInfo {
    const tags: Record<string, string> = {};
    for (const t of items(item, "tagSet")) {
        const k = text(t, "key");
        if (k !== undefined) tags[k] = text(t, "value") ?? "";
    }
    return {
        id: text(item, "groupId") ?? "",
        name: text(item, "groupName") ?? "",
        vpcId: text(item, "vpcId"),
        tags,
        ingress: items(item, "ipPermissions").map((p) => ({
            protocol: text(p, "ipProtocol") ?? "",
            fromPort: text(p, "fromPort") !== undefined ? Number(text(p, "fromPort")) : undefined,
            toPort: text(p, "toPort") !== undefined ? Number(text(p, "toPort")) : undefined,
            cidrs: items(p, "ipRanges").map((r) => text(r, "cidrIp") ?? "").filter((c) => c),
            groupIds: items(p, "groups").map((g) => text(g, "groupId") ?? "").filter((g) => g),
        })),
    };
}

function describeGroups(region: string, params: Params): SecurityGroupInfo[] {
    return items(ec2Call(region, "DescribeSecurityGroups", params, true), "securityGroupInfo").map(parseGroup);
}

/** The region's default VPC, if it has one. */
export function getDefaultVpc(region: string): string | undefined {
    const resp = ec2Call(region, "DescribeVpcs", { "Filter.1.Name": "isDefault", "Filter.1.Value.1": "true" }, true);
    return text(items(resp, "vpcSet")[0], "vpcId");
}

/** A security group by ID; undefined if it doesn't exist. */
export function describeSecurityGroup(region: string, groupId: string): SecurityGroupInfo | undefined {
    try {
        return describeGroups(region, { "GroupId.1": groupId })[0];
    } catch (e) {
        if (awsErrorCode(e) === "InvalidGroup.NotFound" || awsErrorCode(e) === "InvalidGroupId.NotFound") return undefined;
        throw e;
    }
}

/** A security group by name in vpcId (the default VPC when not given). */
export function findSecurityGroupByName(region: string, groupName: string, vpcId?: string): SecurityGroupInfo | undefined {
    const vpc = vpcId || getDefaultVpc(region);
    const params: Params = { "Filter.1.Name": "group-name", "Filter.1.Value.1": groupName };
    if (vpc) {
        params["Filter.2.Name"] = "vpc-id";
        params["Filter.2.Value.1"] = vpc;
    }
    return describeGroups(region, params)[0];
}

/**
 * IDs of the security groups with these names, in vpcId (the default VPC
 * when not given); if none is found there, in any VPC.
 */
export function resolveSecurityGroupNames(region: string, groupNames: string[], vpcId?: string): string[] {
    if (groupNames.length === 0) return [];
    const params: Params = { "Filter.1.Name": "group-name" };
    groupNames.forEach((name, i) => { params[`Filter.1.Value.${i + 1}`] = name; });
    const vpc = vpcId || getDefaultVpc(region);
    if (vpc) {
        const inVpc = describeGroups(region, { ...params, "Filter.2.Name": "vpc-id", "Filter.2.Value.1": vpc });
        if (inVpc.length > 0) return inVpc.map((g) => g.id);
    }
    return describeGroups(region, params).map((g) => g.id);
}

/**
 * Finds the security group named groupName, or creates it tagged with
 * owner. A group found is this entity's own (owned) only if it carries
 * that owner tag: one made by an earlier run whose answer was lost. One
 * someone else made is refused unless adopt, and is then used as it is.
 */
export function ensureSecurityGroup(region: string, groupName: string, groupDescription: string, owner: string, vpcId?: string, adopt?: boolean): { id: string; owned: boolean } {
    const { resource, existing } = ensureOwned<SecurityGroupInfo>({
        find: () => findSecurityGroupByName(region, groupName, vpcId),
        create: () => {
            const resp = ec2Call(region, "CreateSecurityGroup", {
                GroupName: groupName,
                GroupDescription: groupDescription,
                VpcId: vpcId,
                "TagSpecification.1.ResourceType": "security-group",
                "TagSpecification.1.Tag.1.Key": OWNER_TAG,
                "TagSpecification.1.Tag.1.Value": owner,
            }, false);
            const id = text(resp, "groupId");
            if (!id) throw new Error(`CreateSecurityGroup ${groupName} answered without a group ID`);
            return { id, name: groupName, vpcId, tags: { [OWNER_TAG]: owner }, ingress: [] };
        },
        ownerOf: (g) => g.tags[OWNER_TAG],
        owner,
        adopt,
        what: `security group ${groupName}`,
    });
    return { id: resource.id, owned: !existing };
}

function permissionParams(groupId: string, protocol: string, port: number, cidrs: string[], groupIds: string[]): Params {
    const params: Params = { GroupId: groupId };
    let i = 1;
    for (const cidr of cidrs) {
        params[`IpPermissions.${i}.IpProtocol`] = protocol;
        params[`IpPermissions.${i}.FromPort`] = port;
        params[`IpPermissions.${i}.ToPort`] = port;
        params[`IpPermissions.${i}.IpRanges.1.CidrIp`] = normalizeToCidr(cidr);
        i++;
    }
    for (const g of groupIds) {
        params[`IpPermissions.${i}.IpProtocol`] = protocol;
        params[`IpPermissions.${i}.FromPort`] = port;
        params[`IpPermissions.${i}.ToPort`] = port;
        params[`IpPermissions.${i}.Groups.1.GroupId`] = g;
        i++;
    }
    return params;
}

/** Allows TCP on port from cidrs and groups; rules that exist already are fine. */
export function authorizeIngress(region: string, groupId: string, port: number, cidrs: string[], groupIds: string[] = []): void {
    if (cidrs.length === 0 && groupIds.length === 0) return;
    try {
        ec2Call(region, "AuthorizeSecurityGroupIngress", permissionParams(groupId, "tcp", port, cidrs, groupIds), true);
    } catch (e) {
        if (awsErrorCode(e) !== "InvalidPermission.Duplicate") throw e;
    }
}

/** Removes TCP rules on port from cidrs and groups; rules already gone are fine. */
export function revokeIngress(region: string, groupId: string, port: number, cidrs: string[], groupIds: string[] = []): void {
    if (cidrs.length === 0 && groupIds.length === 0) return;
    try {
        ec2Call(region, "RevokeSecurityGroupIngress", permissionParams(groupId, "tcp", port, cidrs, groupIds), true);
    } catch (e) {
        if (awsErrorCode(e) !== "InvalidPermission.NotFound") throw e;
    }
}

/** The CIDR blocks and source groups a group lets in on TCP port. */
export function currentIngress(group: SecurityGroupInfo, port: number): { cidrs: string[]; groupIds: string[] } {
    const cidrs: string[] = [];
    const groupIds: string[] = [];
    for (const p of group.ingress) {
        if (p.protocol !== "tcp" || p.fromPort !== port || p.toPort !== port) continue;
        cidrs.push(...p.cidrs);
        groupIds.push(...p.groupIds);
    }
    return { cidrs, groupIds };
}

/**
 * Brings a group's TCP rules on port to exactly the given CIDR blocks and
 * security groups (by name): rules on that port not asked for are removed.
 */
export function syncIngress(region: string, groupId: string, port: number, allowedCidrs: string[], allowedGroupNames: string[], vpcId?: string): { added: number; removed: number } {
    const group = describeSecurityGroup(region, groupId);
    if (!group) throw new Error(`security group ${groupId} not found`);
    const have = currentIngress(group, port);
    const wantCidrs = allowedCidrs.map(normalizeToCidr);
    const wantGroups = resolveSecurityGroupNames(region, allowedGroupNames, vpcId);
    const addCidrs = wantCidrs.filter((c) => have.cidrs.indexOf(c) < 0);
    const removeCidrs = have.cidrs.filter((c) => wantCidrs.indexOf(c) < 0);
    const addGroups = wantGroups.filter((g) => have.groupIds.indexOf(g) < 0);
    const removeGroups = have.groupIds.filter((g) => wantGroups.indexOf(g) < 0);
    revokeIngress(region, groupId, port, removeCidrs, removeGroups);
    authorizeIngress(region, groupId, port, addCidrs, addGroups);
    return { added: addCidrs.length + addGroups.length, removed: removeCidrs.length + removeGroups.length };
}

/**
 * Deletes a security group. Returns false while something (a database's
 * network interface, for a while after the database is gone) still uses
 * it; a group already gone counts as deleted.
 */
export function deleteSecurityGroup(region: string, groupId: string): boolean {
    try {
        ec2Call(region, "DeleteSecurityGroup", { GroupId: groupId }, true);
        return true;
    } catch (e) {
        const code = awsErrorCode(e);
        if (code === "InvalidGroup.NotFound" || code === "InvalidGroupId.NotFound") return true;
        if (code === "DependencyViolation") return false;
        throw e;
    }
}
