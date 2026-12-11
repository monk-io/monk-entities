import {
    AWSNeptuneEntity,
    AWSNeptuneDefinition,
    AWSNeptuneState,
    XmlNode,
    child,
    flatStrings,
    isNotFound,
    listOf,
    tagParams,
    textOf,
} from "./neptune-base.ts";
import { action, Args } from "monkec/base";
import { ensureOwned, leaveAdopted, deleteIfExists } from "monkec/resilience";
import cli from "cli";

/**
 * Definition interface for AWS Neptune Cluster Parameter Group entity.
 * Configures cluster-level parameters for Neptune.
 * @interface ClusterParameterGroupDefinition
 */
export interface ClusterParameterGroupDefinition extends AWSNeptuneDefinition {
    /** @description Name for the cluster parameter group (1-255 chars) */
    db_cluster_parameter_group_name: string;

    /** @description DB parameter group family, matching the cluster's engine version (e.g., neptune1.4) */
    db_parameter_group_family: string;

    /** @description Human-readable description of the parameter group */
    parameter_group_description?: string;

    /** @description Parameters to set in the group, by name (e.g., neptune_enable_audit_log: "1") */
    parameters?: Record<string, string>;

    /** @description Resource tags for the parameter group */
    tags?: Record<string, string>;

    /** @description Use a cluster parameter group of this name that someone else made, as it is: Monk never changes its parameters or deletes it. Without it, such a group is refused */
    adopt?: boolean;
}

/**
 * State interface for AWS Neptune Cluster Parameter Group entity.
 * Contains runtime information about the created parameter group.
 * @interface ClusterParameterGroupState
 */
export interface ClusterParameterGroupState extends AWSNeptuneState {
    /** @description Full ARN of the parameter group */
    db_cluster_parameter_group_arn?: string;

    /** @description Parameter group name */
    db_cluster_parameter_group_name?: string;

    /** @description Parameter group family */
    db_parameter_group_family?: string;
}

/** A parameter group as DescribeDBClusterParameterGroups reports it. */
interface GroupInfo {
    arn?: string;
    name: string;
    family?: string;
}


/**
 * @description AWS Neptune Cluster Parameter Group entity.
 * Creates and manages Neptune cluster parameter groups for configuring cluster-level settings.
 * Changed parameters take effect when the cluster's instances reboot.
 *
 * ## Secrets
 * - Reads: none (authenticated via AWS provider)
 * - Writes: none
 *
 * ## State Fields for Composition
 * - `state.db_cluster_parameter_group_arn` - Parameter group ARN
 * - `state.db_cluster_parameter_group_name` - Parameter group name for cluster configuration
 *
 * ## Composing with Other Entities
 * Works with:
 * - `aws-neptune/cluster` - Apply this parameter group to clusters
 */
export class ClusterParameterGroup extends AWSNeptuneEntity<ClusterParameterGroupDefinition, ClusterParameterGroupState> {

    private parseGroup(n: XmlNode): GroupInfo {
        return {
            arn: textOf(n, "DBClusterParameterGroupArn"),
            name: textOf(n, "DBClusterParameterGroupName") ?? "",
            family: textOf(n, "DBParameterGroupFamily"),
        };
    }


    static readonly readiness = { period: 5, initialDelay: 2, attempts: 12 };

    override create(): void {
        const name = this.definition.db_cluster_parameter_group_name;
        const { resource: info, existing } = ensureOwned<GroupInfo>({
            find: () => this.describeGroup(name),
            create: () => this.createGroup(name),
            ownerOf: (g) => this.ownerOf(g.arn),
            owner: this.path,
            adopt: this.definition.adopt,
            ownedBefore: !!this.state.db_cluster_parameter_group_arn && !this.state.existing,
            what: `Neptune cluster parameter group ${name}`,
        });
        this.state.existing = existing;
        this.state.db_cluster_parameter_group_arn = info.arn;
        this.state.db_cluster_parameter_group_name = info.name;
        this.state.db_parameter_group_family = info.family;
        if (!existing) this.applyParameters();
    }

    private createGroup(name: string): GroupInfo {
        const params: Record<string, string> = {
            DBClusterParameterGroupName: name,
            DBParameterGroupFamily: this.definition.db_parameter_group_family,
            Description: this.definition.parameter_group_description || `Neptune cluster parameter group ${name}`,
        };
        tagParams(params, this.createTags(this.definition.tags));
        cli.output(`Creating cluster parameter group ${name}`);
        const created = child(this.send("CreateDBClusterParameterGroup", params, false), "DBClusterParameterGroup");
        if (!created) throw new Error("CreateDBClusterParameterGroup answered without a DBClusterParameterGroup");
        return this.parseGroup(created);
    }

    override checkReadiness(): boolean {
        if (!this.state.db_cluster_parameter_group_name) return false;
        return this.describeGroup(this.state.db_cluster_parameter_group_name) !== undefined;
    }

    checkLiveness(): boolean {
        return this.checkReadiness();
    }

    override update(): void {
        if (leaveAdopted(this.state.existing, `cluster parameter group ${this.state.db_cluster_parameter_group_name}`, "update")) return;
        const name = this.state.db_cluster_parameter_group_name;
        const live = name ? this.describeGroup(name) : undefined;
        if (!live) {
            cli.output("Cluster parameter group not found; creating it");
            this.create();
            return;
        }
        if (this.definition.db_parameter_group_family !== live.family) {
            cli.output(`db_parameter_group_family changed to ${this.definition.db_parameter_group_family}; a parameter group's family can't change, ${live.name} stays ${live.family}`);
        }
        this.applyParameters();
        if (live.arn) this.syncTags(live.arn, this.definition.tags);
    }

    override delete(): void {
        const name = this.state.db_cluster_parameter_group_name;
        if (!name) {
            cli.output("Cluster parameter group was never created; nothing to delete");
            return;
        }
        if (leaveAdopted(this.state.existing, `cluster parameter group ${name}`, "delete")) return;
        // Fails (and is tried again) while a cluster being deleted still uses it.
        const deleted = deleteIfExists(() => { this.send("DeleteDBClusterParameterGroup", { DBClusterParameterGroupName: name }, true); });
        cli.output(deleted ? `Cluster parameter group ${name} deleted` : `Cluster parameter group ${name} is gone already`);
    }

    /** Sets the definition's parameters where the group's differ. */
    private applyParameters(): void {
        const name = this.state.db_cluster_parameter_group_name;
        const want = flatStrings(this.definition.parameters);
        if (!name || Object.keys(want).length === 0) return;
        const have: Record<string, string | undefined> = {};
        for (const p of this.parameters(name)) have[p.name] = p.value;
        const changes = Object.entries(want).filter(([k, v]) => have[k] !== v);
        // ModifyDBClusterParameterGroup takes up to 20 parameters at a time.
        for (let i = 0; i < changes.length; i += 20) {
            const params: Record<string, string> = { DBClusterParameterGroupName: name };
            changes.slice(i, i + 20).forEach(([k, v], j) => {
                params[`Parameters.Parameter.${j + 1}.ParameterName`] = k;
                params[`Parameters.Parameter.${j + 1}.ParameterValue`] = v;
                params[`Parameters.Parameter.${j + 1}.ApplyMethod`] = "pending-reboot";
            });
            this.send("ModifyDBClusterParameterGroup", params, true);
        }
        if (changes.length > 0) {
            cli.output(`Set ${changes.map(([k]) => k).join(", ")} in ${name}; they take effect when the cluster's instances reboot`);
        }
    }

    /** Every parameter of the group, with its value (none when it has the default). */
    private parameters(name: string): { name: string; value?: string; source?: string; modifiable: boolean }[] {
        return this.describeAll("DescribeDBClusterParameters", { DBClusterParameterGroupName: name }, "Parameters").map((p) => ({
            name: textOf(p, "ParameterName") ?? "",
            value: textOf(p, "ParameterValue"),
            source: textOf(p, "Source"),
            modifiable: textOf(p, "IsModifiable") === "true",
        }));
    }

    /** The parameter group with this name, or undefined if there is none. */
    private describeGroup(name: string): GroupInfo | undefined {
        try {
            const result = this.send("DescribeDBClusterParameterGroups", { DBClusterParameterGroupName: name }, true);
            const n = listOf(result, "DBClusterParameterGroups")[0];
            return n ? this.parseGroup(n) : undefined;
        } catch (e) {
            if (isNotFound(e)) return undefined;
            throw e;
        }
    }

    private requireName(): string {
        if (!this.state.db_cluster_parameter_group_name) throw new Error("Parameter group not created yet");
        return this.state.db_cluster_parameter_group_name;
    }

    // ==================== Actions ====================

    /**
     * Get detailed parameter group information
     */
    @action("get-info")
    getInfo(_args?: Args): void {
        const name = this.requireName();
        const info = this.describeGroup(name);
        if (!info) throw new Error(`Parameter group ${name} not found`);
        cli.output("==================================================");
        cli.output(`Cluster Parameter Group: ${info.name}`);
        cli.output("==================================================");
        cli.output(`ARN: ${info.arn}`);
        cli.output(`Family: ${info.family}`);
        cli.output("==================================================");
    }

    /**
     * List all parameters in the group
     */
    @action("list-parameters")
    listParameters(_args?: Args): void {
        const name = this.requireName();
        const params = this.parameters(name);
        cli.output("==================================================");
        cli.output(`Parameters in: ${name}`);
        cli.output("==================================================");
        if (params.length === 0) {
            cli.output("No parameters found.");
        }
        for (const p of params) {
            cli.output(`${p.name}`);
            cli.output(`   Value: ${p.value ?? "(default)"}`);
            cli.output(`   Source: ${p.source ?? "unknown"}${p.modifiable ? "" : ", not modifiable"}`);
            cli.output("");
        }
        cli.output("==================================================");
    }

    /**
     * Reset parameters to default values (parameter_names: comma-separated; all when left out)
     */
    @action("reset-parameters")
    resetParameters(args?: Args): void {
        const name = this.requireName();
        const params: Record<string, string> = { DBClusterParameterGroupName: name };
        if (args?.parameter_names) {
            args.parameter_names.split(",").map((n) => n.trim()).filter((n) => n).forEach((n, i) => {
                params[`Parameters.Parameter.${i + 1}.ParameterName`] = n;
                params[`Parameters.Parameter.${i + 1}.ApplyMethod`] = "pending-reboot";
            });
        } else {
            params.ResetAllParameters = "true";
        }
        this.send("ResetDBClusterParameterGroup", params, true);
        cli.output(`Parameters reset for ${name}`);
    }
}
