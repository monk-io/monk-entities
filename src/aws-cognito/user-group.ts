import { action, Args } from "monkec/base";
import { ensureOwned, leaveAdopted } from "monkec/resilience";
import cli from "cli";
import { AWSCognitoEntity, cognitoErrorType, isNotFound, isoDate, type AWSCognitoDefinition, type AWSCognitoState } from "./cognito-base.ts";

/**
 * Definition interface for AWS Cognito User Group entity.
 * @interface UserGroupDefinition
 */
export interface UserGroupDefinition extends AWSCognitoDefinition {
    /**
     * @description ID of the User Pool the group belongs to
     */
    user_pool_id: string;

    /**
     * @description Name of the group, unique in the pool. Its members' tokens list it in
     * the cognito:groups claim. Cannot be changed after creation.
     * @example "admin"
     */
    group_name: string;

    /**
     * @description What the group is for (at most 2048 characters)
     * @example "Administrators"
     */
    group_description?: string;

    /**
     * @description Order of the group among a user's groups: the lowest number wins when a
     * user's groups carry IAM roles for an identity pool (0 or more)
     */
    precedence?: number;

    /**
     * @description ARN of an IAM role the group's members get from an identity pool
     */
    role_arn?: string;

    /**
     * @description Use a group of this name in the pool that someone else made, as it is: Monk never changes or deletes it (add-user and remove-user still work). Without it, such a group is refused
     */
    adopt?: boolean;
}

// ownership: state-only. Groups carry no tags. Their description could hold
// a marker, but it is the definition's group_description, shown to whoever
// manages the pool, and a group's settings are the user's to set; so a group
// with the definition's name found before the create is someone else's
// (refused unless adopt: true), and only one this entity's state records, or
// one a create whose answer was lost made in the same step, is its own.

/**
 * State interface for AWS Cognito User Group entity.
 * @interface UserGroupState
 */
export interface UserGroupState extends AWSCognitoState {
    /** @description ID of the User Pool the group belongs to */
    user_pool_id?: string;
    /** @description Name of the group, as it appears in the cognito:groups claim */
    group_name?: string;
    /** @description Precedence of the group */
    precedence?: number;
    /** @description IAM role of the group */
    role_arn?: string;
    /** @description When the group was created (ISO 8601) */
    creation_date?: string;
}

interface GroupResponse {
    GroupName?: string;
    UserPoolId?: string;
    Description?: string;
    RoleArn?: string;
    Precedence?: number;
    CreationDate?: number;
    LastModifiedDate?: number;
}

/**
 * @description AWS Cognito User Group entity.
 * A group of users in a User Pool. The groups a user is in are listed in
 * the cognito:groups claim of their ID and access tokens, so an API can let
 * members of a group (say, admin) do what others can't; a group can also
 * carry an IAM role for identity pools.
 *
 * Users are put in a group with the add-user action, and taken out with
 * remove-user; deleting the group takes everyone out of it.
 *
 * A group of the same name that this entity didn't make is refused, unless
 * the definition sets adopt: true; an adopted group is used as it is: neither
 * changed nor deleted by this entity (add-user and remove-user still work).
 *
 * ## Secrets
 * - Reads: none (authenticated via AWS provider)
 * - Writes: none
 *
 * ## State Fields for Composition
 * - `state.group_name` - The group's name, as it appears in the cognito:groups claim
 *
 * ## Composing with Other Entities
 * Works with:
 * - `aws-cognito/user-pool` - The parent user pool; its create-user action makes the users
 * - `aws-api-gateway/api-gateway` - A JWT authorizer passes cognito:groups on to the function
 * - `aws-iam/iam-role` - A role for the group's members, through an identity pool
 */
export class UserGroup extends AWSCognitoEntity<UserGroupDefinition, UserGroupState> {

    static readonly readiness = { period: 3, initialDelay: 1, attempts: 20 };

    private validate(): void {
        const d = this.definition;
        if (!d.user_pool_id) throw new Error("user_pool_id is required");
        if (!d.group_name) throw new Error("group_name is required");
        if (d.group_name.length > 128) throw new Error("group_name can be at most 128 characters");
        if (d.group_description !== undefined && d.group_description.length > 2048) {
            throw new Error("group_description can be at most 2048 characters");
        }
        if (d.precedence !== undefined && (!Number.isInteger(Number(d.precedence)) || Number(d.precedence) < 0)) {
            throw new Error(`precedence must be a whole number, 0 or more, not ${d.precedence}`);
        }
    }

    /** The group's settings, as CreateGroup and UpdateGroup take them. */
    private settings(): Record<string, unknown> {
        const d = this.definition;
        const out: Record<string, unknown> = {};
        if (d.group_description !== undefined) out.Description = d.group_description;
        if (d.precedence !== undefined) out.Precedence = Number(d.precedence);
        if (d.role_arn !== undefined) out.RoleArn = d.role_arn;
        return out;
    }

    private getGroup(userPoolId: string, name: string): GroupResponse | null {
        try {
            const response = this.makeCognitoIdpRequest("GetGroup", { UserPoolId: userPoolId, GroupName: name });
            return (response.Group as GroupResponse | undefined) ?? null;
        } catch (error) {
            if (isNotFound(error)) return null;
            throw error;
        }
    }

    private setState(group: GroupResponse, existing: boolean): void {
        this.state.existing = existing;
        this.state.user_pool_id = group.UserPoolId ?? this.definition.user_pool_id;
        this.state.group_name = group.GroupName;
        this.state.precedence = group.Precedence;
        this.state.role_arn = group.RoleArn;
        this.state.creation_date = isoDate(group.CreationDate);
    }

    override create(): void {
        this.validate();
        const { user_pool_id: userPoolId, group_name: name } = this.definition;
        const { resource, existing } = ensureOwned<GroupResponse>({
            what: `group ${name}`,
            find: () => this.getGroup(userPoolId, name),
            owner: this.path,
            adopt: this.definition.adopt,
            ownedBefore: this.state.group_name === name && this.state.user_pool_id === userPoolId && !this.state.existing,
            create: () => {
                const response = this.makeCognitoIdpRequest("CreateGroup", { UserPoolId: userPoolId, GroupName: name, ...this.settings() });
                const group = response.Group as GroupResponse | undefined;
                if (!group || !group.GroupName) throw new Error(`CreateGroup for ${name} answered without a Group`);
                return group;
            },
        });
        this.setState(resource, existing);
        cli.output(existing
            ? `Group ${name} in ${userPoolId} adopted as it is (it will not be changed or deleted by this entity)`
            : `Group ${name} created in ${userPoolId}`);
    }

    override update(): void {
        if (leaveAdopted(this.state.existing, `group ${this.state.group_name ?? this.definition.group_name}`, "update")) return;
        if (!this.state.group_name) {
            this.create();
            return;
        }
        this.validate();
        if (this.definition.group_name !== this.state.group_name || this.definition.user_pool_id !== this.state.user_pool_id) {
            throw new Error(`A group's name and user pool cannot be changed (it is ${this.state.group_name} in ${this.state.user_pool_id}); delete and recreate the entity instead`);
        }
        let response: Record<string, unknown>;
        try {
            response = this.makeCognitoIdpRequest("UpdateGroup", {
                UserPoolId: this.state.user_pool_id,
                GroupName: this.state.group_name,
                ...this.settings(),
            });
        } catch (error) {
            if (!isNotFound(error)) throw error;
            cli.output(`Group ${this.state.group_name} is gone; creating it again`);
            this.state.group_name = undefined;
            this.create();
            return;
        }
        const group = response.Group as GroupResponse | undefined;
        if (group && group.GroupName) this.setState(group, false);
        cli.output(`Group ${this.state.group_name} updated`);
    }

    override delete(): void {
        if (!this.state.group_name || !this.state.user_pool_id) {
            cli.output("Group was never created; nothing to delete");
            return;
        }
        if (!leaveAdopted(this.state.existing, `group ${this.state.group_name}`, "delete")) {
            try {
                this.makeCognitoIdpRequest("DeleteGroup", { UserPoolId: this.state.user_pool_id, GroupName: this.state.group_name });
                cli.output(`Group ${this.state.group_name} deleted`);
            } catch (error) {
                if (!isNotFound(error)) throw error;
                cli.output(`Group ${this.state.group_name} is gone already`);
            }
        }
        this.state.group_name = undefined;
        this.state.precedence = undefined;
        this.state.role_arn = undefined;
    }

    override checkReadiness(): boolean {
        if (!this.state.group_name || !this.state.user_pool_id) return false;
        const group = this.getGroup(this.state.user_pool_id, this.state.group_name);
        if (!group) return false;
        this.setState(group, this.state.existing ?? false);
        return true;
    }

    checkLiveness(): boolean { return this.checkReadiness(); }

    private requireGroup(): { userPoolId: string; name: string } {
        if (!this.state.group_name || !this.state.user_pool_id) throw new Error("Group not created yet");
        return { userPoolId: this.state.user_pool_id, name: this.state.group_name };
    }

    @action("add-user")
    addUser(args?: Args): void {
        const { userPoolId, name } = this.requireGroup();
        const username = args?.username;
        if (!username) throw new Error("username is required");
        // Adding a member twice does nothing, so this is safe to repeat.
        this.makeCognitoIdpRequest("AdminAddUserToGroup", { UserPoolId: userPoolId, GroupName: name, Username: username });
        cli.output(`User ${username} is in group ${name}`);
    }

    @action("remove-user")
    removeUser(args?: Args): void {
        const { userPoolId, name } = this.requireGroup();
        const username = args?.username;
        if (!username) throw new Error("username is required");
        try {
            this.makeCognitoIdpRequest("AdminRemoveUserFromGroup", { UserPoolId: userPoolId, GroupName: name, Username: username });
        } catch (error) {
            if (cognitoErrorType(error) !== "UserNotFoundException") throw error;
            cli.output(`There is no user ${username} in the pool`);
            return;
        }
        cli.output(`User ${username} is not in group ${name}`);
    }

    @action("list-users")
    listUsers(): void {
        const { userPoolId, name } = this.requireGroup();
        const users: string[] = [];
        let token: string | undefined;
        do {
            const body: Record<string, unknown> = { UserPoolId: userPoolId, GroupName: name, Limit: 60 };
            if (token) body.NextToken = token;
            const response = this.makeCognitoIdpRequest("ListUsersInGroup", body) as { Users?: { Username?: string }[]; NextToken?: string };
            for (const u of response.Users ?? []) if (u.Username) users.push(u.Username);
            token = response.NextToken;
        } while (token);
        cli.output(`Group ${name}: ${users.length} user${users.length === 1 ? "" : "s"}`);
        for (const u of users) cli.output(`  - ${u}`);
    }
}
