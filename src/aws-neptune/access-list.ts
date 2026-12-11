import { MonkEntity } from "monkec/base";
import {
    currentRules,
    getSecurityGroup,
    revokeSecurityGroupIngress,
    updateSecurityGroupRules,
    NEPTUNE_DEFAULT_PORT,
} from "./common.ts";
import cli from "cli";

// adoption: none, it manages the rules for one port in a security group it is
// given (security_group_id); it looks up no resource of its own to adopt.

/**
 * Definition interface for AWS Neptune Access List entity.
 * Configures security group ingress rules for Neptune database access.
 * @interface NeptuneAccessListDefinition
 */
export interface NeptuneAccessListDefinition {
    /** @description AWS region for the Neptune cluster */
    region: string;

    /** @description Security group ID to manage rules for (usually the cluster's created_security_group_id) */
    security_group_id: string;

    /** @description Port number for Neptune (default: 8182) */
    port: number;

    /** @description CIDR blocks (or single IPv4 addresses) to allow access from */
    allowed_cidr_blocks?: string[];

    /** @description Security group names to allow access from (resolved to IDs) */
    allowed_security_group_names?: string[];

    /** @description VPC ID for resolving security group names (default: the security group's VPC) */
    vpc_id?: string;
}

/**
 * State interface for AWS Neptune Access List entity.
 * @interface NeptuneAccessListState
 */
export interface NeptuneAccessListState {
    /** @description CIDR blocks let in on the port */
    allowed_cidrs?: string[];

    /** @description Security group IDs let in on the port */
    allowed_security_group_ids?: string[];
}

/**
 * @description AWS Neptune Access List entity.
 * Manages security group ingress rules for Neptune database access.
 * Controls which CIDR blocks and security groups can connect to the database:
 * it owns the TCP rules for the port on the security group, adding the ones the
 * definition lists and removing the others, and removes them all on delete.
 *
 * ## Secrets
 * - Reads: none (authenticated via AWS provider)
 * - Writes: none
 *
 * ## State Fields for Composition
 * - `state.allowed_cidrs` - CIDR blocks let in
 * - `state.allowed_security_group_ids` - Security groups let in
 *
 * ## Composing with Other Entities
 * Works with:
 * - `aws-neptune/cluster` - The Neptune cluster protected by the security group
 *
 * ---
 * ## Dynamic Access Control
 *
 * **This entity is REQUIRED** for clients to reach a cluster whose security group the cluster created:
 * that group starts with no inbound rules.
 *
 * Use this entity to open database access AFTER client is deployed.
 * Choose access method based on where client runs:
 *
 * ### Option 1: allowed_security_group_names (Private VPC access)
 * Use when client runs on AWS nodes in the same VPC as Neptune.
 * ```yaml
 * access-list:
 *   defines: aws-neptune/neptune-access-list
 *   region: <- connection-target("db") entity get-member("region")
 *   security_group_id: <- connection-target("db") entity-state get-member("created_security_group_id")
 *   port: <- connection-target("db") entity-state get-member("port")
 *   allowed_security_group_names: <- runnable-peers("ns/client")
 *   connections:
 *     db:
 *       runnable: ns/neptune-cluster
 *       service: data
 *   depends:
 *     wait-for:
 *       runnables: [ns/neptune-cluster, ns/client]  # MUST wait for both
 *       timeout: 600
 * ```
 *
 * ### Option 2: allowed_cidr_blocks (VPN/Direct Connect access)
 * Use when client connects via VPN or Direct Connect.
 * ```yaml
 * access-list:
 *   defines: aws-neptune/neptune-access-list
 *   region: <- connection-target("db") entity get-member("region")
 *   security_group_id: <- connection-target("db") entity-state get-member("created_security_group_id")
 *   port: <- connection-target("db") entity-state get-member("port")
 *   allowed_cidr_blocks:
 *     - "10.0.0.0/8"  # VPN CIDR
 *   connections:
 *     db:
 *       runnable: ns/neptune-cluster
 *       service: data
 *   depends:
 *     wait-for:
 *       runnables: [ns/neptune-cluster]
 *       timeout: 600
 * ```
 *
 * ### Why depends on BOTH database AND client?
 * - `security_group_id` comes from database state (needs database deployed first)
 * - `runnable-peers()` returns client's node SGs (needs client deployed first)
 * - If deployed before client: returns empty list → no access rules → connection fails
 *
 * ### Note on Neptune Access
 * Neptune clusters are always private (no public endpoint). Access is only possible:
 * - From within the same VPC
 * - Via VPN or Direct Connect
 * - Via VPC peering
 *
 * ---
 */
export class NeptuneAccessList extends MonkEntity<NeptuneAccessListDefinition, NeptuneAccessListState> {

    static readonly readiness = { period: 5, initialDelay: 2, attempts: 20 };

    /** update() reconciles the rules with AWS, so it runs every time. */
    protected override isIdempotentUpdateEnabled(): boolean {
        return false;
    }

    private get port(): number {
        return Number(this.definition.port) || NEPTUNE_DEFAULT_PORT;
    }

    override create(): void {
        this.apply();
    }

    override start(): void {
        // No-op
    }

    override stop(): void {
        // No-op
    }

    override update(): void {
        this.apply();
    }

    override delete(): void {
        const group = getSecurityGroup(this.definition.region, this.definition.security_group_id);
        if (!group) {
            cli.output(`Security group ${this.definition.security_group_id} is gone already`);
            return;
        }
        const have = currentRules(group, this.port);
        revokeSecurityGroupIngress(this.definition.region, group.id, this.port, have.cidrs, have.sgIds);
        this.state.allowed_cidrs = [];
        this.state.allowed_security_group_ids = [];
        cli.output(`Removed ${have.cidrs.length + have.sgIds.length} rule(s) for port ${this.port} from ${group.id}`);
    }

    override checkReadiness(): boolean {
        return getSecurityGroup(this.definition.region, this.definition.security_group_id) !== undefined;
    }

    /** Makes the security group's rules for the port the definition's. */
    private apply(): void {
        const group = getSecurityGroup(this.definition.region, this.definition.security_group_id);
        if (!group) {
            throw new Error(`Security group ${this.definition.security_group_id} not found`);
        }
        const { added, removed } = updateSecurityGroupRules(
            this.definition.region,
            group,
            this.port,
            [...(this.definition.allowed_cidr_blocks ?? [])],
            [...(this.definition.allowed_security_group_names ?? [])],
            this.definition.vpc_id,
        );
        const after = getSecurityGroup(this.definition.region, group.id);
        const now: { cidrs: string[]; sgIds: string[] } = after ? currentRules(after, this.port) : { cidrs: [], sgIds: [] };
        this.state.allowed_cidrs = now.cidrs;
        this.state.allowed_security_group_ids = now.sgIds;
        const changed = added.cidrs.length + added.sgIds.length + removed.cidrs.length + removed.sgIds.length;
        cli.output(changed === 0
            ? `Rules for port ${this.port} on ${group.id} are up to date`
            : `Port ${this.port} on ${group.id}: added ${[...added.cidrs, ...added.sgIds].join(", ") || "nothing"}, removed ${[...removed.cidrs, ...removed.sgIds].join(", ") || "nothing"}`);
    }
}
