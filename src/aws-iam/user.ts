import cli from "cli";
import secret from "secret";
import { action, Args } from "monkec/base";
import { ensureOwned, leaveAdopted, deleteIfExists, OWNER_TAG } from "monkec/resilience";
import {
    AWSIAMEntity, AWSIAMDefinition, AWSIAMState,
    xmlText, xmlTags, flatStrings, tagParams, formatIAMResourceName, iamErrorCode, isNoSuchEntity,
} from "./iam-base.ts";

/**
 * An IAM user, its managed policies and, if asked for, an access key kept
 * in Monk secrets.
 * @interface IAMUserDefinition
 */
export interface IAMUserDefinition extends AWSIAMDefinition {
    /**
     * @description Name of the IAM user (characters IAM does not allow are dropped)
     * @minLength 1
     * @maxLength 64
     */
    user_name: string;
    /** @description Path for the user ("/" when left out); fixed once the user exists */
    path?: string;
    /** @description ARN of a managed policy that bounds the user's permissions; fixed once the user exists */
    permissions_boundary?: string;
    /** @description Tags for the user */
    tags?: Record<string, string>;
    /** @description ARNs of managed policies to attach to the user */
    attached_policy_arns?: string[];
    /** @description Make an access key for the user and keep it in Monk secrets */
    create_access_keys?: boolean;
    /** @description Monk secret the access key ID is written to (<user_name>-access-key-id when left out) */
    access_key_id_secret_ref?: string;
    /** @description Monk secret the secret access key is written to (<user_name>-secret-access-key when left out) */
    secret_access_key_secret_ref?: string;
    /** @description Use a user of this name that someone else made, as it is: Monk never changes or deletes it, nor gives it policies or keys. Without it, such a user is refused */
    adopt?: boolean;
}

/**
 * What a user is in IAM. The secret access key is never kept here.
 * @interface IAMUserState
 */
export interface IAMUserState extends AWSIAMState {
    /** @description IAM user ARN */
    user_arn?: string;
    /** @description IAM user ID */
    user_id?: string;
    /** @description When the user was created */
    create_date?: string;
    /** @description ID of the access key this entity made (the key itself is only in Monk secrets) */
    access_key_id?: string;
    /** @description Whether this entity made the access key */
    access_keys_created?: boolean;
    /** @description Managed policies this entity attached */
    attached_policies?: string[];
}

/**
 * @description AWS IAM User entity.
 * Creates an IAM user, attaches managed policies to it and, if asked,
 * makes an access key whose ID and secret are written to Monk secrets (the
 * secret is never kept in state or printed). On delete it removes the
 * user's access keys, policies, inline policies, group memberships and
 * login profile, then the user. A user of that name that someone else
 * made is refused, unless the definition sets `adopt: true`: then it is
 * used as it is, and no policies or keys are added to it.
 *
 * ## Secrets
 * - Reads: none (authenticated via AWS provider)
 * - Writes: `access_key_id_secret_ref`, `secret_access_key_secret_ref` (defaults `<user_name>-access-key-id`, `<user_name>-secret-access-key`) when `create_access_keys` is true
 *
 * ## State Fields for Composition
 * - `state.user_arn` - User ARN for policies and cross-account access
 * - `state.user_id` - User ID
 * - `state.access_key_id` - Access key ID (if created)
 *
 * ## Composing with Other Entities
 * Works with:
 * - `aws-iam/iam-policy` - Attach through `attached_policy_arns`
 */
export class IAMUser extends AWSIAMEntity<IAMUserDefinition, IAMUserState> {
    static readonly readiness = { period: 5, initialDelay: 2, attempts: 24 };

    override create(): void {
        const d = this.definition;
        const name = this.userName();
        const { resource: xml, existing, created } = ensureOwned<string>({
            find: () => this.getUser(),
            create: () => this.iam("CreateUser", {
                UserName: name,
                Path: d.path,
                PermissionsBoundary: d.permissions_boundary,
                ...tagParams({ ...flatStrings(d.tags), [OWNER_TAG]: this.path }),
            }, false),
            ownerOf: (found) => xmlTags(found)[OWNER_TAG] ?? this.ownerOf("User", "UserName", name),
            owner: this.path,
            adopt: d.adopt,
            ownedBefore: !!this.state.user_arn && !this.state.existing,
            what: `IAM user ${name}`,
            verifyAttempts: 5,
        });
        this.record(xml);
        this.state.existing = existing;
        if (existing) {
            if (d.create_access_keys || (d.attached_policy_arns ?? []).length > 0) {
                cli.output("its policies and access keys are not changed: this entity only manages users it made");
            }
            return;
        }
        cli.output(`${created ? "created" : "found"} IAM user ${name}`);
        // A user just made has no policies or keys, and IAM may not list it yet.
        this.syncPolicies(created);
        this.syncAccessKey(created);
    }

    override update(): void {
        const name = this.userName();
        if (leaveAdopted(this.state.existing, `IAM user ${name}`, "update")) return;
        const xml = this.state.user_arn ? this.getUser() : undefined;
        if (!xml) {
            this.create();
            return;
        }
        this.record(xml);
        this.syncTags("User", "UserName", name, flatStrings(this.definition.tags));
        this.syncPolicies(false);
        this.syncAccessKey(false);
    }

    override delete(): void {
        // self, not this, in arrow functions here: on the Goja in Monk 4.0.3 a
        // method like this one hands its catch this instead of the error.
        const self = this;
        const name = this.userName();
        if (!this.state.user_arn) {
            cli.output(`IAM user ${name} was never created; nothing to delete`);
            return;
        }
        if (leaveAdopted(this.state.existing, `IAM user ${name}`, "delete")) return;
        try {
            for (const id of this.accessKeyIds()) this.deleteKey(id);
            this.forgetKey();
            for (const m of this.iamList("ListAttachedUserPolicies", { UserName: name }, "AttachedPolicies")) {
                const arn = xmlText(m, "PolicyArn");
                if (arn) deleteIfExists(() => self.iam("DetachUserPolicy", { UserName: name, PolicyArn: arn }, true));
            }
            this.state.attached_policies = undefined;
            for (const p of this.iamList("ListUserPolicies", { UserName: name }, "PolicyNames").map((m) => m.trim())) {
                deleteIfExists(() => self.iam("DeleteUserPolicy", { UserName: name, PolicyName: p }, true));
            }
            for (const m of this.iamList("ListGroupsForUser", { UserName: name }, "Groups")) {
                const group = xmlText(m, "GroupName");
                if (group) deleteIfExists(() => self.iam("RemoveUserFromGroup", { UserName: name, GroupName: group }, true));
            }
            deleteIfExists(() => self.iam("DeleteLoginProfile", { UserName: name }, true));
            if (deleteIfExists(() => self.iam("DeleteUser", { UserName: name }, true))) {
                cli.output(`deleted IAM user ${name}`);
            } else {
                cli.output(`IAM user ${name} was already deleted`);
            }
        } catch (e) {
            if (isNoSuchEntity(e)) {
                this.forgetKey();
                cli.output(`IAM user ${name} was already deleted`);
                return;
            }
            if (iamErrorCode(e) === "DeleteConflict") {
                throw new Error(`IAM user ${name} still has something attached (an MFA device, signing certificate or SSH key?): ${(e as Error).message}`);
            }
            throw e;
        }
    }

    /**
     * Ready once IAM shows the user and, if one was asked for, its access
     * key is made. Right after a create IAM may not show the user yet.
     */
    override checkReadiness(): boolean {
        if (!this.state.user_arn) return false;
        if (!this.getUser()) return false;
        return !!this.state.existing || !this.definition.create_access_keys || !!this.state.access_key_id;
    }

    checkLiveness(): boolean { return this.checkReadiness(); }

    @action("get-user-info")
    getUserInfo(_args?: Args): void {
        const xml = this.getUser();
        if (!xml) throw new Error(`IAM user ${this.userName()} not found`);
        cli.output(JSON.stringify({
            user_name: xmlText(xml, "UserName"),
            user_id: xmlText(xml, "UserId"),
            arn: xmlText(xml, "Arn"),
            path: xmlText(xml, "Path"),
            created: xmlText(xml, "CreateDate"),
            permissions_boundary: xmlText(xml, "PermissionsBoundaryArn"),
            existing: this.state.existing ?? false,
            access_key_id: this.state.access_key_id,
            access_key_id_secret: this.state.access_key_id ? this.idSecretRef() : undefined,
            secret_access_key_secret: this.state.access_key_id ? this.keySecretRef() : undefined,
            attached_policies: this.attachedPolicies(),
            tags: xmlTags(xml),
        }, null, 2));
    }

    @action("list-access-keys")
    listAccessKeys(_args?: Args): void {
        const keys = this.iamList("ListAccessKeys", { UserName: this.userName() }, "AccessKeyMetadata");
        if (keys.length === 0) {
            cli.output("No access keys");
            return;
        }
        for (const m of keys) {
            const id = xmlText(m, "AccessKeyId");
            cli.output(`${id}  ${xmlText(m, "Status")}  created ${xmlText(m, "CreateDate")}${id === this.state.access_key_id ? "  (made by this entity)" : ""}`);
        }
    }

    @action("get-credentials")
    getCredentials(_args?: Args): void {
        if (!this.state.access_key_id) {
            cli.output(`No access key made for IAM user ${this.userName()}`);
            return;
        }
        cli.output(`The access key ID is in Monk secret ${this.idSecretRef()}, the secret access key in ${this.keySecretRef()}.`);
        cli.output("Give a template permission to read them (permissions: secrets:) and read them with secret(\"<name>\"),");
        cli.output(`or print them with: monk secrets get --runnable <this entity> ${this.keySecretRef()}`);
    }

    @action("create-access-keys")
    createAccessKeysAction(_args?: Args): void {
        this.mustOwn();
        const keys = this.accessKeyIds();
        if (this.state.access_key_id && keys.indexOf(this.state.access_key_id) >= 0 && this.secretsSet()) {
            cli.output(`IAM user ${this.userName()} has its access key already`);
            return;
        }
        this.makeKey(keys);
    }

    @action("regenerate-access-keys")
    regenerateAccessKeys(_args?: Args): void {
        this.mustOwn();
        const old = this.state.access_key_id;
        // The new key is written to the secrets before the old one goes, so there is no gap.
        this.makeKey(this.accessKeyIds(), old);
        if (old) this.deleteKey(old);
        cli.output(`made a new access key for IAM user ${this.userName()}`);
    }

    private userName(): string {
        return formatIAMResourceName(this.definition.user_name);
    }

    /** The GetUser answer, or undefined if there is no such user (yet). */
    private getUser(): string | undefined {
        return this.iamGet("GetUser", { UserName: this.userName() });
    }

    private record(xml: string): void {
        this.state.user_arn = xmlText(xml, "Arn");
        this.state.user_id = xmlText(xml, "UserId");
        this.state.create_date = xmlText(xml, "CreateDate");
    }

    private mustOwn(): void {
        if (!this.state.user_arn) throw new Error(`IAM user ${this.userName()} is not created yet`);
        if (this.state.existing) throw new Error(`IAM user ${this.userName()} was adopted (adopt: true); this entity does not manage its access keys`);
    }

    private attachedPolicies(): string[] {
        return this.iamList("ListAttachedUserPolicies", { UserName: this.userName() }, "AttachedPolicies")
            .map((m) => xmlText(m, "PolicyArn") ?? "")
            .filter((a) => a);
    }

    /** Attaches the definition's policies, and detaches those this entity attached that it no longer lists. */
    private syncPolicies(fresh: boolean): void {
        const name = this.userName();
        const want = this.definition.attached_policy_arns ?? [];
        const ours = this.state.attached_policies ?? [];
        const have = !fresh && (want.length > 0 || ours.length > 0) ? this.attachedPolicies() : [];
        for (const arn of ours.filter((a) => want.indexOf(a) < 0 && have.indexOf(a) >= 0)) {
            deleteIfExists(() => this.iam("DetachUserPolicy", { UserName: name, PolicyArn: arn }, true));
            cli.output(`detached ${arn} from IAM user ${name}`);
        }
        for (const arn of want.filter((a) => have.indexOf(a) < 0)) {
            // A policy or user made moments ago may not be visible to IAM yet.
            this.whenVisible(`attach ${arn}`, () => this.iam("AttachUserPolicy", { UserName: name, PolicyArn: arn }, true));
            cli.output(`attached ${arn} to IAM user ${name}`);
        }
        this.state.attached_policies = want.length > 0 ? [...want] : undefined;
    }

    /** Makes the access key the definition asks for, or removes the one it no longer asks for. */
    private syncAccessKey(fresh: boolean): void {
        if (fresh && !this.definition.create_access_keys) return;
        const keys = fresh ? [] : this.accessKeyIds();
        if (!this.definition.create_access_keys) {
            if (this.state.access_key_id) {
                if (keys.indexOf(this.state.access_key_id) >= 0) this.deleteKey(this.state.access_key_id);
                this.forgetKey();
                cli.output(`removed the access key of IAM user ${this.userName()}`);
            }
            return;
        }
        if (this.state.access_key_id && keys.indexOf(this.state.access_key_id) >= 0 && this.secretsSet()) return;
        this.makeKey(keys);
    }

    /**
     * Makes an access key and writes it to the Monk secrets. A user this
     * entity made holds only keys it made, so any key not recorded (left by
     * a create whose answer was lost, whose secret is unknown) is deleted
     * first, except keep.
     */
    private makeKey(keys: string[], keep?: string): void {
        const name = this.userName();
        for (const id of keys) {
            if (id !== keep) this.deleteKey(id);
        }
        // Never sent again when it may have gone through: that would make a second key.
        // A user made moments ago may not be visible yet; then nothing was made.
        const xml = this.whenVisible(`create an access key for ${name}`, () => this.iam("CreateAccessKey", { UserName: name }, false));
        const id = xmlText(xml, "AccessKeyId");
        const key = xmlText(xml, "SecretAccessKey");
        if (!id || !key) throw new Error(`IAM CreateAccessKey for ${name} answered without a key`);
        secret.set(this.idSecretRef(), id);
        secret.set(this.keySecretRef(), key);
        this.state.access_key_id = id;
        this.state.access_keys_created = true;
        cli.output(`made an access key for IAM user ${name}; it is in Monk secrets ${this.idSecretRef()} and ${this.keySecretRef()}`);
    }

    private deleteKey(id: string): void {
        deleteIfExists(() => this.iam("DeleteAccessKey", { UserName: this.userName(), AccessKeyId: id }, true));
    }

    /** Forgets the access key: state and the Monk secrets. */
    private forgetKey(): void {
        if (this.state.access_key_id || this.state.access_keys_created) {
            for (const ref of [this.idSecretRef(), this.keySecretRef()]) {
                try {
                    secret.remove(ref);
                } catch (_e) {
                    // not there; nothing to remove
                }
            }
        }
        this.state.access_key_id = undefined;
        this.state.access_keys_created = undefined;
    }

    private accessKeyIds(): string[] {
        return this.iamList("ListAccessKeys", { UserName: this.userName() }, "AccessKeyMetadata")
            .map((m) => xmlText(m, "AccessKeyId") ?? "")
            .filter((id) => id);
    }

    private secretsSet(): boolean {
        try {
            return !!secret.get(this.idSecretRef()) && !!secret.get(this.keySecretRef());
        } catch (_e) {
            return false;
        }
    }

    private idSecretRef(): string {
        return this.definition.access_key_id_secret_ref || `${this.definition.user_name}-access-key-id`;
    }

    private keySecretRef(): string {
        return this.definition.secret_access_key_secret_ref || `${this.definition.user_name}-secret-access-key`;
    }
}
