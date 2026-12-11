import { action, Args } from "monkec/base";
import cli from "cli";
import { ensureOwned, leaveAdopted } from "monkec-ts/resilience";
import { EKSEntity, EKSDefinition, requestToken, defined, flatStrings, awsErrorType, OWNER_TAG, priceOr, Rate, HOURS_PER_MONTH } from "./eks-base.ts";

/**
 * Linux on-demand prices of common node types in us-east-1, USD an hour,
 * from the AWS Price List on 2026-12-10: used when the Price List API can
 * not be read.
 */
const FALLBACK_HOURLY: Record<string, number> = {
    "t3.small": 0.0208, "t3.medium": 0.0416, "t3.large": 0.0832, "t3.xlarge": 0.1664,
    "t4g.small": 0.0168, "t4g.medium": 0.0336, "t4g.large": 0.0672, "t4g.xlarge": 0.1344,
    "m5.large": 0.096, "m6i.large": 0.096, "m7i.large": 0.1008, "m6g.large": 0.077, "m7g.large": 0.0816,
    "c5.large": 0.085, "c6i.large": 0.085, "r5.large": 0.126, "r6i.large": 0.126,
};

/** gp3 storage in us-east-1, USD a GiB-month (2026-12-10). */
const FALLBACK_GP3 = 0.08;

/**
 * A taint that keeps pods off nodes unless they tolerate it.
 * @interface Taint
 */
export interface Taint {
    /** @description Key */
    key: string;
    /** @description Value */
    value?: string;
    /** @description NO_SCHEDULE, NO_EXECUTE or PREFER_NO_SCHEDULE */
    effect: string;
}

/**
 * EC2 nodes for an EKS cluster.
 * @interface NodeGroupDefinition
 */
export interface NodeGroupDefinition extends EKSDefinition {
    /**
     * @description Name of the EKS cluster
     */
    cluster_name: string;

    /**
     * @description Node group name, unique in the cluster
     */
    name: string;

    /**
     * @description ARN of the IAM role the nodes run as (trusts ec2.amazonaws.com, with AmazonEKSWorkerNodePolicy, AmazonEKS_CNI_Policy and AmazonEC2ContainerRegistryReadOnly)
     */
    node_role_arn: string;

    /**
     * @description Subnets for the nodes
     */
    subnet_ids: string[];

    /**
     * @description EC2 instance types, e.g. [t3.medium] (default t3.medium)
     */
    instance_types?: string[];

    /**
     * @description Nodes to run (default 2)
     */
    desired_size?: number;

    /**
     * @description Fewest nodes (default 1)
     */
    min_size?: number;

    /**
     * @description Most nodes (default: desired_size)
     */
    max_size?: number;

    /**
     * @description Root disk size of each node in GiB (default 20)
     */
    disk_size?: number;

    /**
     * @description ON_DEMAND (default) or SPOT
     */
    capacity_type?: string;

    /**
     * @description AMI type, e.g. AL2023_x86_64_STANDARD or AL2023_ARM_64_STANDARD (default: EKS's for the instance type)
     */
    ami_type?: string;

    /**
     * @description Kubernetes version of the nodes (default: the cluster's). Raising it upgrades the nodes.
     */
    version?: string;

    /**
     * @description Kubernetes labels on the nodes
     */
    labels?: Record<string, string>;

    /**
     * @description Kubernetes taints on the nodes
     */
    taints?: Taint[];

    /**
     * @description Resource tags
     */
    tags?: Record<string, string>;

    /**
     * @description Use a node group of this name in the cluster that someone else made, as it is: Monk never changes or deletes it. Without it, such a node group is refused
     */
    adopt?: boolean;
}

/**
 * What a node group reports.
 * @interface NodeGroupState
 */
export interface NodeGroupState {
    /** @description Node group name */
    name?: string;
    /** @description Node group ARN */
    arn?: string;
    /** @description CREATING, ACTIVE, UPDATING, DELETING, CREATE_FAILED, DELETE_FAILED or DEGRADED */
    status?: string;
    /** @description Kubernetes version of the nodes */
    version?: string;
    /** @description Nodes wanted */
    desired_size?: number;
    /** @description Auto Scaling group that runs the nodes */
    autoscaling_group?: string;
    /** @description Someone else made the node group and the definition adopts it (adopt: true): Monk never changes or deletes it */
    existing?: boolean;
}

/**
 * @description EC2 nodes for an Amazon EKS cluster, as a managed node group.
 * Creates a managed node group: EKS runs the nodes in an Auto Scaling group
 * and replaces them on upgrades. The entity is ready when the group is
 * ACTIVE, which takes a few minutes. Size, labels and the Kubernetes
 * version are updated in place, one EKS update after another; instance types, subnets, disk size and the
 * node role are fixed once the group exists.
 *
 * A node group of this name that someone else made (it doesn't carry the
 * entity's monk.io/owner tag) is refused unless adopt: true, and then left
 * as it is, and in place when the entity is deleted.
 *
 * ## Secrets
 * - Reads: none (authenticated via AWS provider)
 * - Writes: none
 *
 * ## State Fields for Composition
 * - `state.status`, `state.autoscaling_group`
 *
 * ## Composing with Other Entities
 * Works with:
 * - `aws-eks/cluster` - the cluster the nodes join
 * - `aws-iam/iam-role` - the node role
 * - k8s entities - depend on the node group so pods have nodes to run on
 */
export class NodeGroup extends EKSEntity<NodeGroupDefinition, NodeGroupState> {
    /** Node groups take a few minutes to create: up to 20. */
    static readiness = { period: 15, initialDelay: 30, attempts: 80 };

    /** Draining and terminating the nodes takes some minutes: up to 30. */
    static deletion = { period: 20, attempts: 90 };

    override create(): void {
        const d = this.definition;
        const { resource, existing } = ensureOwned<any>({
            find: () => this.describe(),
            create: () => {
                if (!d.node_role_arn) throw new Error("node_role_arn is required");
                if ((d.subnet_ids ?? []).length === 0) throw new Error("subnet_ids is required");
                const body = defined({
                    nodegroupName: d.name,
                    nodeRole: d.node_role_arn,
                    subnets: d.subnet_ids,
                    instanceTypes: d.instance_types ?? ["t3.medium"],
                    scalingConfig: this.scaling(),
                    diskSize: d.disk_size,
                    capacityType: d.capacity_type,
                    amiType: d.ami_type,
                    version: d.version,
                    labels: d.labels ? flatStrings(d.labels) : undefined,
                    taints: d.taints?.map((t) => defined({ key: t.key, value: t.value, effect: t.effect })),
                    tags: { ...flatStrings(d.tags), [OWNER_TAG]: this.path },
                    clientRequestToken: requestToken(),
                });
                const res = this.send(`creating node group ${d.name}`, "POST", `${this.clusterPath()}/node-groups`, body, true);
                cli.output(`creating EKS node group ${d.name}; this takes a few minutes`);
                return res.nodegroup;
            },
            ownerOf: (n) => n.tags?.[OWNER_TAG],
            owner: this.path,
            adopt: d.adopt,
            ownedBefore: !!this.state.arn && !this.state.existing,
            what: `node group ${d.name} in cluster ${d.cluster_name}`,
        });
        this.note(resource);
        this.state.existing = existing;
    }

    override update(): void {
        const d = this.definition;
        if (leaveAdopted(this.state.existing, `node group ${d.name}`, "update")) {
            this.note(this.describe());
            return;
        }
        const live = this.describe();
        if (!live) {
            this.create();
            return;
        }
        this.note(live);
        if (live.status !== "ACTIVE" && live.status !== "DEGRADED") {
            cli.output(`node group ${d.name} is ${live.status}; the changes follow once it is ACTIVE`);
            return;
        }
        const started = this.converge(live);
        if (started) cli.output(started);
    }

    override delete(): void {
        if (leaveAdopted(this.state.existing, `node group ${this.definition.name}`, "delete")) return;
        if (this.startDelete(`deleting node group ${this.definition.name}`, this.path_(), () => this.describe()?.status)) {
            cli.output(`deleting EKS node group ${this.definition.name}; AWS takes some minutes to finish`);
        }
        this.state.status = "DELETING";
    }

    override checkDeleted(): boolean {
        if (this.state.existing) return true;
        const live = this.describe();
        if (!live) return true;
        const issues = (live.health?.issues ?? []).map((i: any) => `${i.code}: ${i.message}`).join("; ");
        if (live.status === "DELETE_FAILED") throw new Error(`node group ${this.definition.name} failed to delete${issues ? `: ${issues}` : ""}`);
        cli.output(`node group ${this.definition.name} is ${live.status}`);
        return false;
    }

    override checkReadiness(): boolean {
        const live = this.describe();
        if (!live) {
            cli.output(`node group ${this.definition.name} not found`);
            return false;
        }
        this.note(live);
        const issues = (live.health?.issues ?? []).map((i: any) => `${i.code}: ${i.message}`).join("; ");
        if (live.status === "CREATE_FAILED") throw new Error(`node group ${this.definition.name} failed to create${issues ? `: ${issues}` : ""}`);
        if (live.status !== "ACTIVE") {
            cli.output(`node group ${this.definition.name} is ${live.status}${issues ? `: ${issues}` : ""}`);
            return false;
        }
        // One update at a time: what the last one could not take starts
        // here. An adopted node group is left as it is.
        const started = this.state.existing ? undefined : this.converge(live);
        if (started) {
            cli.output(started);
            return false;
        }
        return true;
    }

    /** Shows the node group's status, size and health. */
    @action("status")
    status(_args?: Args): void {
        const live = this.describe();
        if (!live) {
            cli.output("not found");
            return;
        }
        const s = live.scalingConfig ?? {};
        cli.output(`${live.nodegroupName}: ${live.status}, ${s.desiredSize} nodes (${s.minSize}-${s.maxSize}) of ${(live.instanceTypes ?? []).join(", ")}, Kubernetes ${live.version}`);
        for (const i of live.health?.issues ?? []) cli.output(`issue ${i.code}: ${i.message}`);
    }

    /** Shows what the node group's EC2 instances and their root volumes cost a month. */
    @action("get-cost-estimate")
    getCostEstimate(_args?: Args): void {
        const e = this.estimate();
        cli.output(`Cost estimate for EKS node group ${this.definition.name}`);
        cli.output(`Region: ${this.definition.region}`);
        cli.output(`Nodes: ${e.nodes} x ${e.instanceType}${e.spot ? " (spot)" : ""}, ${e.diskGiB} GiB root volume each`);
        cli.output(`Prices:`);
        cli.output(`  ${e.instanceType}: $${e.instance.usd.toFixed(4)} per hour (${e.instance.source})`);
        cli.output(`  Root volumes: $${e.disk.usd.toFixed(3)} per GiB-month (${e.disk.source})`);
        cli.output(`ESTIMATED MONTHLY COST: $${e.monthly.toFixed(2)}`);
        cli.output(`Notes:`);
        cli.output(`  - ${HOURS_PER_MONTH} hours a month, at the size the group runs at now; the autoscaler or a new desired_size changes it`);
        cli.output(`  - Linux on-demand rates${e.spot ? "; spot instances cost less, by how much varies" : ""}${e.others ? `; only the first instance type, ${e.instanceType}, is priced` : ""}`);
        cli.output(`  - Root volumes priced as gp3; data transfer and the cluster itself (aws-eks/cluster) are not included`);
    }

    /** The node group's monthly cost, in the form Monk's billing reads. */
    @action("costs")
    costs(_args?: Args): void {
        const type = "aws-eks-node-group";
        if (!this.state.arn || this.state.existing) {
            cli.output(JSON.stringify({ type, costs: { month: { amount: "0", currency: "USD" } } }));
            return;
        }
        try {
            const e = this.estimate();
            cli.output(JSON.stringify({ type, costs: { month: { amount: e.monthly.toFixed(2), currency: "USD" } } }));
        } catch (err) {
            cli.output(JSON.stringify({ type, costs: { month: { amount: "0", currency: "USD", error: (err as Error).message } } }));
        }
    }

    /** The node group's prices and what a month of them comes to. */
    private estimate() {
        const d = this.definition;
        const region = d.region;
        const live = this.state.arn ? this.describe() : null;
        const types: string[] = live?.instanceTypes ?? d.instance_types ?? ["t3.medium"];
        const instanceType = types[0];
        const nodes: number = live?.scalingConfig?.desiredSize ?? d.desired_size ?? 2;
        const diskGiB: number = live?.diskSize ?? d.disk_size ?? 20;
        const spot = (live?.capacityType ?? d.capacity_type) === "SPOT";
        const instance: Rate = priceOr("AmazonEC2", {
            regionCode: region, instanceType, operatingSystem: "Linux", tenancy: "Shared", preInstalledSw: "NA", capacitystatus: "Used",
        }, (p) => /BoxUsage/.test(p.attributes.usagetype ?? ""), FALLBACK_HOURLY[instanceType], `on-demand ${instanceType} price in ${region}`);
        const disk: Rate = priceOr("AmazonEC2", { regionCode: region, productFamily: "Storage", volumeApiName: "gp3" },
            (p) => /EBS:VolumeUsage\.gp3$/.test(p.attributes.usagetype ?? ""), FALLBACK_GP3, `gp3 price in ${region}`);
        const monthly = nodes * (instance.usd * HOURS_PER_MONTH + diskGiB * disk.usd);
        return { instanceType, others: types.length > 1, nodes, diskGiB, spot, instance, disk, monthly };
    }

    /**
     * Starts the first update the node group needs to match the
     * definition: the version, then size and labels. Returns what it
     * started, or nothing if none is needed.
     */
    private converge(live: any): string | undefined {
        // EKS refuses an update while another is in progress.
        try {
            return this.startNext(live);
        } catch (err) {
            if (awsErrorType(err) === "ResourceInUseException") return `node group ${this.definition.name} has an update in progress; the next change follows it`;
            throw err;
        }
    }

    private startNext(live: any): string | undefined {
        const d = this.definition;
        if (d.version && d.version !== live.version) {
            this.send(`upgrading node group ${d.name}`, "POST", `${this.path_()}/update-version`, { version: d.version, clientRequestToken: requestToken() }, true);
            return `upgrading EKS node group ${d.name} from ${live.version} to ${d.version}`;
        }
        const want = this.scaling();
        const have = live.scalingConfig ?? {};
        const scale = want.desiredSize !== have.desiredSize || want.minSize !== have.minSize || want.maxSize !== have.maxSize;
        const labels = flatStrings(d.labels);
        const current: Record<string, string> = live.labels ?? {};
        const addOrUpdate: Record<string, string> = {};
        for (const [k, v] of Object.entries(labels)) if (current[k] !== v) addOrUpdate[k] = v;
        const removeLabels = Object.keys(current).filter((k) => !(k in labels));
        const relabel = Object.keys(addOrUpdate).length > 0 || removeLabels.length > 0;
        if (!scale && !relabel) return undefined;
        const body: any = { clientRequestToken: requestToken() };
        if (scale) body.scalingConfig = want;
        if (relabel) body.labels = defined({ addOrUpdateLabels: Object.keys(addOrUpdate).length > 0 ? addOrUpdate : undefined, removeLabels: removeLabels.length > 0 ? removeLabels : undefined });
        this.send(`updating node group ${d.name}`, "POST", `${this.path_()}/update-config`, body, true);
        return `updating EKS node group ${d.name}${scale ? ` to ${want.desiredSize} nodes` : ""}`;
    }

    private scaling(): { desiredSize: number; minSize: number; maxSize: number } {
        const d = this.definition;
        const desired = d.desired_size ?? 2;
        const min = d.min_size ?? Math.min(1, desired);
        const max = d.max_size ?? Math.max(desired, 1);
        if (min > desired || desired > max) throw new Error(`node group sizes must satisfy min_size <= desired_size <= max_size (${min}, ${desired}, ${max})`);
        return { desiredSize: desired, minSize: min, maxSize: max };
    }

    private clusterPath(): string {
        return `/clusters/${encodeURIComponent(this.definition.cluster_name)}`;
    }

    private path_(): string {
        return `${this.clusterPath()}/node-groups/${encodeURIComponent(this.definition.name)}`;
    }

    private describe(): any | null {
        return this.find(`reading node group ${this.definition.name}`, this.path_())?.nodegroup ?? null;
    }

    private note(n: any): void {
        if (!n) return;
        this.state.name = n.nodegroupName;
        this.state.arn = n.nodegroupArn;
        this.state.status = n.status;
        this.state.version = n.version;
        this.state.desired_size = n.scalingConfig?.desiredSize;
        this.state.autoscaling_group = n.resources?.autoScalingGroups?.[0]?.name;
    }
}
