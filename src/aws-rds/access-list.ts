import { MonkEntity, action, Args } from "monkec/base";
import cli from "cli";
import { currentIngress, describeSecurityGroup, revokeIngress, syncIngress } from "./security-group.ts";

// adoption: none, it keeps the rules on one port of a security group it is
// given (security_group_id); it looks up no resource of its own to adopt.

/**
 * Definition of the access rules of an RDS instance's security group.
 * @interface AWSRDSAccessListDefinition
 */
export interface AWSRDSAccessListDefinition {
    /** @description AWS region of the security group */
    region: string;
    /** @description Security group to keep the rules of (e.g. an rds-instance's created_security_group_id) */
    security_group_id: string;
    /** @description Database port the rules are for */
    port: number;
    /** @description CIDR blocks (or single IPs) allowed in on port */
    allowed_cidr_blocks?: string[];
    /** @description Security group names allowed in on port */
    allowed_security_group_names?: string[];
    /** @description VPC to resolve security group names in (default: the region's default VPC) */
    vpc_id?: string;
}

/**
 * State of an RDS access list.
 * @interface AWSRDSAccessListState
 */
export interface AWSRDSAccessListState {
    /** @description Security group whose rules this entity keeps */
    security_group_id?: string;
    /** @description Port whose rules this entity keeps */
    port?: number;
}

/**
 * @description AWS RDS Access List entity.
 * Keeps the TCP rules on one port of a security group (usually an RDS
 * instance's) to exactly the CIDR blocks and security groups given: rules
 * on that port not asked for are removed, and deleting the entity removes
 * the rules on that port.
 *
 * ## Secrets
 * - Reads: none (authenticated via AWS provider)
 * - Writes: none
 *
 * ## Composing with Other Entities
 * - `aws-rds/rds-instance` - the instance whose security group is opened
 *
 * ```yaml
 * access-list:
 *   defines: aws-rds/rds-access-list
 *   region: us-east-1
 *   security_group_id: <- connection-target("db") entity-state get-member("created_security_group_id")
 *   port: <- connection-target("db") entity-state get-member("endpoint_port")
 *   allowed_cidr_blocks: <- runnable-peers-public-ips("ns/client")     # clients outside the VPC
 *   # allowed_security_group_names: <- runnable-peers("ns/client")    # clients on AWS nodes in the VPC
 *   connections:
 *     db:
 *       runnable: ns/database
 *       service: default
 *   depends:
 *     wait-for:
 *       runnables: [ns/database, ns/client]   # both: the group, and the clients' addresses
 *       timeout: 900
 * ```
 *
 * Don't also set `allowed_cidr_blocks` / `allowed_security_group_names` on
 * the rds-instance: both would keep the same rules.
 */
export class RDSAccessList extends MonkEntity<AWSRDSAccessListDefinition, AWSRDSAccessListState> {
    static readonly readiness = { period: 5, initialDelay: 2, attempts: 20 };

    private sync(): void {
        const d = this.definition;
        const r = syncIngress(d.region, d.security_group_id, d.port, [...(d.allowed_cidr_blocks ?? [])], [...(d.allowed_security_group_names ?? [])], d.vpc_id);
        this.state.security_group_id = d.security_group_id;
        this.state.port = d.port;
        cli.output(`security group ${d.security_group_id} port ${d.port}: ${r.added} rule(s) added, ${r.removed} removed`);
    }

    /** Removes all TCP rules on port of a group; a group already gone has none. */
    private revokeAll(groupId: string, port: number): void {
        const g = describeSecurityGroup(this.definition.region, groupId);
        if (!g) return;
        const have = currentIngress(g, port);
        revokeIngress(this.definition.region, groupId, port, have.cidrs, have.groupIds);
    }

    override create(): void {
        if (!describeSecurityGroup(this.definition.region, this.definition.security_group_id)) {
            throw new Error(`Security group ${this.definition.security_group_id} not found`);
        }
        this.sync();
    }

    override update(): void {
        const d = this.definition;
        const moved = this.state.security_group_id !== undefined && this.state.port !== undefined &&
            (this.state.security_group_id !== d.security_group_id || this.state.port !== d.port);
        if (moved) this.revokeAll(this.state.security_group_id!, this.state.port!);
        this.sync();
    }

    override delete(): void {
        const groupId = this.state.security_group_id ?? this.definition.security_group_id;
        const port = this.state.port ?? this.definition.port;
        if (!groupId || port === undefined) return;
        this.revokeAll(groupId, port);
        cli.output(`removed the rules on port ${port} of security group ${groupId}`);
        this.state.security_group_id = undefined;
        this.state.port = undefined;
    }

    override checkReadiness(): boolean {
        return describeSecurityGroup(this.definition.region, this.definition.security_group_id) !== undefined;
    }

    /** Shows the rules on the port now. */
    @action("get-access-info")
    getAccessInfo(_args?: Args): void {
        const d = this.definition;
        const g = describeSecurityGroup(d.region, d.security_group_id);
        if (!g) throw new Error(`Security group ${d.security_group_id} not found`);
        const have = currentIngress(g, d.port);
        cli.output(`Security group: ${g.id} (${g.name}${g.vpcId ? `, ${g.vpcId}` : ""})`);
        cli.output(`Port: ${d.port}/tcp`);
        cli.output(`CIDR blocks: ${have.cidrs.length ? have.cidrs.join(", ") : "none"}`);
        cli.output(`Security groups: ${have.groupIds.length ? have.groupIds.join(", ") : "none"}`);
    }

    /** Brings the rules on the port to the definition again, e.g. after changes made elsewhere. */
    @action("sync-rules")
    syncRules(_args?: Args): void {
        this.sync();
    }
}
