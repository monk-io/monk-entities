import { ensureCreated, deleteIfExists } from "monkec/resilience";
import cli from "cli";
import { AWSRDSRegionalEntity, RDSRegionalDefinition, RDSRegionalState, OWNER_TAG, XNode, awsErrorCode, child, children, flatStrings, listParams, tagParams, text } from "./rds-base.ts";

/**
 * Definition of an RDS DB subnet group.
 * @interface DBSubnetGroupDefinition
 */
export interface DBSubnetGroupDefinition extends RDSRegionalDefinition {
    /** @description Name for the DB subnet group */
    db_subnet_group_name: string;
    /** @description Description (default: the name) */
    db_subnet_group_description?: string;
    /** @description Subnet IDs in the VPC, in at least two availability zones */
    subnet_ids: string[];
    /** @description Tags */
    tags?: Record<string, string>;
}

/**
 * State of an RDS DB subnet group.
 * @interface DBSubnetGroupState
 */
export interface DBSubnetGroupState extends RDSRegionalState {
    /** @description Subnet group name */
    db_subnet_group_name?: string;
    /** @description Subnet group ARN */
    db_subnet_group_arn?: string;
    /** @description VPC containing the subnets */
    vpc_id?: string;
    /** @description Subnet group status (Complete when usable) */
    subnet_group_status?: string;
}

interface SubnetGroupInfo {
    name: string;
    arn?: string;
    description?: string;
    vpcId?: string;
    status?: string;
    subnets: string[];
}

function parseSubnetGroup(n: XNode): SubnetGroupInfo {
    return {
        name: text(n, "DBSubnetGroupName") ?? "",
        arn: text(n, "DBSubnetGroupArn"),
        description: text(n, "DBSubnetGroupDescription"),
        vpcId: text(n, "VpcId"),
        status: text(n, "SubnetGroupStatus"),
        subnets: children(child(n, "Subnets"), "Subnet").map((s) => text(s, "SubnetIdentifier") ?? "").filter((s) => s),
    };
}

/**
 * @description AWS RDS DB Subnet Group entity.
 * Creates and manages RDS subnet groups: the subnets RDS instances can be
 * launched in.
 *
 * ## Secrets
 * - Reads: none (authenticated via AWS provider)
 * - Writes: none
 *
 * ## State Fields for Composition
 * - `state.db_subnet_group_name` - Subnet group name for RDS instances
 * - `state.vpc_id` - VPC containing the subnets
 *
 * ## Composing with Other Entities
 * - `aws-rds/rds-instance` - set its `db_subnet_group_name` to this group's
 *
 * A subnet group that exists already and was not made by this entity is
 * adopted: it is not modified and not deleted.
 */
export class DBSubnetGroup extends AWSRDSRegionalEntity<DBSubnetGroupDefinition, DBSubnetGroupState> {
    static readonly readiness = { period: 5, initialDelay: 2, attempts: 24 };

    private get name(): string {
        return this.definition.db_subnet_group_name;
    }

    private get description(): string {
        return this.definition.db_subnet_group_description || this.name;
    }

    private describeGroup(): SubnetGroupInfo | undefined {
        try {
            const r = this.rds("DescribeDBSubnetGroups", { DBSubnetGroupName: this.name }, true);
            const n = children(child(r, "DBSubnetGroups"), "DBSubnetGroup")[0];
            return n ? parseSubnetGroup(n) : undefined;
        } catch (e) {
            if (awsErrorCode(e) === "DBSubnetGroupNotFoundFault" || awsErrorCode(e) === "DBSubnetGroupNotFound") return undefined;
            throw e;
        }
    }

    private record(g: SubnetGroupInfo): void {
        this.state.db_subnet_group_name = g.name;
        this.state.db_subnet_group_arn = g.arn;
        this.state.vpc_id = g.vpcId;
        this.state.subnet_group_status = g.status;
    }

    override create(): void {
        const { resource, adopted } = ensureCreated<SubnetGroupInfo>({
            find: () => this.describeGroup(),
            create: () => {
                const r = this.rds("CreateDBSubnetGroup", {
                    DBSubnetGroupName: this.name,
                    DBSubnetGroupDescription: this.description,
                    ...listParams("SubnetIds", [...this.definition.subnet_ids]),
                    ...tagParams({ ...flatStrings(this.definition.tags), [OWNER_TAG]: this.path }),
                }, false);
                const n = child(r, "DBSubnetGroup");
                if (!n) throw new Error(`CreateDBSubnetGroup ${this.name} answered without the group`);
                return parseSubnetGroup(n);
            },
            what: `DB subnet group ${this.name}`,
        });
        // A group found first is this entity's only if it carries its owner tag.
        const owned = !adopted || (resource.arn !== undefined && this.rdsTagsOf(resource.arn)[OWNER_TAG] === this.path);
        this.state.existing = !owned;
        this.record(resource);
        cli.output(owned ? `${adopted ? "found" : "created"} DB subnet group ${this.name}` : `DB subnet group ${this.name} existed before; using it as it is`);
    }

    override update(): void {
        if (this.state.existing) {
            cli.output(`DB subnet group ${this.name} existed before; leaving it as it is`);
            return;
        }
        const g = this.describeGroup();
        if (!g) {
            this.create();
            return;
        }
        this.record(g);
        const want = [...this.definition.subnet_ids].sort();
        if (want.join(",") !== g.subnets.slice().sort().join(",") || this.description !== g.description) {
            const r = this.rds("ModifyDBSubnetGroup", {
                DBSubnetGroupName: this.name,
                DBSubnetGroupDescription: this.description,
                ...listParams("SubnetIds", want),
            }, true);
            const n = child(r, "DBSubnetGroup");
            if (n) this.record(parseSubnetGroup(n));
            cli.output(`updated the subnets of DB subnet group ${this.name}`);
        }
        if (g.arn) this.syncRdsTags(g.arn, this.rdsTagsOf(g.arn), flatStrings(this.definition.tags));
    }

    override delete(): void {
        if (this.state.existing) {
            cli.output(`DB subnet group ${this.name} existed before; leaving it in place`);
            return;
        }
        if (!this.state.db_subnet_group_name) {
            cli.output(`DB subnet group ${this.name} was never created; nothing to delete`);
            return;
        }
        try {
            const deleted = deleteIfExists(() => { this.rds("DeleteDBSubnetGroup", { DBSubnetGroupName: this.name }, true); });
            cli.output(deleted ? `deleted DB subnet group ${this.name}` : `DB subnet group ${this.name} is already deleted`);
        } catch (e) {
            if (awsErrorCode(e) === "InvalidDBSubnetGroupStateFault") {
                throw new Error(`DB subnet group ${this.name} is still used by a DB instance; it is deleted once that is gone`);
            }
            throw e;
        }
        this.state.db_subnet_group_name = undefined;
        this.state.db_subnet_group_arn = undefined;
        this.state.subnet_group_status = undefined;
    }

    override checkReadiness(): boolean {
        const g = this.describeGroup();
        if (!g) return false;
        this.record(g);
        return g.status === undefined || g.status === "Complete";
    }

    override checkLiveness(): boolean {
        return this.checkReadiness();
    }
}
