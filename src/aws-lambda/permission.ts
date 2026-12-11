/**
 * @fileoverview AWS Lambda Permission entity: one statement of a function's
 * resource-based policy, letting a service or account invoke the function.
 */

import { MonkEntity, action } from "monkec/base";
import { ensureOwned, leaveAdopted, deleteIfExists, httpFailure } from "monkec/resilience";
import cli from "cli";
import { findPolicyStatement, lambdaSend, PolicyStatement } from "./lambda-api.ts";

// ownership: state-only. A policy statement carries no tags, and its Sid is
// the name the definition gives it, so a statement with that Sid found before
// the create is someone else's (refused unless adopt: true); only one this
// entity's state records, or one a create whose answer was lost made in the
// same step, is its own.

/**
 * Definition of a Lambda permission.
 * @interface PermissionDefinition
 */
export interface PermissionDefinition {
    /**
     * @description AWS region of the function
     * @example "us-east-1"
     */
    region: string;
    /**
     * @description Function name or ARN
     */
    function_name: string;
    /**
     * @description Statement ID, unique within the function's policy
     * @example "allow-cognito-pre-signup"
     */
    statement_id: string;
    /**
     * @description Action allowed
     * @default "lambda:InvokeFunction"
     */
    action?: string;
    /**
     * @description Who is allowed: a service principal (apigateway.amazonaws.com, cognito-idp.amazonaws.com, s3.amazonaws.com, ...) or an account ID / ARN
     */
    principal: string;
    /**
     * @description Only allow calls on behalf of this resource, e.g. an API Gateway execute-api ARN or a Cognito user pool ARN
     */
    source_arn?: string;
    /**
     * @description Only allow calls on behalf of resources in this account
     */
    source_account?: string;
    /**
     * @description Version or alias the permission applies to
     */
    qualifier?: string;
    /**
     * @description Only allow principals in this AWS Organization
     */
    principal_org_id?: string;
    /**
     * @description Use a statement with this ID that someone else added, as it is: Monk never changes or removes it. Without it, such a statement is refused
     */
    adopt?: boolean;
}

/**
 * State of a Lambda permission.
 * @interface PermissionState
 */
export interface PermissionState {
    /** @description Someone else added the statement and the definition adopts it: Monk never changes or removes it */
    existing?: boolean;
    /** @description Function the statement belongs to */
    function_name?: string;
    /** @description Statement ID */
    statement_id?: string;
    /** @description Version or alias the statement applies to */
    qualifier?: string;
    /** @description The statement as in the function's policy (JSON) */
    statement?: string;
}

/**
 * @description AWS Lambda Permission entity.
 * Adds one statement to a Lambda function's resource-based policy so that a service
 * (API Gateway, Cognito user pool triggers, S3, EventBridge, ...) or another account may
 * invoke the function. Removes the statement on delete.
 *
 * ## Secrets
 * - Reads: none (authenticated via AWS provider)
 * - Writes: none
 *
 * ## State Fields for Composition
 * - `state.statement_id` - Statement ID in the function's policy
 * - `state.statement` - The statement JSON
 *
 * ## Composing with Other Entities
 * Works with:
 * - `aws-lambda/lambda-function` - The function whose policy is changed
 * - `aws-cognito/user-pool` - Lambda triggers need principal cognito-idp.amazonaws.com
 * - `aws-api-gateway/api-gateway` - Adds its own permissions automatically; use this for other APIs
 */
export class Permission extends MonkEntity<PermissionDefinition, PermissionState> {

    static readonly readiness = { period: 5, initialDelay: 1, attempts: 12 };

    private get region(): string {
        return this.definition.region;
    }

    private wantedAction(): string {
        return this.definition.action || "lambda:InvokeFunction";
    }

    private policyPath(functionName: string, qualifier?: string, sid?: string): string {
        let path = `/2015-03-31/functions/${encodeURIComponent(functionName)}/policy`;
        if (sid) path += `/${encodeURIComponent(sid)}`;
        if (qualifier) path += `?Qualifier=${encodeURIComponent(qualifier)}`;
        return path;
    }

    /** Whether a statement from GetPolicy grants what the definition asks for. */
    private matches(s: PolicyStatement): boolean {
        const d = this.definition;
        const actions = Array.isArray(s.Action) ? s.Action : [s.Action];
        if (actions.indexOf(this.wantedAction()) < 0) return false;
        const principal = typeof s.Principal === "string" ? s.Principal : JSON.stringify(s.Principal ?? {});
        if (principal.indexOf(d.principal) < 0) return false;
        const cond = s.Condition ?? {};
        const condValue = (key: string): string | undefined => {
            for (const op of Object.keys(cond)) {
                for (const k of Object.keys(cond[op] ?? {})) {
                    if (k.toLowerCase() === key.toLowerCase()) return cond[op][k];
                }
            }
            return undefined;
        };
        if ((condValue("AWS:SourceArn") ?? undefined) !== (d.source_arn || undefined)) return false;
        if ((condValue("AWS:SourceAccount") ?? undefined) !== (d.source_account || undefined)) return false;
        if ((condValue("aws:PrincipalOrgID") ?? undefined) !== (d.principal_org_id || undefined)) return false;
        return true;
    }

    private find(): PolicyStatement | null {
        return findPolicyStatement(this.region, this.definition.function_name, this.definition.statement_id, this.definition.qualifier);
    }

    private add(): PolicyStatement {
        const d = this.definition;
        const body: Record<string, string> = {
            StatementId: d.statement_id,
            Action: this.wantedAction(),
            Principal: d.principal,
        };
        if (d.source_arn) body.SourceArn = d.source_arn;
        if (d.source_account) body.SourceAccount = d.source_account;
        if (d.principal_org_id) body.PrincipalOrgID = d.principal_org_id;
        const res = lambdaSend(this.region, "POST", this.policyPath(d.function_name, d.qualifier), body);
        let statement: PolicyStatement = { Sid: d.statement_id };
        try {
            if (typeof res.Statement === "string") statement = JSON.parse(res.Statement);
        } catch (_e) {
            // the statement is read back by readiness
        }
        return statement;
    }

    private record(statement: PolicyStatement, existing: boolean): void {
        this.state.existing = existing;
        this.state.function_name = this.definition.function_name;
        this.state.statement_id = this.definition.statement_id;
        this.state.qualifier = this.definition.qualifier;
        this.state.statement = JSON.stringify(statement);
    }

    /** Whether the state records the statement the definition names. */
    private sameTarget(): boolean {
        const d = this.definition;
        return this.state.function_name === d.function_name
            && this.state.statement_id === d.statement_id
            && (this.state.qualifier || undefined) === (d.qualifier || undefined);
    }

    override create(): void {
        const d = this.definition;
        const { resource, existing } = ensureOwned<PolicyStatement>({
            find: () => this.find(),
            create: () => this.add(),
            adopt: d.adopt,
            owner: "",
            ownedBefore: this.sameTarget() && !this.state.existing,
            what: `permission ${d.statement_id} on ${d.function_name}`,
        });
        if (existing && !this.matches(resource)) {
            cli.output(`Warning: adopted statement ${d.statement_id} on ${d.function_name} differs from the definition; it is left as it is`);
        }
        this.record(resource, existing);
        cli.output(`Permission ${d.statement_id} on ${d.function_name}: ${existing ? "adopted as it is" : "added"}`);
    }

    override update(): void {
        const d = this.definition;
        if (leaveAdopted(this.state.existing, `permission ${this.state.statement_id ?? d.statement_id} on ${this.state.function_name ?? d.function_name}`, "update")) return;
        const hadOld = !!(this.state.statement_id && this.state.function_name);
        if (!this.sameTarget()) {
            // Another statement ID, function or qualifier: a statement of its
            // own (or one adopted), then the old one, which was this
            // entity's, is removed.
            const old = { fn: this.state.function_name, sid: this.state.statement_id, qualifier: this.state.qualifier };
            this.create();
            if (hadOld) this.removeOld(old.fn!, old.sid!, old.qualifier);
            return;
        }
        const current = this.find();
        if (current && this.matches(current)) {
            this.record(current, false);
            cli.output(`Permission ${d.statement_id} on ${d.function_name} is up to date`);
            return;
        }
        // Lambda can't change a statement: remove this entity's, add the new one.
        if (hadOld) {
            this.removeOld(this.state.function_name!, this.state.statement_id!, this.state.qualifier);
        }
        try {
            this.record(this.add(), false);
        } catch (err) {
            if (httpFailure(err)?.status !== 409) throw err;
            const found = this.find();
            if (!found) throw err;
            this.record(found, false);
        }
        cli.output(`Permission ${d.statement_id} on ${d.function_name} replaced`);
    }

    private removeOld(functionName: string, sid: string, qualifier?: string): void {
        deleteIfExists(() => { lambdaSend(this.region, "DELETE", this.policyPath(functionName, qualifier, sid)); });
    }

    override delete(): void {
        if (!this.state.statement_id || !this.state.function_name) {
            cli.output("Permission was never added; nothing to delete");
            return;
        }
        if (leaveAdopted(this.state.existing, `permission ${this.state.statement_id} on ${this.state.function_name}`, "delete")) return;
        const removed = deleteIfExists(() => {
            lambdaSend(this.region, "DELETE", this.policyPath(this.state.function_name!, this.state.qualifier, this.state.statement_id));
        });
        cli.output(`Permission ${this.state.statement_id} on ${this.state.function_name}: ${removed ? "removed" : "already gone"}`);
    }

    override checkReadiness(): boolean {
        if (!this.state.statement_id) return false;
        const found = this.find();
        if (!found) return false;
        this.state.statement = JSON.stringify(found);
        return true;
    }

    checkLiveness(): boolean {
        return this.checkReadiness();
    }

    @action("get-policy")
    getPolicy(): void {
        const found = this.find();
        cli.output(found ? JSON.stringify(found, null, 2) : `Statement ${this.definition.statement_id} not found on ${this.definition.function_name}`);
    }
}
