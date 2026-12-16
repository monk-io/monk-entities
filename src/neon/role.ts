import { action, Args } from "monkec/base";
import { NeonEntity, NeonEntityDefinition, NeonEntityState } from "./neon-base.ts";
import secret from "secret";
import cli from "cli";
import { retry, httpFailure } from "monkec/resilience";

/** Whether err is Neon refusing to delete a role that still owns objects. */
export function ownsObjects(err: unknown): boolean {
    const f = httpFailure(err);
    if (f === undefined || f.status !== 422) return false;
    const body = typeof f.body === "string" ? f.body : JSON.stringify(f.body ?? "");
    return body.includes("ROLE_OWNS_OBJECTS");
}

/**
 * Defines the immutable configuration properties for a Neon role entity.
 * @interface NeonRoleDefinition
 */
export interface NeonRoleDefinition extends NeonEntityDefinition {
    /**
     * Project ID that this role belongs to
     * @description The Neon project ID (format: project-name-123456)
     */
    project_id: string;

    /**
     * Branch ID that this role belongs to
     * @description The Neon branch ID (format: br-name-123456)
     */
    branch_id: string;

    /**
     * Role name
     * @description Name for the database role
     */
    name: string;

    /**
     * Whether the role can login
     * @description If false, creates a NOLOGIN role for permission management
     * @default true
     */
    can_login?: boolean;

    /**
     * Secret name for storing the generated password
     * @description Name of the secret to store the role's password
     * @default app-user-password
     */
    password_secret_name?: string;
}

/**
 * Represents the mutable runtime state of a Neon role.
 * @interface NeonRoleState
 */
export interface NeonRoleState extends NeonEntityState {
    /**
     * Role name
     * @description Name of the database role
     */
    name?: string;

    /**
     * Role password
     * @description Generated password for the role
     */
    password?: string;

    /**
     * Whether the role is protected
     * @description If true, role cannot be modified/deleted
     */
    protected?: boolean;

    /**
     * Creation timestamp
     * @description When the role was created
     * @format date-time
     */
    created_at?: string;

    /**
     * Last update timestamp
     * @description When the role was last updated
     * @format date-time
     */
    updated_at?: string;

    /**
     * Operation ID for tracking role creation
     * @description ID of the operation that created the role
     */
    operation_id?: string;
}

/**
 * @description Neon Role entity.
 * Creates and manages PostgreSQL roles (users) within a Neon branch.
 * Roles control database access and permissions.
 * 
 * ## Secrets
 * - Reads: secret name from `secret_ref` property - Neon API key (defaults to `neon-api-key`)
 * - Writes: secret name from `password_secret_ref` property - Role password (defaults to `{name}-password`)
 * 
 * ## State Fields for Composition
 * - `state.name` - Role name
 * - `state.protected` - Whether the role is protected (cannot be deleted)
 * 
 * ## Composing with Other Entities
 * Works with:
 * - `neon/project` - The project containing this role
 * - `neon/branch` - The branch this role exists on
 */
export class Role extends NeonEntity<NeonRoleDefinition, NeonRoleState> {
    
    protected getEntityName(): string {
        return `Neon Role ${this.definition.name} in branch ${this.definition.branch_id}`;
    }

    /** Get password secret name */
    private getPasswordSecretName(): string {
        return this.definition.password_secret_name || 'app-user-password';
    }

    override create(): void {
        const roleData = {
            role: {
                name: this.definition.name,
                no_login: !this.definition.can_login
            }
        };

        const response = this.makeRequest(
            "POST",
            `/projects/${this.definition.project_id}/branches/${this.definition.branch_id}/roles`,
            roleData
        );

        const role = response.role;
        this.state.name = role.name;
        this.state.protected = role.protected;
        this.state.created_at = role.created_at;
        this.state.updated_at = role.updated_at;
        
        if (role.password) {
            secret.set(this.getPasswordSecretName(), role.password);
        }
        
        // Extract operation ID from operations array
        if (response.operations && response.operations.length > 0) {
            this.state.operation_id = response.operations[0].id;
        }
    }

    override start(): void {
        // Wait for role operations to complete
        if (this.state.operation_id) {
            this.waitForOperation(this.definition.project_id, this.state.operation_id);
        }
    }

    protected override isIdempotentUpdateEnabled(): boolean {
        // Roles have no PATCH/PUT endpoint, so the only useful work in update()
        // is re-syncing the password secret. Run it on every update, even when
        // the role's Definition hasn't changed.
        return false;
    }

    override update(): void {
        if (!this.state.name) {
            throw new Error("Role name not available for update");
        }
        this.syncPasswordSecret();
    }

    private syncPasswordSecret(): void {
        const secretName = this.getPasswordSecretName();

        const response = this.makeRequest(
            "GET",
            `/projects/${this.definition.project_id}/branches/${this.definition.branch_id}/roles/${this.state.name}/reveal_password`
        );

        if (!response || !response.password) {
            throw new Error(`Neon reveal_password returned no password for role ${this.state.name}`);
        }

        secret.set(secretName, response.password);
        cli.output(`✅ Password secret '${secretName}' synced for role ${this.state.name}`);
    }

    @action("Reset role password")
    resetPassword(_args?: Args): void {
        if (!this.state.name) {
            throw new Error("Role name not available");
        }

        cli.output(`🔐 Resetting password for role ${this.state.name}...`);

        const response = this.makeRequest(
            "POST",
            `/projects/${this.definition.project_id}/branches/${this.definition.branch_id}/roles/${this.state.name}/reset_password`
        );

        if (response.role && response.role.password) {
            secret.set(this.getPasswordSecretName(), response.role.password);
            cli.output(`✅ Password reset successfully for role ${this.state.name}`);
        } else {
            cli.output(`⚠️ No password returned for role ${this.state.name}`);
        }
    }

    override delete(): void {
        if (!this.state.name) {
            cli.output("No role name available for deletion");
            return;
        }

        // Neon refuses to delete a role that still owns a database
        // (422 ROLE_OWNS_OBJECTS), as it does while that database's delete
        // is still running: wait for it, a minute at most.
        const path = `/projects/${this.definition.project_id}/branches/${this.definition.branch_id}/roles/${this.state.name}`;
        retry(() => this.deleteResource(path, `Role ${this.state.name}`), {
            attempts: 8,
            delayMs: 2000,
            maxDelayMs: 10000,
            budgetMs: 60000,
            when: ownsObjects,
            what: `deleting Neon role ${this.state.name}, which still owns a database`,
        });
    }

    override checkReadiness(): boolean {
        if (!this.state.name) {
            return false;
        }

        // Check if role is ready by getting its current status
        try {
            const role = this.makeRequest(
                "GET",
                `/projects/${this.definition.project_id}/branches/${this.definition.branch_id}/roles/${this.state.name}`
            );
            
            if (role.role) {
                cli.output(`✅ Role ${this.state.name} is ready`);
                return true;
            } else {
                cli.output(`⏳ Role ${this.state.name} is not ready yet`);
                return false;
            }
        } catch (error) {
            cli.output(`❌ Error checking role readiness: ${error}`);
            return false;
        }
    }
} 