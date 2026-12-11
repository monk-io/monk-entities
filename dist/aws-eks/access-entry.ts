import cli from "cli";
import { ensureOwned, leaveAdopted } from "monkec-ts/resilience";
import { EKSEntity, EKSDefinition, defined, sameSet, requestToken, OWNER_TAG } from "./eks-base.ts";

/**
 * Access to an EKS cluster for an IAM principal.
 * @interface AccessEntryDefinition
 */
export interface AccessEntryDefinition extends EKSDefinition {
    /**
     * @description Name of the EKS cluster
     */
    cluster_name: string;

    /**
     * @description ARN of the IAM user or role to let in
     */
    principal_arn: string;

    /**
     * @description Access policy, by name (AmazonEKSClusterAdminPolicy, AmazonEKSAdminPolicy, AmazonEKSEditPolicy, AmazonEKSViewPolicy) or ARN (default AmazonEKSViewPolicy)
     */
    policy?: string;

    /**
     * @description Namespaces the policy applies to (default: the whole cluster)
     */
    namespaces?: string[];

    /**
     * @description Kubernetes groups the principal is in, for RBAC bindings of your own
     */
    kubernetes_groups?: string[];

    /**
     * @description Use an access entry for this principal that someone else made (the cluster creator's, say), as it is: Monk never changes or deletes it, and grants it no policy. Without it, such an entry is refused
     */
    adopt?: boolean;
}

/**
 * What an access entry reports.
 * @interface AccessEntryState
 */
export interface AccessEntryState {
    /** @description Access entry ARN */
    arn?: string;
    /** @description Kubernetes user name the principal is known by */
    username?: string;
    /** @description Access policy ARN */
    policy_arn?: string;
    /** @description Someone else made the entry and the definition adopts it (adopt: true): Monk never changes or deletes it */
    existing?: boolean;
    /** @description The older name of existing, read as it by stacks from before */
    adopted?: boolean;
}

/**
 * @description Access to an Amazon EKS cluster for an IAM user or role.
 * Lets an IAM principal into the cluster with an EKS access policy, for the
 * whole cluster or some namespaces: a team's role with view access, a CI
 * role with edit access to its namespace. The AWS identity Monk created the
 * cluster with is an admin already.
 *
 * The entry is tagged monk.io/owner with the entity's path; its groups and
 * policies are kept to the definition. An entry for the principal that
 * someone else made is refused unless adopt: true, and then left as it is:
 * no policy is granted, and the entry stays when the entity is deleted.
 *
 * ## Secrets
 * - Reads: none (authenticated via AWS provider)
 * - Writes: none
 *
 * ## State Fields for Composition
 * - `state.username` - the principal's Kubernetes user name
 */
export class AccessEntry extends EKSEntity<AccessEntryDefinition, AccessEntryState> {
    static deletion = { period: 10, attempts: 60 };

    override create(): void {
        const d = this.definition;
        if (!d.principal_arn) throw new Error("principal_arn is required");
        const { resource, existing } = ensureOwned<any>({
            find: () => this.entry(),
            create: () => this.send(`adding access for ${d.principal_arn}`, "POST", `${this.clusterPath()}/access-entries`,
                defined({ principalArn: d.principal_arn, kubernetesGroups: d.kubernetes_groups, tags: { [OWNER_TAG]: this.path }, clientRequestToken: requestToken() }), true).accessEntry,
            ownerOf: (e) => e.tags?.[OWNER_TAG],
            owner: this.path,
            adopt: d.adopt,
            ownedBefore: !!this.state.arn && !this.adopted(),
            what: `access entry for ${d.principal_arn} in cluster ${d.cluster_name}`,
        });
        this.state.existing = existing;
        this.state.adopted = undefined;
        this.state.arn = resource?.accessEntryArn;
        this.state.username = resource?.username;
        if (!existing) this.apply(resource);
    }

    override update(): void {
        if (leaveAdopted(this.adopted(), `access entry for ${this.definition.principal_arn}`, "update")) return;
        const entry = this.entry();
        if (!entry) {
            this.create();
            return;
        }
        this.apply(entry);
    }

    override delete(): void {
        if (leaveAdopted(this.adopted(), `access entry for ${this.definition.principal_arn}`, "delete")) return;
        // Deleting the entry removes its policy associations too.
        this.remove(`removing access for ${this.definition.principal_arn}`, this.entryPath());
    }

    override checkDeleted(): boolean {
        if (this.adopted()) return true;
        return !this.entry();
    }

    override checkReadiness(): boolean {
        const live = this.entry();
        if (!live) return false;
        if (this.adopted()) return true;
        const policies = this.find("reading access policies", `${this.entryPath()}/access-policies`)?.associatedAccessPolicies ?? [];
        return policies.some((p: any) => p.policyArn === this.policyArn());
    }

    /** Makes the entry's groups and policy what the definition says. */
    private apply(entry: any): void {
        const d = this.definition;
        if (!sameSet(entry.kubernetesGroups, d.kubernetes_groups ?? [])) {
            entry = this.send(`updating access for ${d.principal_arn}`, "POST", this.entryPath(), { kubernetesGroups: d.kubernetes_groups ?? [], clientRequestToken: requestToken() }, true).accessEntry;
        }
        this.state.arn = entry?.accessEntryArn;
        this.state.username = entry?.username;

        const policyArn = this.policyArn();
        const scope = (d.namespaces ?? []).length > 0 ? { type: "namespace", namespaces: d.namespaces } : { type: "cluster" };
        // Associating again replaces the scope, so it is safe to repeat.
        this.send(`granting ${policyArn}`, "POST", `${this.entryPath()}/access-policies`, { policyArn, accessScope: scope }, true);
        const policies = this.find("reading access policies", `${this.entryPath()}/access-policies`)?.associatedAccessPolicies ?? [];
        for (const p of policies) {
            if (p.policyArn === policyArn) continue;
            this.remove(`revoking ${p.policyArn}`, `${this.entryPath()}/access-policies/${encodeURIComponent(p.policyArn)}`);
        }
        this.state.policy_arn = policyArn;
        cli.output(`${d.principal_arn} has ${policyArn.split("/").pop()} on ${scope.type === "cluster" ? "the cluster" : (d.namespaces ?? []).join(", ")}`);
    }

    /** Whether the entry is someone else's, adopted: state.existing, or adopted in state from before. */
    private adopted(): boolean {
        return !!(this.state.existing || this.state.adopted);
    }

    /** The access entry, or undefined if the principal has none. */
    private entry(): any {
        return this.find("reading access entry", this.entryPath())?.accessEntry;
    }

    private policyArn(): string {
        const p = this.definition.policy ?? "AmazonEKSViewPolicy";
        return p.startsWith("arn:") ? p : `arn:aws:eks::aws:cluster-access-policy/${p}`;
    }

    private clusterPath(): string {
        return `/clusters/${encodeURIComponent(this.definition.cluster_name)}`;
    }

    private entryPath(): string {
        return `${this.clusterPath()}/access-entries/${encodeURIComponent(this.definition.principal_arn)}`;
    }
}
