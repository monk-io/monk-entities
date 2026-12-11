import { ensureOwned, leaveAdopted } from "monkec/resilience";
import { AWSEC2Entity, AWSEC2Definition, AWSEC2State, OWNER_TAG, xmlValue, xmlItems, xmlTags, ec2ErrorCode, isNotFound } from "./ec2-base.ts";

/**
 * A security group rule: traffic of a protocol on a port range, from (or,
 * for egress, to) CIDR blocks or another security group.
 * @interface SecurityGroupRule
 */
export interface SecurityGroupRule {
	/** @description Protocol: tcp, udp, icmp, or -1 for all */
	ip_protocol: string;
	/** @description First port (ICMP type for icmp); left out for -1 */
	from_port?: number;
	/** @description Last port (ICMP code for icmp); left out for -1 */
	to_port?: number;
	/** @description IPv4 CIDR blocks the rule allows */
	cidr_blocks?: string[];
	/** @description Security group whose members the rule allows */
	source_security_group_id?: string;
}

export interface SecurityGroupDefinition extends AWSEC2Definition {
	/** @description VPC the group belongs to */
	vpc_id: string;
	/** @description Group name, unique in the VPC */
	group_name: string;
	/** @description The group's description; fixed once the group is made */
	group_description: string;
	/** @description ID of a security group someone else made, to use as it is with adopt: true; left out, the group is looked up by group_name in the VPC */
	group_id?: string;
	/** @description Inbound rules; on update, inbound rules not listed are removed */
	ingress?: SecurityGroupRule[];
	/** @description Outbound rules, besides the allow-all rule a new group has, which is kept; on update, others not listed are removed */
	egress?: SecurityGroupRule[];
	/** @description Resource tags */
	tags?: Record<string, string>;
	/** @description Use a group of this name in the VPC (or the one group_id names) that someone else made, as it is: Monk never changes or deletes it. Without it, such a group is refused */
	adopt?: boolean;
}

export interface SecurityGroupState extends AWSEC2State {
	/** @description Security group ID */
	group_id?: string;
	/** @description Security group name */
	group_name?: string;
}

type Direction = 'Ingress' | 'Egress';

/** A rule as one permission to one CIDR block or group. */
interface Grant {
	proto: string;
	from?: number;
	to?: number;
	cidr?: string;
	group?: string;
}

/** The rule every new group has: all outbound traffic is allowed. */
const ALLOW_ALL = '-1||0.0.0.0/0|';

/** Protocol numbers EC2 answers with names for. */
const PROTOCOL_NAMES: Record<string, string> = { '6': 'tcp', '17': 'udp', '1': 'icmp', 'all': '-1' };

function protocol(p: string | number): string {
	const s = String(p).toLowerCase();
	return PROTOCOL_NAMES[s] || s;
}

/** A grant as a string, to tell which ones a group has. Ports mean nothing for protocol -1. */
function key(g: Grant): string {
	const ports = g.proto === '-1' ? '' : `${g.from ?? ''}-${g.to ?? ''}`;
	return `${g.proto}|${ports}|${g.cidr ?? ''}|${g.group ?? ''}`;
}

/** The grants a definition's rules make. */
function grants(rules: ReadonlyArray<any> | undefined): Grant[] {
	const out: Grant[] = [];
	for (const r of (rules || []) as ReadonlyArray<SecurityGroupRule>) {
		const base = {
			proto: protocol(r.ip_protocol),
			from: r.from_port === undefined || r.from_port === null ? undefined : Number(r.from_port),
			to: r.to_port === undefined || r.to_port === null ? undefined : Number(r.to_port),
		};
		for (const cidr of r.cidr_blocks || []) out.push({ ...base, cidr });
		if (r.source_security_group_id) out.push({ ...base, group: r.source_security_group_id });
	}
	return out;
}

/**
 * @description AWS EC2 Security Group entity.
 * Creates and manages VPC security groups for network access control.
 * Security groups act as virtual firewalls for inbound and outbound traffic.
 *
 * The group is tagged monk.io/owner with the entity's path. A group of the
 * same name in the VPC (or the one group_id names) is this entity's if it
 * carries that tag (a create whose response was lost); otherwise it is
 * someone else's, refused unless adopt: true, and then never changed or
 * deleted. Updates
 * add and remove rules to match the definition; the allow-all outbound rule
 * a new group has is kept.
 *
 * ## Secrets
 * - Reads: none (authenticated via AWS provider)
 * - Writes: none
 *
 * ## State Fields for Composition
 * - `state.group_id` - Security group ID for resource associations
 * - `state.group_name` - Security group name
 *
 * ## Composing with Other Entities
 * Works with:
 * - `aws-ec2/vpc` - The VPC containing this security group
 * - `aws-rds/instance` - Assign to database instances
 * - `aws-lambda/function` - Assign to Lambda functions in VPC
 */
export class SecurityGroup extends AWSEC2Entity<SecurityGroupDefinition, SecurityGroupState> {
	/** Deleting fails with DependencyViolation while what uses it goes: retried for up to 10 minutes. */
	static deletion = { period: 15, attempts: 40 };

	override create(): void {
		const d = this.definition;
		const { resource, existing } = ensureOwned({
			find: () => d.group_id ? this.lookUp({ 'GroupId.1': d.group_id }) : this.lookUp({
				'Filter.1.Name': 'vpc-id', 'Filter.1.Value.1': d.vpc_id,
				'Filter.2.Name': 'group-name', 'Filter.2.Value.1': d.group_name,
			}),
			create: () => {
				if (d.group_id) throw new Error(`Security group ${d.group_id} not found`);
				return { id: this.make(), name: d.group_name, tags: this.ownTags(d.tags) };
			},
			ownerOf: (g) => g.tags[OWNER_TAG],
			owner: this.path,
			adopt: d.adopt,
			what: `security group ${d.group_id ?? `${d.group_name} in ${d.vpc_id}`}`,
		});
		this.state.group_id = resource.id;
		this.state.group_name = resource.name;
		this.state.existing = existing;
		if (!existing) this.sync(resource.id);
	}

	override update(): void {
		const groupId = this.state.group_id;
		if (!groupId) {
			this.create();
			return;
		}
		if (leaveAdopted(this.state.existing, `security group ${groupId}`, "update")) return;
		this.sync(groupId);
		this.setTags(groupId, this.definition.tags);
	}

	override delete(): void {
		if (!this.state.group_id) return;
		if (leaveAdopted(this.state.existing, `security group ${this.state.group_id}`, "delete")) return;
		const groupId = this.state.group_id;
		this.deleteIfExists('InvalidGroup.NotFound', () => this.makeEC2Request('DeleteSecurityGroup', { GroupId: groupId }));
		this.state.group_id = undefined;
	}

	override checkReadiness(): boolean {
		const groupId = this.state.group_id;
		if (!groupId) return false;
		return this.describe(groupId) !== null;
	}

	/** Creates the group, tagged with its owner so a lost response can be recovered from. */
	private make(): string {
		const resp = this.makeEC2Request('CreateSecurityGroup', {
			GroupName: this.definition.group_name,
			GroupDescription: this.definition.group_description,
			VpcId: this.definition.vpc_id,
			...this.tagSpecification('security-group', this.ownTags(this.definition.tags)),
		});
		const groupId = xmlValue(resp.body || '', 'groupId');
		if (!groupId) throw new Error("Failed to parse GroupId from CreateSecurityGroup response");
		return groupId;
	}

	/**
	 * Makes the group's rules what the definition says: missing ones are
	 * allowed, others revoked, except the allow-all outbound rule.
	 */
	private sync(groupId: string): void {
		const live = this.whenVisible(`security group ${groupId}`, () => this.describe(groupId));
		if (!live) throw new Error(`Security group ${groupId} not found`);
		this.syncDirection('Ingress', groupId, live.ingress, grants(this.definition.ingress));
		this.syncDirection('Egress', groupId, live.egress, grants(this.definition.egress));
	}

	private syncDirection(dir: Direction, groupId: string, have: Grant[], want: Grant[]): void {
		const haveKeys = have.map(key);
		const wantKeys = want.map(key);
		const add = want.filter((g, i) => haveKeys.indexOf(key(g)) < 0 && wantKeys.indexOf(key(g)) === i);
		const remove = have.filter(g => wantKeys.indexOf(key(g)) < 0 && !(dir === 'Egress' && key(g) === ALLOW_ALL));
		if (remove.length) this.revoke(dir, groupId, remove);
		if (add.length) this.authorizeAll(dir, groupId, add);
	}

	/**
	 * Allows the grants. One that exists already (allowed by an earlier
	 * attempt) fails the whole request, so then they are allowed one by one.
	 */
	private authorizeAll(dir: Direction, groupId: string, add: Grant[]): void {
		try {
			this.send(`AuthorizeSecurityGroup${dir}`, groupId, add);
		} catch (err) {
			if (ec2ErrorCode(err) !== 'InvalidPermission.Duplicate') throw err;
			for (const g of add) {
				try {
					this.send(`AuthorizeSecurityGroup${dir}`, groupId, [g]);
				} catch (e) {
					if (ec2ErrorCode(e) !== 'InvalidPermission.Duplicate') throw e;
				}
			}
		}
	}

	/** Revokes the grants; one already gone (revoked by an earlier attempt) is done. */
	private revoke(dir: Direction, groupId: string, remove: Grant[]): void {
		for (const g of remove) {
			try {
				this.send(`RevokeSecurityGroup${dir}`, groupId, [g]);
			} catch (e) {
				if (ec2ErrorCode(e) !== 'InvalidPermission.NotFound') throw e;
			}
		}
	}

	private send(action: string, groupId: string, list: Grant[]): void {
		const params: Record<string, string> = { GroupId: groupId };
		list.forEach((g, i) => {
			const p = `IpPermissions.${i + 1}`;
			params[`${p}.IpProtocol`] = g.proto;
			if (g.proto !== '-1') {
				if (g.from !== undefined) params[`${p}.FromPort`] = String(g.from);
				if (g.to !== undefined) params[`${p}.ToPort`] = String(g.to);
			}
			if (g.cidr) params[`${p}.IpRanges.1.CidrIp`] = g.cidr;
			if (g.group) params[`${p}.Groups.1.GroupId`] = g.group;
		});
		this.makeEC2Request(action, params);
	}

	/** The group params find (by ID, or by filters), with its tags; undefined if there is none. */
	private lookUp(params: Record<string, string>): { id: string; name: string; tags: Record<string, string> } | undefined {
		let body = '';
		try {
			body = this.makeEC2Request('DescribeSecurityGroups', params).body || '';
		} catch (err) {
			if (isNotFound(err)) return undefined;
			throw err;
		}
		const group = xmlItems(body, 'securityGroupInfo')[0];
		if (group === undefined) return undefined;
		const head = group.split(/<(?:ipPermissions|ipPermissionsEgress|tagSet)>/)[0];
		const id = xmlValue(head, 'groupId');
		if (!id) return undefined;
		return { id, name: xmlValue(head, 'groupName') || '', tags: xmlTags(group) };
	}

	/** The group's IPv4 and group rules; null if it is gone. */
	private describe(groupId: string): { ingress: Grant[]; egress: Grant[] } | null {
		let body = '';
		try {
			body = this.makeEC2Request('DescribeSecurityGroups', { 'GroupId.1': groupId }).body || '';
		} catch (err) {
			if (isNotFound(err)) return null;
			throw err;
		}
		const group = xmlItems(body, 'securityGroupInfo')[0];
		if (group === undefined) return null;
		return { ingress: this.liveGrants(group, 'ipPermissions'), egress: this.liveGrants(group, 'ipPermissionsEgress') };
	}

	private liveGrants(group: string, set: string): Grant[] {
		const out: Grant[] = [];
		for (const perm of xmlItems(group, set)) {
			// The permission's own fields come before its lists.
			const head = perm.split(/<(?:groups|ipRanges|ipv6Ranges|prefixListIds)>/)[0];
			const from = xmlValue(head, 'fromPort');
			const to = xmlValue(head, 'toPort');
			const base: Grant = {
				proto: protocol(xmlValue(head, 'ipProtocol') || '-1'),
				from: from === undefined ? undefined : Number(from),
				to: to === undefined ? undefined : Number(to),
			};
			for (const r of xmlItems(perm, 'ipRanges')) {
				const cidr = xmlValue(r, 'cidrIp');
				if (cidr) out.push({ ...base, cidr });
			}
			for (const r of xmlItems(perm, 'groups')) {
				const group = xmlValue(r, 'groupId');
				if (group) out.push({ ...base, group });
			}
		}
		return out;
	}
}
