import cli from "cli";
import { action, Args } from "monkec/base";
import { ensureOwned, leaveAdopted, deleteIfExists, OWNER_TAG } from "monkec/resilience";
import {
    AWSIAMEntity, AWSIAMDefinition, AWSIAMState,
    xmlText, xmlTags, decodeDocument, flatStrings, policyJson, canonicalJson, tagParams, iamErrorCode, isNoSuchEntity,
} from "./iam-base.ts";

/**
 * An IAM role: who may assume it, and the managed policies attached to it.
 * @interface IAMRoleDefinition
 */
export interface IAMRoleDefinition extends AWSIAMDefinition {
    /**
     * @description IAM role name
     * @minLength 1
     * @maxLength 64
     */
    role_name: string;
    /** @description Trust policy: who may assume the role, as YAML or a JSON string */
    assume_role_policy_document: any;
    /** @description Path for the role ("/" when left out); fixed once the role exists */
    path?: string;
    /** @description Description of the role */
    role_description?: string;
    /**
     * @description Longest session, in seconds (3600 when left out)
     * @minimum 3600
     * @maximum 43200
     */
    max_session_duration?: number;
    /** @description Tags for the role */
    tags?: Record<string, string>;
    /** @description ARNs of managed policies to attach to the role */
    attached_policies?: string[];
    /** @description Use a role of this name that someone else made, as it is: Monk never changes or deletes it. Without it, such a role is refused */
    adopt?: boolean;
}

/**
 * What a role is in IAM.
 * @interface IAMRoleState
 */
export interface IAMRoleState extends AWSIAMState {
    /** @description Role ARN */
    role_arn?: string;
    /** @description Role ID */
    role_id?: string;
    /** @description When the role was created */
    create_date?: string;
}

/**
 * @description AWS IAM Role entity.
 * Creates an IAM role with a trust policy and attaches managed policies to
 * it; keeps both, the description, session length and tags in line with the
 * definition, and deletes the role (detaching its policies first) on delete.
 * A role of that name that someone else made is refused, unless the
 * definition sets `adopt: true`: then it is used as it is, never changed or
 * deleted.
 *
 * ## Secrets
 * - Reads: none (authenticated via AWS provider)
 * - Writes: none
 *
 * ## State Fields for Composition
 * - `state.role_arn` - Role ARN for service configurations and cross-account access
 * - `state.role_id` - Unique role identifier
 *
 * ## Composing with Other Entities
 * Works with:
 * - `aws-lambda/lambda-function` - Execution role for Lambda functions
 * - `aws-iam/iam-policy` - Attach custom policies through `attached_policies`
 */
export class IAMRole extends AWSIAMEntity<IAMRoleDefinition, IAMRoleState> {
    static readonly readiness = { period: 5, initialDelay: 2, attempts: 24 };

    // A role in use (an EKS node group's instance profile) can be deleted once it is let go: up to 10 minutes
    static readonly deletion = { period: 15, attempts: 40 };

    override create(): void {
        const d = this.definition;
        const { resource: xml, existing, created } = ensureOwned<string>({
            find: () => this.getRole(),
            create: () => this.iam("CreateRole", {
                RoleName: d.role_name,
                AssumeRolePolicyDocument: policyJson(d.assume_role_policy_document),
                Path: d.path,
                Description: d.role_description,
                MaxSessionDuration: d.max_session_duration,
                ...tagParams({ ...flatStrings(d.tags), [OWNER_TAG]: this.path }),
            }, false),
            ownerOf: (found) => xmlTags(found)[OWNER_TAG],
            owner: this.path,
            adopt: d.adopt,
            ownedBefore: !!this.state.role_arn && !this.state.existing,
            what: `IAM role ${d.role_name}`,
            verifyAttempts: 5,
        });
        this.record(xml);
        this.state.existing = existing;
        if (existing) return;
        // A role just made has no policies, and IAM may not list it yet.
        this.attachPolicies(created ? [] : this.attachedPolicies());
        cli.output(`${created ? "created" : "found"} IAM role ${d.role_name}`);
    }

    override update(): void {
        const d = this.definition;
        if (leaveAdopted(this.state.existing, `IAM role ${d.role_name}`, "update")) return;
        const xml = this.state.role_arn ? this.getRole() : undefined;
        if (!xml) {
            this.create();
            return;
        }
        this.record(xml);

        const want = policyJson(d.assume_role_policy_document);
        if (canonicalJson(want) !== canonicalJson(decodeDocument(xmlText(xml, "AssumeRolePolicyDocument")))) {
            this.iam("UpdateAssumeRolePolicy", { RoleName: d.role_name, PolicyDocument: want }, true);
            cli.output(`updated the trust policy of IAM role ${d.role_name}`);
        }

        const maxSession = d.max_session_duration ?? 3600;
        const descriptionChanged = d.role_description !== undefined && d.role_description !== (xmlText(xml, "Description") ?? "");
        if (descriptionChanged || String(maxSession) !== (xmlText(xml, "MaxSessionDuration") ?? "3600")) {
            this.iam("UpdateRole", { RoleName: d.role_name, Description: d.role_description, MaxSessionDuration: maxSession }, true);
            cli.output(`updated the description and session length of IAM role ${d.role_name}`);
        }

        this.syncTags("Role", "RoleName", d.role_name, flatStrings(d.tags));

        const wanted = d.attached_policies ?? [];
        const have = this.attachedPolicies();
        for (const arn of have.filter((a) => wanted.indexOf(a) < 0)) {
            try {
                this.iam("DetachRolePolicy", { RoleName: d.role_name, PolicyArn: arn }, true);
                cli.output(`detached ${arn} from IAM role ${d.role_name}`);
            } catch (e) {
                if (!isNoSuchEntity(e)) throw e;
            }
        }
        this.attachPolicies(have);
    }

    override delete(): void {
        // self, not this, in arrow functions here: on the Goja in Monk 4.0.3 a
        // method like this one hands its catch this instead of the error.
        const self = this;
        const d = this.definition;
        if (!this.state.role_arn) {
            cli.output(`IAM role ${d.role_name} was never created; nothing to delete`);
            return;
        }
        if (leaveAdopted(this.state.existing, `IAM role ${d.role_name}`, "delete")) return;
        try {
            for (const arn of this.attachedPolicies()) {
                deleteIfExists(() => self.iam("DetachRolePolicy", { RoleName: d.role_name, PolicyArn: arn }, true));
            }
            for (const name of this.iamList("ListRolePolicies", { RoleName: d.role_name }, "PolicyNames").map((m) => m.trim())) {
                deleteIfExists(() => self.iam("DeleteRolePolicy", { RoleName: d.role_name, PolicyName: name }, true));
            }
            if (deleteIfExists(() => self.iam("DeleteRole", { RoleName: d.role_name }, true))) {
                cli.output(`deleted IAM role ${d.role_name}`);
            } else {
                cli.output(`IAM role ${d.role_name} was already deleted`);
            }
        } catch (e) {
            if (isNoSuchEntity(e)) {
                cli.output(`IAM role ${d.role_name} was already deleted`);
                return;
            }
            // Deleting is retried until whatever holds the role lets go of it.
            if (iamErrorCode(e) === "DeleteConflict") {
                throw new Error(`IAM role ${d.role_name} is still in use, e.g. by an instance profile: ${(e as Error).message}`);
            }
            throw e;
        }
    }

    /**
     * Ready once IAM shows the role with all its policies. Right after a
     * create IAM may not show it yet: that is not ready, not an error.
     */
    override checkReadiness(): boolean {
        if (!this.state.role_arn) return false;
        if (!this.getRole()) return false;
        if (this.state.existing) return true;
        try {
            const have = this.attachedPolicies();
            return (this.definition.attached_policies ?? []).every((a) => have.indexOf(a) >= 0);
        } catch (e) {
            if (isNoSuchEntity(e)) return false;
            throw e;
        }
    }

    checkLiveness(): boolean { return this.checkReadiness(); }

    @action("get-info")
    getInfo(_args?: Args): void {
        const xml = this.getRole();
        if (!xml) {
            cli.output(`IAM role ${this.definition.role_name} not found`);
            return;
        }
        cli.output(JSON.stringify({
            role_name: xmlText(xml, "RoleName"),
            arn: xmlText(xml, "Arn"),
            role_id: xmlText(xml, "RoleId"),
            path: xmlText(xml, "Path"),
            description: xmlText(xml, "Description"),
            max_session_duration: xmlText(xml, "MaxSessionDuration"),
            created: xmlText(xml, "CreateDate"),
            last_used: xmlText(xml, "LastUsedDate"),
            existing: this.state.existing ?? false,
            trust_policy: safeParse(decodeDocument(xmlText(xml, "AssumeRolePolicyDocument"))),
            attached_policies: this.attachedPolicies(),
            tags: xmlTags(xml),
        }, null, 2));
    }

    /** The GetRole answer, or undefined if there is no such role (yet). */
    private getRole(): string | undefined {
        return this.iamGet("GetRole", { RoleName: this.definition.role_name });
    }

    private record(xml: string): void {
        this.state.role_arn = xmlText(xml, "Arn");
        this.state.role_id = xmlText(xml, "RoleId");
        this.state.create_date = xmlText(xml, "CreateDate");
    }

    private attachedPolicies(): string[] {
        return this.iamList("ListAttachedRolePolicies", { RoleName: this.definition.role_name }, "AttachedPolicies")
            .map((m) => xmlText(m, "PolicyArn") ?? "")
            .filter((a) => a);
    }

    /** Attaches the definition's policies that are not in have. */
    private attachPolicies(have: string[]): void {
        const d = this.definition;
        for (const arn of d.attached_policies ?? []) {
            if (have.indexOf(arn) >= 0) continue;
            // A policy or role made moments ago may not be visible to IAM yet.
            this.whenVisible(`attach ${arn}`, () => this.iam("AttachRolePolicy", { RoleName: d.role_name, PolicyArn: arn }, true));
            cli.output(`attached ${arn} to IAM role ${d.role_name}`);
        }
    }
}

function safeParse(s: string): unknown {
    try {
        return JSON.parse(s);
    } catch (_e) {
        return s;
    }
}
