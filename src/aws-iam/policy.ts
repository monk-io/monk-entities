import cli from "cli";
import { action, Args } from "monkec/base";
import { ensureCreated, deleteIfExists } from "monkec/resilience";
import {
    AWSIAMEntity, AWSIAMDefinition, AWSIAMState, OWNER_TAG,
    xmlText, xmlMembers, decodeDocument, flatStrings, policyJson, canonicalJson, tagParams, isNoSuchEntity,
} from "./iam-base.ts";

/** IAM keeps at most this many versions of a managed policy. */
const MAX_VERSIONS = 5;

/**
 * A customer managed IAM policy.
 * @interface IAMPolicyDefinition
 */
export interface IAMPolicyDefinition extends AWSIAMDefinition {
    /**
     * @description IAM policy name
     * @minLength 1
     * @maxLength 128
     */
    policy_name: string;
    /** @description Policy document, as YAML or a JSON string */
    policy_document: any;
    /** @description Path for the policy ("/" when left out); fixed once the policy exists */
    path?: string;
    /** @description Description of the policy; fixed once the policy exists */
    policy_description?: string;
    /** @description Tags for the policy */
    tags?: Record<string, string>;
}

/**
 * What a policy is in IAM.
 * @interface IAMPolicyState
 */
export interface IAMPolicyState extends AWSIAMState {
    /** @description Policy ARN */
    policy_arn?: string;
    /** @description Policy ID */
    policy_id?: string;
    /** @description ID of the version in force */
    default_version_id?: string;
    /** @description Number of users, groups and roles it is attached to, when last read */
    attachment_count?: number;
    /** @description When the policy was created */
    create_date?: string;
    /** @description When the policy last changed */
    update_date?: string;
}

/**
 * @description AWS IAM Policy entity.
 * Creates a customer managed IAM policy, writes a new default version when
 * the document changes (removing the oldest when IAM's limit of five is
 * reached), and on delete detaches it from everything and deletes it with
 * all its versions. A policy of that name that this entity did not make is
 * used but left alone.
 *
 * ## Secrets
 * - Reads: none (authenticated via AWS provider)
 * - Writes: none
 *
 * ## State Fields for Composition
 * - `state.policy_arn` - Policy ARN for attaching to roles/users
 * - `state.policy_id` - Policy ID
 *
 * ## Composing with Other Entities
 * Works with:
 * - `aws-iam/iam-role` - Attach through `attached_policies`
 * - `aws-iam/iam-user` - Attach through `attached_policy_arns`
 */
export class IAMPolicy extends AWSIAMEntity<IAMPolicyDefinition, IAMPolicyState> {
    static readonly readiness = { period: 5, initialDelay: 2, attempts: 24 };

    override create(): void {
        const d = this.definition;
        const arn = this.policyArn();
        const { resource: xml, adopted } = ensureCreated<string>({
            find: () => this.iamGet("GetPolicy", { PolicyArn: arn }),
            create: () => this.iam("CreatePolicy", {
                PolicyName: d.policy_name,
                PolicyDocument: policyJson(d.policy_document),
                Path: d.path,
                Description: d.policy_description,
                ...tagParams({ ...flatStrings(d.tags), [OWNER_TAG]: this.path }),
            }, false),
            what: `IAM policy ${d.policy_name}`,
            verifyAttempts: 5,
        });
        // A policy found first is this entity's only if it carries its owner tag:
        // one made on an earlier run whose answer was lost.
        const owned = !adopted || this.ownerOf("Policy", "PolicyArn", arn) === this.path;
        this.record(xml);
        this.state.existing = !owned;
        if (!owned) {
            cli.output(`IAM policy ${d.policy_name} existed before; using it as it is and leaving it in place`);
            return;
        }
        if (adopted) this.syncDocument();
        cli.output(`${adopted ? "found" : "created"} IAM policy ${d.policy_name}`);
    }

    override update(): void {
        const d = this.definition;
        if (this.state.existing) {
            cli.output(`IAM policy ${d.policy_name} existed before; leaving it as it is`);
            return;
        }
        const xml = this.state.policy_arn ? this.iamGet("GetPolicy", { PolicyArn: this.state.policy_arn }) : undefined;
        if (!xml) {
            this.create();
            return;
        }
        this.record(xml);
        this.syncDocument();
        this.syncTags("Policy", "PolicyArn", this.state.policy_arn!, flatStrings(d.tags));
    }

    override delete(): void {
        const d = this.definition;
        const arn = this.state.policy_arn;
        if (!arn) {
            cli.output(`IAM policy ${d.policy_name} was never created; nothing to delete`);
            return;
        }
        if (this.state.existing) {
            cli.output(`IAM policy ${d.policy_name} existed before; leaving it in place`);
            return;
        }
        try {
            this.detachEverywhere(arn);
            for (const v of this.versions(arn).filter((v) => !v.isDefault)) {
                deleteIfExists(() => this.iam("DeletePolicyVersion", { PolicyArn: arn, VersionId: v.id }, true));
            }
            if (deleteIfExists(() => this.iam("DeletePolicy", { PolicyArn: arn }, true))) {
                cli.output(`deleted IAM policy ${d.policy_name}`);
            } else {
                cli.output(`IAM policy ${d.policy_name} was already deleted`);
            }
        } catch (e) {
            if (isNoSuchEntity(e)) {
                cli.output(`IAM policy ${d.policy_name} was already deleted`);
                return;
            }
            throw e;
        }
    }

    /** Ready once IAM shows the policy; right after a create it may not yet. */
    override checkReadiness(): boolean {
        if (!this.state.policy_arn) return false;
        return this.iamGet("GetPolicy", { PolicyArn: this.state.policy_arn }) !== undefined;
    }

    checkLiveness(): boolean { return this.checkReadiness(); }

    @action("get-info")
    getInfo(_args?: Args): void {
        const arn = this.state.policy_arn ?? this.policyArn();
        const xml = this.iamGet("GetPolicy", { PolicyArn: arn });
        if (!xml) {
            cli.output(`IAM policy ${this.definition.policy_name} not found`);
            return;
        }
        const version = xmlText(xml, "DefaultVersionId") ?? "";
        cli.output(JSON.stringify({
            policy_name: xmlText(xml, "PolicyName"),
            arn: xmlText(xml, "Arn"),
            policy_id: xmlText(xml, "PolicyId"),
            path: xmlText(xml, "Path"),
            description: xmlText(xml, "Description"),
            default_version: version,
            attachment_count: Number(xmlText(xml, "AttachmentCount") ?? "0"),
            created: xmlText(xml, "CreateDate"),
            updated: xmlText(xml, "UpdateDate"),
            existing: this.state.existing ?? false,
            document: safeParse(this.document(arn, version)),
        }, null, 2));
    }

    /** The policy's ARN as the definition names it. */
    private policyArn(): string {
        let path = this.definition.path || "/";
        if (!path.startsWith("/")) path = `/${path}`;
        if (!path.endsWith("/")) path = `${path}/`;
        return `arn:aws:iam::${this.accountId()}:policy${path}${this.definition.policy_name}`;
    }

    private record(xml: string): void {
        this.state.policy_arn = xmlText(xml, "Arn");
        this.state.policy_id = xmlText(xml, "PolicyId");
        this.state.default_version_id = xmlText(xml, "DefaultVersionId");
        this.state.attachment_count = Number(xmlText(xml, "AttachmentCount") ?? "0");
        this.state.create_date = xmlText(xml, "CreateDate");
        this.state.update_date = xmlText(xml, "UpdateDate");
    }

    private document(arn: string, version: string): string {
        const xml = this.iam("GetPolicyVersion", { PolicyArn: arn, VersionId: version }, true);
        return decodeDocument(xmlText(xml, "Document"));
    }

    private versions(arn: string): { id: string; isDefault: boolean; created: string }[] {
        return this.iamList("ListPolicyVersions", { PolicyArn: arn }, "Versions").map((m) => ({
            id: xmlText(m, "VersionId") ?? "",
            isDefault: xmlText(m, "IsDefaultVersion") === "true",
            created: xmlText(m, "CreateDate") ?? "",
        }));
    }

    /** Writes the definition's document as the new default version if the one in force differs. */
    private syncDocument(): void {
        const arn = this.state.policy_arn!;
        const want = policyJson(this.definition.policy_document);
        const current = this.state.default_version_id ?? "";
        if (current && canonicalJson(this.document(arn, current)) === canonicalJson(want)) return;
        const versions = this.versions(arn);
        if (versions.length >= MAX_VERSIONS) {
            const oldest = versions.filter((v) => !v.isDefault).sort((a, b) => (a.created < b.created ? -1 : 1))[0];
            if (oldest) deleteIfExists(() => this.iam("DeletePolicyVersion", { PolicyArn: arn, VersionId: oldest.id }, true));
        }
        // Not retried when it may have gone through: the next run compares documents again.
        const xml = this.iam("CreatePolicyVersion", { PolicyArn: arn, PolicyDocument: want, SetAsDefault: true }, false);
        this.state.default_version_id = xmlText(xml, "VersionId");
        this.state.update_date = xmlText(xml, "CreateDate");
        cli.output(`IAM policy ${this.definition.policy_name} now has version ${this.state.default_version_id}`);
    }

    /** Detaches the policy from every user, group and role it is attached to. */
    private detachEverywhere(arn: string): void {
        const kinds: [string, string, string, string][] = [
            ["PolicyUsers", "UserName", "DetachUserPolicy", "user"],
            ["PolicyGroups", "GroupName", "DetachGroupPolicy", "group"],
            ["PolicyRoles", "RoleName", "DetachRolePolicy", "role"],
        ];
        const xml = this.iam("ListEntitiesForPolicy", { PolicyArn: arn, MaxItems: 1000 }, true);
        for (const [list, field, detach, what] of kinds) {
            for (const m of xmlMembers(xml, list)) {
                const name = xmlText(m, field);
                if (!name) continue;
                deleteIfExists(() => this.iam(detach, { [field]: name, PolicyArn: arn }, true));
                cli.output(`detached IAM policy ${this.definition.policy_name} from ${what} ${name}`);
            }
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
