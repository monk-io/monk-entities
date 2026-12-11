import { action, Args } from "monkec/base";
import cli from "cli";
import secret from "secret";
import { ensureOwned, leaveAdopted } from "monkec-ts/resilience";
import { EKSEntity, EKSDefinition, requestToken, defined, sameSet, awsErrorType, flatStrings, OWNER_TAG, priceOr, Rate, HOURS_PER_MONTH } from "./eks-base.ts";

/** What AWS charges per cluster hour in every commercial region (2026-12-10). */
const CONTROL_PLANE_HOURLY = 0.1;

/** What a cluster on a version in extended support costs on top (2026-12-10). */
const EXTENDED_SUPPORT_HOURLY = 0.5;

/**
 * An EKS cluster.
 * @interface ClusterDefinition
 */
export interface ClusterDefinition extends EKSDefinition {
    /**
     * @description Cluster name, unique in the account and region
     */
    name: string;

    /**
     * @description ARN of the IAM role EKS acts as (trusts eks.amazonaws.com, with AmazonEKSClusterPolicy)
     */
    role_arn: string;

    /**
     * @description Subnets for the control plane's network interfaces, in at least two availability zones
     */
    subnet_ids: string[];

    /**
     * @description Security groups for the control plane's network interfaces, besides the one EKS makes
     */
    security_group_ids?: string[];

    /**
     * @description Kubernetes version, e.g. 1.33 (default: EKS's default). Raising it upgrades the cluster, one minor version at a time.
     */
    version?: string;

    /**
     * @description Whether the API server is reachable from the internet (default true)
     */
    endpoint_public_access?: boolean;

    /**
     * @description Whether the API server is reachable from inside the VPC (default false)
     */
    endpoint_private_access?: boolean;

    /**
     * @description CIDR blocks the public API server endpoint accepts (default 0.0.0.0/0)
     */
    public_access_cidrs?: string[];

    /**
     * @description How the cluster authenticates IAM principals: API (default) or API_AND_CONFIG_MAP
     */
    authentication_mode?: string;

    /**
     * @description Control plane logs to send to CloudWatch: api, audit, authenticator, controllerManager, scheduler
     */
    logging?: string[];

    /**
     * @description Resource tags
     */
    tags?: Record<string, string>;

    /**
     * @description Use a cluster of this name that someone else made, as it is: Monk never changes or deletes it. Without it, such a cluster is refused
     */
    adopt?: boolean;

    /**
     * @description Name of a Monk secret to write a kubeconfig for the cluster to, for k8s entities' kubeconfig_secret. It holds no credentials: its user runs aws eks get-token, which Monk answers with its own AWS credentials. Removed when the entity is deleted.
     */
    kubeconfig_secret?: string;
}

/**
 * What an EKS cluster reports.
 * @interface ClusterState
 */
export interface ClusterState {
    /** @description Cluster name, for k8s/cluster's eks_cluster */
    name?: string;
    /** @description Region, for k8s/cluster's eks_region */
    region?: string;
    /** @description Cluster ARN */
    arn?: string;
    /** @description CREATING, ACTIVE, UPDATING, DELETING or FAILED */
    status?: string;
    /** @description API server URL */
    endpoint?: string;
    /** @description The API server's CA certificate, base64-encoded PEM */
    ca?: string;
    /** @description Kubernetes version */
    version?: string;
    /** @description EKS platform version */
    platform_version?: string;
    /** @description OIDC issuer URL, for IAM roles for service accounts */
    oidc_issuer?: string;
    /** @description Security group EKS made for the control plane and nodes */
    cluster_security_group_id?: string;
    /** @description VPC of the cluster */
    vpc_id?: string;
    /** @description Someone else made the cluster and the definition adopts it (adopt: true): Monk never changes or deletes it */
    existing?: boolean;
    /** @description The older name of existing, read as it by stacks from before */
    adopted?: boolean;
    /** @description The Monk secret the kubeconfig was written to */
    kubeconfig_secret?: string;
}

/**
 * @description An Amazon EKS cluster.
 * Creates an EKS control plane with the Monk cluster's AWS credentials. Its
 * creator, that same AWS identity, gets cluster admin, so k8s entities reach
 * it with eks_cluster and eks_region and no kubeconfig. Nodes come from
 * aws-eks/node-group.
 *
 * Creating a cluster takes 10 to 15 minutes; the entity is ready when it is
 * ACTIVE. Raising version upgrades it; endpoint access, logging, subnets
 * and security groups are updated in place. EKS runs one update at a time,
 * so the entity starts them one after another and is ready when the
 * cluster matches its definition.
 *
 * Deleting the entity deletes the cluster once its node groups are gone,
 * and waits the minutes AWS takes to finish, so the VPC can go after it.
 *
 * A cluster of this name that someone else made (it doesn't carry the
 * entity's monk.io/owner tag) is refused unless adopt: true, and then left
 * as it is: the entity reports it, and deleting the entity leaves it in
 * place.
 *
 * ## Secrets
 * - Reads: none (authenticated via AWS provider)
 * - Writes: `kubeconfig_secret`, when set: a kubeconfig whose user runs
 *   aws eks get-token, so it holds no token
 *
 * ## State Fields for Composition
 * - `state.name`, `state.region` - for k8s/cluster's eks_cluster and eks_region
 * - `state.endpoint`, `state.ca` - the API server and its CA
 * - `state.oidc_issuer` - for IAM roles for service accounts
 * - `state.cluster_security_group_id`
 * - `state.kubeconfig_secret` - for k8s entities' kubeconfig_secret
 *
 * ## Composing with Other Entities
 * Works with:
 * - `aws-ec2/subnet`, `aws-iam/iam-role` - what it runs in and as
 * - `aws-eks/node-group`, `aws-eks/addon`, `aws-eks/access-entry`
 * - `k8s/cluster` and every k8s entity - eks_cluster and eks_region
 */
export class Cluster extends EKSEntity<ClusterDefinition, ClusterState> {
    /** Clusters take 10 to 15 minutes to create: up to 30. */
    static readiness = { period: 20, initialDelay: 30, attempts: 90 };

    /** Deleting takes some minutes, after the node groups: up to 30. */
    static deletion = { period: 20, attempts: 90 };

    override create(): void {
        const d = this.definition;
        const path = `/clusters/${encodeURIComponent(d.name)}`;
        const { resource, existing } = ensureOwned<any>({
            find: () => this.find(`looking up cluster ${d.name}`, path)?.cluster,
            create: () => {
                if (!d.role_arn) throw new Error("role_arn is required");
                if ((d.subnet_ids ?? []).length < 2) throw new Error("subnet_ids needs subnets in at least two availability zones");
                const body = defined({
                    name: d.name,
                    version: d.version,
                    roleArn: d.role_arn,
                    resourcesVpcConfig: this.vpcConfig(),
                    logging: this.logging(),
                    accessConfig: { authenticationMode: d.authentication_mode ?? "API", bootstrapClusterCreatorAdminPermissions: true },
                    tags: { ...flatStrings(d.tags), [OWNER_TAG]: this.path },
                    clientRequestToken: requestToken(),
                });
                const res = this.send(`creating cluster ${d.name}`, "POST", "/clusters", body, true);
                cli.output(`creating EKS cluster ${d.name}; this takes 10 to 15 minutes`);
                return res.cluster;
            },
            ownerOf: (c) => c.tags?.[OWNER_TAG],
            owner: this.path,
            adopt: d.adopt,
            ownedBefore: !!this.state.arn && !this.adopted(),
            what: `EKS cluster ${d.name}`,
        });
        this.note(resource);
        this.state.existing = existing;
        this.state.adopted = undefined;
    }

    override update(): void {
        const d = this.definition;
        if (leaveAdopted(this.adopted(), `EKS cluster ${d.name}`, "update")) {
            const live = this.describe();
            this.note(live);
            if (live?.status === "ACTIVE") this.writeKubeconfig(live);
            return;
        }
        const live = this.describe();
        if (!live) {
            this.create();
            return;
        }
        this.note(live);
        if (d.tags && live.arn) {
            this.send(`tagging cluster ${d.name}`, "POST", `/tags/${encodeURIComponent(live.arn)}`, { tags: flatStrings(d.tags) });
        }
        if (live.status !== "ACTIVE") {
            cli.output(`EKS cluster ${d.name} is ${live.status}; the changes follow once it is ACTIVE`);
            return;
        }
        const started = this.converge(live);
        if (started) cli.output(started);
        else this.writeKubeconfig(live);
    }

    override delete(): void {
        this.dropKubeconfig();
        if (leaveAdopted(this.adopted(), `EKS cluster ${this.definition.name}`, "delete")) return;
        try {
            if (this.startDelete(`deleting cluster ${this.definition.name}`, this.base(), () => this.describe()?.status)) {
                cli.output(`deleting EKS cluster ${this.definition.name}; AWS takes some minutes to finish`);
            }
        } catch (err) {
            // Retried until the node groups are gone.
            if (awsErrorType(err) === "ResourceInUseException") {
                throw new Error(`EKS cluster ${this.definition.name} still has node groups`);
            }
            throw err;
        }
        this.state.status = "DELETING";
    }

    override checkDeleted(): boolean {
        if (this.adopted()) return true;
        const live = this.describe();
        if (!live) return true;
        cli.output(`EKS cluster ${this.definition.name} is ${live.status}`);
        return false;
    }

    override checkReadiness(): boolean {
        const live = this.describe();
        if (!live) {
            cli.output(`EKS cluster ${this.definition.name} not found`);
            return false;
        }
        this.note(live);
        if (live.status === "FAILED") throw new Error(`EKS cluster ${this.definition.name} failed to create; delete it and create it again`);
        if (live.status !== "ACTIVE") {
            cli.output(`EKS cluster ${this.definition.name} is ${live.status}`);
            return false;
        }
        // EKS runs one update at a time, so changes it could not take with
        // the last one are started here, one by one. An adopted cluster is
        // left as it is.
        const started = this.adopted() ? undefined : this.converge(live);
        if (started) {
            cli.output(started);
            return false;
        }
        this.writeKubeconfig(live);
        return true;
    }

    /** Shows the cluster's status and the updates in progress. */
    @action("status")
    status(_args?: Args): void {
        const live = this.describe();
        if (!live) {
            cli.output("not found");
            return;
        }
        cli.output(`${live.name}: ${live.status}, Kubernetes ${live.version} (${live.platformVersion})`);
        cli.output(`endpoint: ${live.endpoint}`);
        const updates = this.find("listing updates", `${this.base()}/updates`)?.updateIds ?? [];
        for (const id of updates) {
            const u = this.find(`reading update ${id}`, `${this.base()}/updates/${encodeURIComponent(id)}`)?.update;
            if (u && u.status === "InProgress") cli.output(`update ${u.type}: ${u.status}`);
        }
    }

    /** Shows what the cluster costs a month: its control plane, without nodes. */
    @action("get-cost-estimate")
    getCostEstimate(_args?: Args): void {
        const e = this.estimate();
        cli.output(`Cost estimate for EKS cluster ${this.definition.name}`);
        cli.output(`Region: ${this.definition.region}`);
        cli.output(`Kubernetes version: ${e.version ?? "unknown"}${e.extended ? " (extended support)" : ""}`);
        cli.output(`Prices: ${e.base.source}`);
        cli.output(`  Control plane: $${e.base.usd.toFixed(2)} per hour`);
        if (e.extended) cli.output(`  Extended support: $${e.extended.usd.toFixed(2)} per hour (${e.extended.source})`);
        cli.output(`ESTIMATED MONTHLY COST: $${e.monthly.toFixed(2)}`);
        cli.output(`Notes:`);
        cli.output(`  - ${HOURS_PER_MONTH} hours a month`);
        cli.output(`  - Nodes are not included: each aws-eks/node-group reports its own cost`);
        cli.output(`  - Load balancers, EBS volumes, data transfer and CloudWatch logs the cluster's workloads use are not included`);
        if (!e.extended) cli.output(`  - A version past standard support costs about $${EXTENDED_SUPPORT_HOURLY.toFixed(2)} an hour more, until the cluster is upgraded`);
    }

    /** The cluster's monthly cost, in the form Monk's billing reads. */
    @action("costs")
    costs(_args?: Args): void {
        const type = "aws-eks-cluster";
        if (!this.state.arn || this.adopted()) {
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

    /** The cluster's hourly prices and what a month of them comes to. */
    private estimate(): { version?: string; base: Rate; extended?: Rate; monthly: number } {
        const region = this.definition.region;
        const version = this.describe()?.version ?? this.state.version ?? this.definition.version;
        const where = { regionCode: region, locationType: "AWS Region" };
        const base = priceOr("AmazonEKS", { ...where, operation: "CreateOperation" },
            (p) => /AmazonEKS-Hours:perCluster$/.test(p.attributes.usagetype ?? ""), CONTROL_PLANE_HOURLY, `EKS cluster price in ${region}`);
        let extended: Rate | undefined;
        if (version && this.versionStatus(version) === "EXTENDED_SUPPORT") {
            extended = priceOr("AmazonEKS", { ...where, operation: "ExtendedSupport" },
                (p) => /AmazonEKS-Hours:extendedSupport$/.test(p.attributes.usagetype ?? ""), EXTENDED_SUPPORT_HOURLY, `EKS extended support price in ${region}`);
        }
        return { version, base, extended, monthly: (base.usd + (extended?.usd ?? 0)) * HOURS_PER_MONTH };
    }

    /** STANDARD_SUPPORT or EXTENDED_SUPPORT for a Kubernetes version; undefined if EKS does not say. */
    private versionStatus(version: string): string | undefined {
        try {
            const res = this.send("reading Kubernetes versions", "GET", `/cluster-versions?clusterVersions=${encodeURIComponent(version)}`);
            const found = (res.clusterVersions ?? []).find((v: any) => v.clusterVersion === version);
            return found?.versionStatus;
        } catch (_e) {
            return undefined;
        }
    }

    /**
     * Writes a kubeconfig for the cluster to kubeconfig_secret, if set. Its
     * user runs aws eks get-token, which Monk's k8s entities answer with
     * Monk's AWS credentials, so it holds no token.
     */
    private writeKubeconfig(c: any): void {
        const name = this.definition.kubeconfig_secret;
        if (!name || !c?.endpoint || !c?.certificateAuthority?.data) return;
        const config = kubeconfig(c.arn ?? c.name, c.name, this.definition.region, c.endpoint, c.certificateAuthority.data);
        if (this.state.kubeconfig_secret === name && readSecret(name) === config) return;
        if (this.state.kubeconfig_secret && this.state.kubeconfig_secret !== name) this.dropKubeconfig();
        secret.set(name, config);
        this.state.kubeconfig_secret = name;
        cli.output(`wrote a kubeconfig for EKS cluster ${c.name} to secret ${name}`);
    }

    /** Removes the kubeconfig secret this entity wrote. */
    private dropKubeconfig(): void {
        const name = this.state.kubeconfig_secret;
        if (!name) return;
        try {
            secret.remove(name);
        } catch (_e) {
            // gone already
        }
        this.state.kubeconfig_secret = undefined;
    }

    /**
     * Starts the first update the cluster needs to match the definition:
     * the version, then endpoint access, then subnets and security groups,
     * then logging. Returns what it started, or nothing if none is needed.
     */
    private converge(live: any): string | undefined {
        // A cluster stays ACTIVE through some updates (logging, for one),
        // and EKS refuses the next one until it is done.
        try {
            return this.startNext(live);
        } catch (err) {
            if (awsErrorType(err) === "ResourceInUseException") return `EKS cluster ${this.definition.name} has an update in progress; the next change follows it`;
            throw err;
        }
    }

    private startNext(live: any): string | undefined {
        const d = this.definition;
        if (d.version && d.version !== live.version) {
            this.send(`upgrading cluster ${d.name} to ${d.version}`, "POST", `${this.base()}/updates`, { version: d.version, clientRequestToken: requestToken() }, true);
            return `upgrading EKS cluster ${d.name} from ${live.version} to ${d.version}`;
        }
        const vpc = live.resourcesVpcConfig ?? {};
        const want = this.vpcConfig();
        const access = vpc.endpointPublicAccess !== want.endpointPublicAccess || vpc.endpointPrivateAccess !== want.endpointPrivateAccess ||
            (want.publicAccessCidrs !== undefined && !sameSet(vpc.publicAccessCidrs, want.publicAccessCidrs));
        if (access) {
            const config = defined({ endpointPublicAccess: want.endpointPublicAccess, endpointPrivateAccess: want.endpointPrivateAccess, publicAccessCidrs: want.publicAccessCidrs });
            this.send(`updating cluster ${d.name}`, "POST", `${this.base()}/update-config`, { resourcesVpcConfig: config, clientRequestToken: requestToken() }, true);
            return `updating EKS cluster ${d.name}'s endpoint access`;
        }
        if (!sameSet(vpc.subnetIds, want.subnetIds) || !sameSet(vpc.securityGroupIds, want.securityGroupIds ?? [])) {
            const config = { subnetIds: want.subnetIds, securityGroupIds: want.securityGroupIds ?? [] };
            this.send(`updating cluster ${d.name}`, "POST", `${this.base()}/update-config`, { resourcesVpcConfig: config, clientRequestToken: requestToken() }, true);
            return `updating EKS cluster ${d.name}'s subnets and security groups`;
        }
        const enabled = (live.logging?.clusterLogging ?? []).filter((l: any) => l.enabled).flatMap((l: any) => l.types ?? []);
        if (!sameSet(enabled, d.logging ?? [])) {
            this.send(`updating cluster ${d.name}'s logging`, "POST", `${this.base()}/update-config`, { logging: this.logging(true), clientRequestToken: requestToken() }, true);
            return `updating EKS cluster ${d.name}'s logging`;
        }
        return undefined;
    }

    private base(): string {
        return `/clusters/${encodeURIComponent(this.definition.name)}`;
    }

    /** Whether the cluster is someone else's, adopted: state.existing, or adopted in state from before. */
    private adopted(): boolean {
        return !!(this.state.existing || this.state.adopted);
    }

    private describe(): any | null {
        return this.find(`reading cluster ${this.definition.name}`, this.base())?.cluster ?? null;
    }

    private vpcConfig(): any {
        const d = this.definition;
        return defined({
            subnetIds: d.subnet_ids,
            securityGroupIds: d.security_group_ids,
            endpointPublicAccess: d.endpoint_public_access ?? true,
            endpointPrivateAccess: d.endpoint_private_access ?? false,
            publicAccessCidrs: d.public_access_cidrs,
        });
    }

    /** The logging setting; with all, the types not wanted are turned off too. */
    private logging(all = false): any | undefined {
        const types = this.definition.logging ?? [];
        const every = ["api", "audit", "authenticator", "controllerManager", "scheduler"];
        const off = every.filter((t) => types.indexOf(t) < 0);
        const entries: any[] = [];
        if (types.length > 0) entries.push({ types, enabled: true });
        if (all && off.length > 0) entries.push({ types: off, enabled: false });
        return entries.length > 0 ? { clusterLogging: entries } : undefined;
    }

    private note(c: any): void {
        if (!c) return;
        this.state.name = c.name;
        this.state.region = this.definition.region;
        this.state.arn = c.arn;
        this.state.status = c.status;
        this.state.endpoint = c.endpoint;
        this.state.ca = c.certificateAuthority?.data;
        this.state.version = c.version;
        this.state.platform_version = c.platformVersion;
        this.state.oidc_issuer = c.identity?.oidc?.issuer;
        this.state.cluster_security_group_id = c.resourcesVpcConfig?.clusterSecurityGroupId;
        this.state.vpc_id = c.resourcesVpcConfig?.vpcId;
    }
}

/** A secret's value; undefined when there is none. */
function readSecret(name: string): string | undefined {
    try {
        return secret.get(name) ?? undefined;
    } catch (_e) {
        return undefined;
    }
}

/**
 * A kubeconfig for an EKS cluster whose user runs aws eks get-token, as
 * aws eks update-kubeconfig writes it; values are quoted as JSON strings,
 * which YAML reads as they are.
 */
export function kubeconfig(id: string, cluster: string, region: string, endpoint: string, ca: string): string {
    const q = (v: string) => JSON.stringify(v);
    const args = ["--region", region, "eks", "get-token", "--cluster-name", cluster, "--output", "json"];
    return [
        "apiVersion: v1",
        "kind: Config",
        "clusters:",
        `- name: ${q(id)}`,
        "  cluster:",
        `    server: ${q(endpoint)}`,
        `    certificate-authority-data: ${q(ca)}`,
        "contexts:",
        `- name: ${q(id)}`,
        "  context:",
        `    cluster: ${q(id)}`,
        `    user: ${q(id)}`,
        `current-context: ${q(id)}`,
        "users:",
        `- name: ${q(id)}`,
        "  user:",
        "    exec:",
        "      apiVersion: client.authentication.k8s.io/v1beta1",
        "      command: aws",
        `      args: [${args.map(q).join(", ")}]`,
        "",
    ].join("\n");
}
