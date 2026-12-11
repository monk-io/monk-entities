import {
    AWSNeptuneEntity,
    AWSNeptuneDefinition,
    AWSNeptuneState,
    XmlNode,
    child,
    isNotFound,
    listOf,
    listParams,
    sameSet,
    tagParams,
    textOf,
} from "./neptune-base.ts";
import { action, Args } from "monkec/base";
import { ensureOwned, leaveAdopted, deleteIfExists } from "monkec/resilience";
import cli from "cli";

/**
 * Definition interface for AWS Neptune Subnet Group entity.
 * Configures VPC subnet configuration for Neptune clusters.
 * @interface SubnetGroupDefinition
 */
export interface SubnetGroupDefinition extends AWSNeptuneDefinition {
    /** @description Name for the subnet group (1-255 chars) */
    db_subnet_group_name: string;

    /** @description Human-readable description of the subnet group */
    db_subnet_group_description?: string;

    /** @description Subnet IDs to include in the group: at least two, in different availability zones */
    subnet_ids: string[];

    /** @description Resource tags for the subnet group */
    tags?: Record<string, string>;

    /** @description Use a subnet group of this name that someone else made, as it is: Monk never changes or deletes it. Without it, such a group is refused */
    adopt?: boolean;
}

/**
 * State interface for AWS Neptune Subnet Group entity.
 * Contains runtime information about the created subnet group.
 * @interface SubnetGroupState
 */
export interface SubnetGroupState extends AWSNeptuneState {
    /** @description Full ARN of the subnet group */
    db_subnet_group_arn?: string;

    /** @description Subnet group name */
    db_subnet_group_name?: string;

    /** @description VPC ID containing the subnets */
    vpc_id?: string;

    /** @description Subnet group status */
    subnet_group_status?: string;

    /** @description List of subnet IDs in the group */
    subnet_ids?: string[];
}

/** A subnet group as DescribeDBSubnetGroups reports it. */
interface GroupInfo {
    arn?: string;
    name: string;
    groupDescription?: string;
    vpcId?: string;
    status?: string;
    subnetIds: string[];
}


/**
 * @description AWS Neptune Subnet Group entity.
 * Creates and manages Neptune DB subnet groups for VPC configuration.
 * Subnet groups define which subnets Neptune clusters can use.
 *
 * ## Secrets
 * - Reads: none (authenticated via AWS provider)
 * - Writes: none
 *
 * ## State Fields for Composition
 * - `state.db_subnet_group_arn` - Subnet group ARN
 * - `state.db_subnet_group_name` - Subnet group name for cluster configuration
 * - `state.vpc_id` - VPC ID containing the subnets
 *
 * ## Composing with Other Entities
 * Works with:
 * - `aws-neptune/cluster` - Apply this subnet group to clusters
 * - `aws-ec2/subnet` - Subnets to include in the group
 * - `aws-ec2/vpc` - VPC containing the subnets
 */
export class SubnetGroup extends AWSNeptuneEntity<SubnetGroupDefinition, SubnetGroupState> {

    private parseGroup(n: XmlNode): GroupInfo {
        return {
            arn: textOf(n, "DBSubnetGroupArn"),
            name: textOf(n, "DBSubnetGroupName") ?? "",
            groupDescription: textOf(n, "DBSubnetGroupDescription"),
            vpcId: textOf(n, "VpcId"),
            status: textOf(n, "SubnetGroupStatus"),
            subnetIds: listOf(n, "Subnets").map((s) => textOf(s, "SubnetIdentifier") ?? ""),
        };
    }


    static readonly readiness = { period: 5, initialDelay: 2, attempts: 12 };

    private validateDefinition(): void {
        if (!this.definition.subnet_ids || this.definition.subnet_ids.length < 2) {
            throw new Error("At least 2 subnet IDs are required for a Neptune subnet group");
        }
    }

    override create(): void {
        this.validateDefinition();
        const name = this.definition.db_subnet_group_name;
        const { resource: info, existing } = ensureOwned<GroupInfo>({
            find: () => this.describeGroup(name),
            create: () => this.createGroup(name),
            ownerOf: (g) => this.ownerOf(g.arn),
            owner: this.path,
            adopt: this.definition.adopt,
            ownedBefore: !!this.state.db_subnet_group_arn && !this.state.existing,
            what: `Neptune subnet group ${name}`,
        });
        this.state.existing = existing;
        this.applyInfo(info);
    }

    private createGroup(name: string): GroupInfo {
        const params: Record<string, string> = {
            DBSubnetGroupName: name,
            DBSubnetGroupDescription: this.definition.db_subnet_group_description || `Neptune subnet group ${name}`,
        };
        listParams(params, "SubnetIds.SubnetIdentifier", this.definition.subnet_ids);
        tagParams(params, this.createTags(this.definition.tags));
        cli.output(`Creating subnet group ${name}`);
        const created = child(this.send("CreateDBSubnetGroup", params, false), "DBSubnetGroup");
        if (!created) throw new Error("CreateDBSubnetGroup answered without a DBSubnetGroup");
        return this.parseGroup(created);
    }

    override checkReadiness(): boolean {
        if (!this.state.db_subnet_group_name) return false;
        const info = this.describeGroup(this.state.db_subnet_group_name);
        if (!info) return false;
        this.applyInfo(info);
        return info.status === "Complete";
    }

    checkLiveness(): boolean {
        return this.checkReadiness();
    }

    override update(): void {
        if (leaveAdopted(this.state.existing, `subnet group ${this.state.db_subnet_group_name}`, "update")) return;
        this.validateDefinition();
        const name = this.state.db_subnet_group_name;
        const live = name ? this.describeGroup(name) : undefined;
        if (!live) {
            cli.output("Subnet group not found; creating it");
            this.create();
            return;
        }
        const d = this.definition;
        const descriptionChanged = d.db_subnet_group_description !== undefined && d.db_subnet_group_description !== live.groupDescription;
        if (!sameSet(d.subnet_ids, live.subnetIds) || descriptionChanged) {
            const params: Record<string, string> = { DBSubnetGroupName: live.name };
            listParams(params, "SubnetIds.SubnetIdentifier", d.subnet_ids);
            if (d.db_subnet_group_description !== undefined) params.DBSubnetGroupDescription = d.db_subnet_group_description;
            const updated = child(this.send("ModifyDBSubnetGroup", params, true), "DBSubnetGroup");
            cli.output(`Subnet group ${live.name} now has subnets ${d.subnet_ids.join(", ")}`);
            this.applyInfo(updated ? this.parseGroup(updated) : live);
        } else {
            this.applyInfo(live);
        }
        if (live.arn) this.syncTags(live.arn, d.tags);
    }

    override delete(): void {
        const name = this.state.db_subnet_group_name;
        if (!name) {
            cli.output("Subnet group was never created; nothing to delete");
            return;
        }
        if (leaveAdopted(this.state.existing, `subnet group ${name}`, "delete")) return;
        // Fails (and is tried again) while a cluster being deleted still uses it.
        const deleted = deleteIfExists(() => { this.send("DeleteDBSubnetGroup", { DBSubnetGroupName: name }, true); });
        cli.output(deleted ? `Subnet group ${name} deleted` : `Subnet group ${name} is gone already`);
    }

    private applyInfo(info: GroupInfo): void {
        this.state.db_subnet_group_arn = info.arn;
        this.state.db_subnet_group_name = info.name;
        this.state.vpc_id = info.vpcId;
        this.state.subnet_group_status = info.status;
        this.state.subnet_ids = info.subnetIds;
    }

    /** The subnet group with this name, or undefined if there is none. */
    private describeGroup(name: string): GroupInfo | undefined {
        try {
            const result = this.send("DescribeDBSubnetGroups", { DBSubnetGroupName: name }, true);
            const n = listOf(result, "DBSubnetGroups")[0];
            return n ? this.parseGroup(n) : undefined;
        } catch (e) {
            if (isNotFound(e)) return undefined;
            throw e;
        }
    }

    // ==================== Actions ====================

    /**
     * Get detailed subnet group information
     */
    @action("get-info")
    getInfo(_args?: Args): void {
        const name = this.state.db_subnet_group_name;
        if (!name) throw new Error("Subnet group not created yet");
        const info = this.describeGroup(name);
        if (!info) throw new Error(`Subnet group ${name} not found`);
        cli.output("==================================================");
        cli.output(`Subnet Group: ${info.name}`);
        cli.output("==================================================");
        cli.output(`ARN: ${info.arn}`);
        cli.output(`VPC ID: ${info.vpcId}`);
        cli.output(`Status: ${info.status}`);
        cli.output("");
        cli.output("Subnets:");
        if (info.subnetIds.length > 0) {
            for (const subnetId of info.subnetIds) cli.output(`  - ${subnetId}`);
        } else {
            cli.output("  (none)");
        }
        cli.output("==================================================");
    }

    /**
     * List all DB subnet groups in the region
     */
    @action("list-subnet-groups")
    listSubnetGroups(_args?: Args): void {
        const groups = this.describeAll("DescribeDBSubnetGroups", {}, "DBSubnetGroups").map((n) => this.parseGroup(n));
        cli.output("==================================================");
        cli.output(`DB Subnet Groups in ${this.region}`);
        cli.output("==================================================");
        if (groups.length === 0) {
            cli.output("No subnet groups found.");
        } else {
            cli.output(`Total: ${groups.length} subnet group(s)`);
            for (const g of groups) {
                cli.output("");
                cli.output(`${g.name}${g.name === this.state.db_subnet_group_name ? " (current)" : ""}`);
                cli.output(`   VPC: ${g.vpcId ?? "unknown"}`);
                cli.output(`   Status: ${g.status ?? "unknown"}`);
            }
        }
        cli.output("==================================================");
    }
}
