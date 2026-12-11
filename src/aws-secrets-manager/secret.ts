import { action, Args } from "monkec/base";
import { ensureOwned, leaveAdopted, OWNER_TAG } from "monkec/resilience";
import secret from "secret";
import crypto from "crypto";
import cli from "cli";
import { SecretsManagerEntity, SecretsManagerDefinition, awsErrorType, tagList, tagMap } from "./secrets-manager-base.ts";

/** Secrets Manager list prices (USD), the same in most regions. */
const PRICE_PER_SECRET_MONTH = 0.40;
const PRICE_PER_10K_CALLS = 0.05;

/**
 * An AWS Secrets Manager secret whose value comes from a Monk secret.
 * @interface SecretDefinition
 */
export interface SecretDefinition extends SecretsManagerDefinition {
    /**
     * @description Name of the secret in Secrets Manager, e.g. prod/app/db-password
     * @minLength 1
     * @maxLength 512
     */
    name: string;

    /**
     * @description Monk secret that holds the value; list it in permissions: secrets
     */
    secret_ref: string;

    /**
     * @description When the Monk secret is not set, generate a random value and store it there
     */
    generate_if_missing?: boolean;

    /**
     * @description Length of a generated value (32 when left out)
     * @minimum 8
     * @maximum 4096
     */
    generated_length?: number;

    /**
     * @description KMS key ID, ARN or alias to encrypt the secret with (aws/secretsmanager when left out)
     */
    kms_key_id?: string;

    /**
     * @description Description of the secret in Secrets Manager
     */
    secret_description?: string;

    /**
     * @description Tags for the secret
     */
    tags?: Record<string, string>;

    /**
     * @description Days Secrets Manager keeps a deleted secret before removing it for good (30 when left out)
     * @minimum 7
     * @maximum 30
     */
    recovery_window_in_days?: number;

    /**
     * @description Delete the secret at once, with no recovery window
     */
    force_delete?: boolean;

    /**
     * @description Use a secret of this name that someone else made, as it is: Monk never writes its value, changes or deletes it. Without it, such a secret is refused
     */
    adopt?: boolean;

    /**
     * @description Expected API calls per month, for cost estimates
     */
    estimated_monthly_api_calls?: number;
}

/**
 * What a secret is in Secrets Manager.
 * @interface SecretState
 */
export interface SecretState {
    /** @description Secret ARN */
    arn?: string;
    /** @description Secret name */
    name?: string;
    /** @description ID of the version labelled AWSCURRENT that this entity last wrote */
    version_id?: string;
    /** @description Salted SHA-256 of the value last written, to tell when the Monk secret changes (never the value) */
    value_hash?: string;
    /** @description KMS key last asked for */
    kms_key_id?: string;
    /** @description Someone else made the secret and the definition adopts it: Monk never writes its value, changes or deletes it */
    existing?: boolean;
}

/**
 * @description AWS Secrets Manager secret.
 * Creates a secret whose value is read from a Monk secret, writes a new
 * version whenever that Monk secret changes, and schedules the secret for
 * deletion when the entity is deleted. Only a salted hash of the value is
 * kept in state. A secret of that name that someone else made is refused,
 * unless the definition sets `adopt: true`: then it is used as it is, and its
 * value is never written, nor is it changed or deleted.
 *
 * ## Secrets
 * - Reads: `secret_ref` - the value to store
 * - Writes: `secret_ref` - a generated value, when `generate_if_missing` is set and it is empty
 *
 * ## State Fields for Composition
 * - `state.arn` - Secret ARN, for IAM policies and for apps that read it
 * - `state.name` - Secret name
 * - `state.version_id` - Current version ID
 *
 * ## Composing with Other Entities
 * Works with:
 * - `aws-iam/iam-policy` - grant `secretsmanager:GetSecretValue` on `state.arn`
 * - `aws-lambda/lambda-function`, `aws-eks/cluster` workloads - read the secret at runtime
 */
export class Secret extends SecretsManagerEntity<SecretDefinition, SecretState> {
    static readonly readiness = { period: 5, initialDelay: 1, attempts: 12 };

    /** The value is not in the definition, so update() runs every time to see if it changed. */
    protected override isIdempotentUpdateEnabled(): boolean {
        return false;
    }

    override create(): void {
        const d = this.definition;
        // Read only when it is written: an adopted secret's value is left alone.
        let value: string | undefined;
        const { resource: found, existing, created } = ensureOwned<any>({
            find: () => this.describe(d.name),
            create: () => {
                value = value ?? this.value();
                return this.send("CreateSecret", defined({
                    Name: d.name,
                    SecretString: value,
                    KmsKeyId: d.kms_key_id,
                    Description: d.secret_description,
                    Tags: tagList({ ...flatStrings(d.tags), [OWNER_TAG]: this.path }),
                    ClientRequestToken: requestToken(),
                }), true);
            },
            // A secret of its own found first: a create whose answer was lost, or one it scheduled for deletion.
            ownerOf: (s) => tagMap(s.Tags)[OWNER_TAG],
            owner: this.path,
            adopt: d.adopt,
            ownedBefore: !!this.state.arn && !this.state.existing,
            what: `secret ${d.name}`,
        });
        this.state.arn = found.ARN;
        this.state.name = found.Name ?? d.name;
        this.state.existing = existing;
        if (existing) {
            if (found.DeletedDate) cli.output(`secret ${d.name} is scheduled for deletion by its owner; it is left so`);
            return;
        }
        this.state.kms_key_id = d.kms_key_id;
        if (found.DeletedDate) {
            cli.output(`secret ${d.name} is scheduled for deletion; restoring it`);
            this.send("RestoreSecret", { SecretId: found.ARN }, true);
        }
        if (created) {
            this.state.version_id = found.VersionId;
            this.state.value_hash = this.hash(value!);
            cli.output(`created secret ${d.name}`);
        } else {
            // Its own, found: its value may be an older one, so write the current one.
            this.writeValue(this.value());
        }
    }

    override update(): void {
        const d = this.definition;
        if (leaveAdopted(this.state.existing, `secret ${this.state.name ?? d.name}`, "update")) return;
        const live = this.state.arn ? this.describe(this.state.arn) : null;
        if (!live || live.DeletedDate) {
            this.create();
            return;
        }
        this.state.arn = live.ARN;
        this.state.name = live.Name;

        const changes: Record<string, string> = {};
        if (d.secret_description !== undefined && d.secret_description !== (live.Description ?? "")) changes.Description = d.secret_description;
        if (d.kms_key_id !== undefined && d.kms_key_id !== this.state.kms_key_id) changes.KmsKeyId = d.kms_key_id;
        if (Object.keys(changes).length > 0) {
            this.send("UpdateSecret", { SecretId: live.ARN, ...changes }, true);
            this.state.kms_key_id = d.kms_key_id;
            cli.output(`updated ${Object.keys(changes).join(", ")} of secret ${live.Name}`);
        }

        this.syncTags(live);

        const value = this.value();
        if (this.hash(value) !== this.state.value_hash) {
            this.writeValue(value);
        }
    }

    override delete(): void {
        if (!this.state.arn) {
            cli.output("secret was never created; nothing to delete");
            return;
        }
        if (leaveAdopted(this.state.existing, `secret ${this.state.name}`, "delete")) return;
        const d = this.definition;
        const body: Record<string, unknown> = { SecretId: this.state.arn };
        if (d.force_delete) body.ForceDeleteWithoutRecovery = true;
        else body.RecoveryWindowInDays = d.recovery_window_in_days ?? 30;
        try {
            const res = this.send("DeleteSecret", body, true);
            cli.output(d.force_delete
                ? `deleted secret ${this.state.name}`
                : `secret ${this.state.name} is scheduled for deletion on ${res.DeletionDate ?? "the end of its recovery window"}`);
        } catch (err) {
            if (awsErrorType(err) === "ResourceNotFoundException") {
                cli.output(`secret ${this.state.name} is gone already`);
                return;
            }
            if (awsErrorType(err) === "InvalidRequestException" && /scheduled for deletion/i.test(String((err as Error).message))) {
                cli.output(`secret ${this.state.name} is scheduled for deletion already`);
                return;
            }
            throw err;
        }
    }

    override checkReadiness(): boolean {
        if (!this.state.arn) return false;
        const live = this.describe(this.state.arn);
        if (!live || live.DeletedDate) return false;
        return true;
    }

    @action("get-info")
    getInfo(_args?: Args): void {
        if (!this.state.arn) {
            cli.output("secret not created yet");
            return;
        }
        const live = this.describe(this.state.arn);
        if (!live) {
            cli.output(`secret ${this.state.name} not found`);
            return;
        }
        cli.output(JSON.stringify({
            arn: live.ARN,
            name: live.Name,
            description: live.Description,
            kms_key_id: live.KmsKeyId,
            created: live.CreatedDate,
            last_changed: live.LastChangedDate,
            last_accessed: live.LastAccessedDate,
            deleted: live.DeletedDate,
            current_version: this.state.version_id,
            tags: tagMap(live.Tags),
        }, null, 2));
    }

    @action("get-cost-estimate")
    getCostEstimate(_args?: Args): void {
        const calls = this.definition.estimated_monthly_api_calls ?? 0;
        const callCost = (calls / 10000) * PRICE_PER_10K_CALLS;
        const total = this.state.arn && !this.state.existing ? PRICE_PER_SECRET_MONTH + callCost : 0;
        cli.output("AWS Secrets Manager cost estimate");
        cli.output(`  Secret:     ${this.definition.name} (${this.definition.region})`);
        cli.output(`  Storage:    $${PRICE_PER_SECRET_MONTH.toFixed(2)} per secret per month`);
        cli.output(`  API calls:  ${calls} per month at $${PRICE_PER_10K_CALLS.toFixed(2)} per 10,000 = $${callCost.toFixed(4)}`);
        cli.output(`  Total:      $${total.toFixed(2)} per month`);
        cli.output("Notes: list prices; new secrets have a 30-day free trial; a secret scheduled for deletion is not billed.");
        if (!calls) cli.output("Set estimated_monthly_api_calls to include API call costs.");
        if (this.state.existing) cli.output("The secret was adopted (adopt: true): it is someone else's, and its cost is not counted as this entity's.");
    }

    @action("costs")
    costs(_args?: Args): void {
        const calls = this.definition.estimated_monthly_api_calls ?? 0;
        const amount = this.state.arn && !this.state.existing ? PRICE_PER_SECRET_MONTH + (calls / 10000) * PRICE_PER_10K_CALLS : 0;
        cli.output(JSON.stringify({
            type: "aws-secrets-manager-secret",
            costs: { month: { amount: amount.toFixed(2), currency: "USD" } },
        }));
    }

    /** The secret, or null when there is none of that name or ARN. */
    private describe(id: string): any | null {
        try {
            return this.send("DescribeSecret", { SecretId: id }, true);
        } catch (err) {
            if (awsErrorType(err) === "ResourceNotFoundException") return null;
            throw err;
        }
    }

    /** Writes value as the secret's new current version. */
    private writeValue(value: string): void {
        const res = this.send("PutSecretValue", {
            SecretId: this.state.arn,
            SecretString: value,
            ClientRequestToken: requestToken(),
        }, true);
        this.state.version_id = res.VersionId;
        this.state.value_hash = this.hash(value);
        cli.output(`wrote a new version of secret ${this.state.name}`);
    }

    /** Brings the secret's tags to the definition's, leaving the owner tag alone. */
    private syncTags(live: any): void {
        const want = flatStrings(this.definition.tags);
        const have = tagMap(live.Tags);
        const remove = Object.keys(have).filter((k) => k !== OWNER_TAG && !(k in want));
        const set = Object.keys(want).filter((k) => have[k] !== want[k]);
        if (remove.length > 0) this.send("UntagResource", { SecretId: live.ARN, TagKeys: remove }, true);
        if (set.length > 0) {
            const tags: Record<string, string> = {};
            for (const k of set) tags[k] = want[k];
            this.send("TagResource", { SecretId: live.ARN, Tags: tagList(tags) }, true);
        }
    }

    /** The value to store: the Monk secret, generated first if allowed and missing. */
    private value(): string {
        const ref = this.definition.secret_ref;
        if (!ref) throw new Error("secret_ref is required");
        let value: string | undefined;
        try {
            value = secret.get(ref);
        } catch (_e) {
            value = undefined;
        }
        if (value) return value;
        if (!this.definition.generate_if_missing) {
            throw new Error(`Monk secret ${ref} is not set; add it (monk secrets add -g ${ref}=...) or set generate_if_missing: true`);
        }
        const generated = secret.randString(this.definition.generated_length ?? 32);
        secret.set(ref, generated);
        cli.output(`generated a value for Monk secret ${ref}`);
        return generated;
    }

    /** A hash of value salted with the secret's ARN, so state never holds the value or a bare hash of it. */
    private hash(value: string): string {
        return crypto.sha256(`${this.state.arn ?? this.definition.name}\n${value}`);
    }
}

/** A token Secrets Manager uses to carry out a call once however often it is sent (32 to 64 characters). */
function requestToken(): string {
    let random = "";
    while (random.length < 32) random += Math.floor(Math.random() * 0x100000000).toString(16).padStart(8, "0");
    return `monk-${random.slice(0, 32)}`;
}

/** o without its undefined fields, for request bodies. */
function defined<T extends object>(o: T): T {
    const out: any = {};
    for (const [k, v] of Object.entries(o)) if (v !== undefined) out[k] = v;
    return out;
}

/**
 * A map of tags as given: Monk keeps a definition's maps as a tree, so a
 * key with slashes comes back nested, and is joined up here.
 */
function flatStrings(m: Record<string, any> | undefined, prefix = ""): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(m ?? {})) {
        const key = prefix ? `${prefix}/${k}` : k;
        if (v !== null && typeof v === "object" && !Array.isArray(v)) Object.assign(out, flatStrings(v, key));
        else if (v !== undefined && v !== null) out[key] = String(v);
    }
    return out;
}
