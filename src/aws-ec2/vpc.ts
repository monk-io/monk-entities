import { ensureOwned, leaveAdopted } from "monkec/resilience";
import { AWSEC2Entity, AWSEC2Definition, AWSEC2State, OWNER_TAG, xmlValue, xmlTags, isNotFound } from "./ec2-base.ts";

/**
 * Definition interface for AWS EC2 VPC entity.
 * Configures VPC properties including CIDR block and DNS settings.
 * @interface VPCDefinition
 */
export interface VPCDefinition extends AWSEC2Definition {
	/** @description ID of a VPC someone else made, to use as it is with adopt: true; left out, a new VPC is made */
	vpc_id?: string;
	/** CIDR block for the VPC, e.g. 10.0.0.0/16 */
	cidr_block?: string;
	/** Enable/disable DNS support */
	enable_dns_support?: boolean;
	/** Enable/disable DNS hostnames */
	enable_dns_hostnames?: boolean;
	/** Resource tags */
	tags?: Record<string, string>;
	/** @description Use the VPC vpc_id names, made by someone else, as it is: Monk never changes or deletes it. Without it, such a VPC is refused */
	adopt?: boolean;
}

/** A VPC as DescribeVpcs shows it. */
interface VpcInfo {
	vpcId: string;
	state: string;
	cidr: string;
	tags: Record<string, string>;
}

/**
 * State interface for AWS EC2 VPC entity.
 * Contains runtime information about the created VPC.
 * @interface VPCState
 */
export interface VPCState extends AWSEC2State {
	/** @description VPC ID */
	vpc_id?: string;
	/** @description VPC state (available, pending) */
	state?: string;
	/** @description VPC CIDR block */
	cidr_block?: string;
}

/**
 * @description AWS EC2 VPC entity.
 * Creates and manages Amazon VPC (Virtual Private Cloud) for isolated network environments.
 * Supports custom CIDR blocks, DNS configuration, and can use a VPC someone
 * else made (vpc_id with adopt: true), which it never changes or deletes.
 * 
 * ## Secrets
 * - Reads: none (authenticated via AWS provider)
 * - Writes: none
 * 
 * ## State Fields for Composition
 * - `state.vpc_id` - VPC ID for subnet and security group configuration
 * - `state.state` - VPC state (available, pending)
 * - `state.cidr_block` - VPC CIDR block
 * 
 * ## Composing with Other Entities
 * Works with:
 * - `aws-ec2/subnet` - Create subnets within the VPC
 * - `aws-ec2/security-group` - Define network access rules
 * - `aws-rds/instance` - Place databases in VPC subnets
 * - `aws-lambda/function` - Connect Lambda to VPC resources
 */
export class VPC extends AWSEC2Entity<VPCDefinition, VPCState> {
	/** Deleting fails with DependencyViolation while what uses it goes: retried for up to 10 minutes. */
	static deletion = { period: 15, attempts: 40 };

	protected getVpcId(): string | undefined {
		return this.definition.vpc_id || this.state.vpc_id;
	}

	override create(): void {
		// A VPC named by vpc_id is someone else's unless it carries this
		// entity's owner tag, and is used only with adopt: true.
		if (this.definition.vpc_id) {
			const vpcId = this.definition.vpc_id;
			const { resource, existing } = ensureOwned<VpcInfo>({
				find: () => this.describeVpcById(vpcId),
				create: () => { throw new Error(`VPC ${vpcId} not found`); },
				ownerOf: (v) => v.tags[OWNER_TAG],
				owner: this.path,
				adopt: this.definition.adopt,
				what: `VPC ${vpcId}`,
			});
			this.state.existing = existing;
			this.state.vpc_id = resource.vpcId;
			this.state.state = resource.state;
			this.state.cidr_block = resource.cidr;
			return;
		}

		if (!this.definition.cidr_block) {
			throw new Error("cidr_block is required to create a VPC");
		}

		const vpcId = this.ensureOwn('VPC', 'DescribeVpcs', 'vpcId', () => this.make());

		// Apply attributes
		if (this.definition.enable_dns_support !== undefined) {
			this.makeEC2Request('ModifyVpcAttribute', {
				VpcId: vpcId,
				'EnableDnsSupport.Value': String(this.definition.enable_dns_support)
			});
		}
		if (this.definition.enable_dns_hostnames !== undefined) {
			this.makeEC2Request('ModifyVpcAttribute', {
				VpcId: vpcId,
				'EnableDnsHostnames.Value': String(this.definition.enable_dns_hostnames)
			});
		}

		this.state.existing = false;
		this.state.vpc_id = vpcId;
		this.state.cidr_block = this.definition.cidr_block;
		this.state.state = 'available';
	}

	override update(): void {
		const vpcId = this.getVpcId();
		if (!vpcId) throw new Error("VPC ID is missing");
		if (leaveAdopted(this.state.existing, `VPC ${vpcId}`, "update")) return;
		if (this.definition.enable_dns_support !== undefined) {
			this.makeEC2Request('ModifyVpcAttribute', {
				VpcId: vpcId,
				'EnableDnsSupport.Value': String(this.definition.enable_dns_support)
			});
		}
		if (this.definition.enable_dns_hostnames !== undefined) {
			this.makeEC2Request('ModifyVpcAttribute', {
				VpcId: vpcId,
				'EnableDnsHostnames.Value': String(this.definition.enable_dns_hostnames)
			});
		}
		this.setTags(vpcId, this.definition.tags);
	}

	override delete(): void {
		if (!this.state.vpc_id) return;
		if (leaveAdopted(this.state.existing, `VPC ${this.state.vpc_id}`, "delete")) return;
		const vpcId = this.state.vpc_id;
		this.deleteIfExists('InvalidVpcID.NotFound', () => this.makeEC2Request('DeleteVpc', { VpcId: vpcId }));
		this.state.vpc_id = undefined;
		this.state.state = undefined;
	}

	override checkReadiness(): boolean {
		const vpcId = this.getVpcId();
		if (!vpcId) return false;
		const info = this.describeVpcById(vpcId);
		if (!info) return false;
		this.state.vpc_id = info.vpcId;
		this.state.state = info.state;
		this.state.cidr_block = info.cidr;
		return info.state === 'available';
	}

	checkLiveness(): boolean {
		const vpcId = this.getVpcId();
		if (!vpcId) {
			throw new Error("VPC ID is missing");
		}
		const info = this.describeVpcById(vpcId);
		if (!info) {
			throw new Error(`VPC ${vpcId} not found`);
		}
		if (info.state !== 'available') {
			throw new Error(`VPC ${vpcId} is not available (state: ${info.state})`);
		}
		return true;
	}

	/** Creates the VPC, tagged with its owner so a lost response can be recovered from. */
	private make(): string {
		const resp = this.makeEC2Request('CreateVpc', {
			CidrBlock: this.definition.cidr_block,
			...this.tagSpecification('vpc', this.ownTags(this.definition.tags)),
		});
		const id = xmlValue(resp.body || '', 'vpcId');
		if (!id) throw new Error("Failed to parse VpcId from CreateVpc response");
		return id;
	}

	private describeVpcById(vpcId: string): VpcInfo | null {
		let body = '';
		try {
			body = this.makeEC2Request('DescribeVpcs', { 'VpcId.1': vpcId }).body || '';
		} catch (err) {
			// Just made and not yet seen everywhere, or deleted.
			if (isNotFound(err)) return null;
			throw err;
		}
		const idMatch = /<vpcId>(vpc-[^<]+)<\/vpcId>/i.exec(body);
		if (!idMatch) return null;
		// The VPC's own state comes before those of its CIDR associations.
		const stateMatch = /<state>([^<]*)<\/state>/.exec(body);
		const cidrMatch = /<CidrBlock>(.*?)<\/CidrBlock>/i.exec(body);
		return { vpcId: idMatch[1], state: stateMatch ? stateMatch[1] : 'available', cidr: cidrMatch ? cidrMatch[1] : '', tags: xmlTags(body) };
	}
}


