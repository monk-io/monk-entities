import { action } from "monkec/base";
import { ensureOwned, leaveAdopted } from "monkec-ts/resilience";
import cli from "cli";
import crypto from "crypto";
import secret from "secret";
import { CloudflareEntity, type CloudflareEntityDefinition, type CloudflareEntityState } from "./cloudflare-base.ts";

// ownership: state-only, a Worker secret is a name and a write-only value with no metadata

/**
 * Definition interface for a Worker secret.
 * A secret_text binding on a Worker script, its value read from a Monk secret.
 * @see https://developers.cloudflare.com/api/resources/workers/subresources/scripts/subresources/secrets/
 * @interface CloudflareWorkersSecretDefinition
 */
export interface CloudflareWorkersSecretDefinition extends CloudflareEntityDefinition {
  /** @description Worker script the secret is bound to */
  script_name: string;
  /** @description Binding name the Worker reads the secret as (e.g. DATABASE_URL) */
  name: string;
  /** @description Monk secret holding the value; the instance needs it in permissions.secrets */
  value_secret: string;
}

/**
 * State interface for a Worker secret.
 * @interface CloudflareWorkersSecretState
 */
export interface CloudflareWorkersSecretState extends CloudflareEntityState {
  /** @description Synthetic id: "{script_name}/{name}" */
  id?: string;
  /** @description Worker script the secret is bound to */
  script_name?: string;
  /** @description Binding name */
  name?: string;
  /** @description HMAC-SHA256 of the value last sent (never the value), to notice when the Monk secret changes */
  value_hash?: string;
}

interface SecretBinding {
  name: string;
}

/**
 * @description Cloudflare Workers Secret entity.
 * Keeps one secret binding on a Worker script, its value read from the
 * Monk secret `value_secret`. The value is sent to Cloudflare and never
 * stored in state; state keeps a keyed hash of it, so a changed Monk
 * secret is sent again on the next update.
 *
 * A secret of that name on the script that this entity didn't set is
 * refused unless `adopt: true` (Cloudflare never shows a secret's value,
 * so it can't be compared); an adopted secret is never changed or removed.
 * Don't manage the same name with wrangler-deploy's `secrets-json` too.
 *
 * ## Secrets
 * - Reads: `secret_ref` (defaults to `cloudflare-api-token`) — needs
 *   `Workers Scripts: Edit` on the account
 * - Reads: `value_secret` — the secret's value
 *
 * ## Actions
 * - `get-info` — whether the binding exists on the script
 */
export class CloudflareWorkersSecret extends CloudflareEntity<
  CloudflareWorkersSecretDefinition,
  CloudflareWorkersSecretState
> {
  static readonly readiness = { period: 5, initialDelay: 1, attempts: 6 };

  override create(): void {
    const accountId = this.accountId();
    const script = this.definition.script_name;
    const name = this.definition.name;
    const value = this.value();
    const { existing, created } = ensureOwned<SecretBinding>({
      find: () => this.findSecret(accountId, script, name),
      create: () => this.put(accountId, script, name, value),
      owner: this.path,
      adopt: this.definition.adopt,
      ownedBefore: !!this.state.id && !this.state.existing,
      what: `Worker secret ${name} on ${script}`,
    });
    this.state.existing = existing;
    this.state.id = `${script}/${name}`;
    this.state.script_name = script;
    this.state.name = name;
    if (existing) return;
    const hash = this.hash(value);
    if (!created && this.state.value_hash !== hash) {
      // Ours, found again: its value may be from before; send the current one.
      this.put(accountId, script, name, value);
    }
    this.state.value_hash = hash;
    if (created) cli.output(`Set Worker secret ${name} on ${script}`);
  }

  override update(): void {
    const script = this.definition.script_name;
    const name = this.definition.name;
    if (leaveAdopted(this.state.existing, `Worker secret ${name} on ${script}`, "update")) return;
    const accountId = this.accountId();
    if (this.state.id && (this.state.script_name !== script || this.state.name !== name)) {
      // Another script or name: set that one, then remove ours.
      const oldScript = this.state.script_name ?? script;
      const oldName = this.state.name ?? name;
      this.state.id = undefined;
      this.state.value_hash = undefined;
      this.create();
      this.remove(`/accounts/${accountId}/workers/scripts/${oldScript}/secrets/${encodeURIComponent(oldName)}`);
      return;
    }
    const value = this.value();
    const hash = this.hash(value);
    const current = this.state.id ? this.findSecret(accountId, script, name) : undefined;
    if (current && this.state.value_hash === hash) return;
    // Removed outside Monk, or the Monk secret changed: send the value.
    this.put(accountId, script, name, value);
    this.state.id = `${script}/${name}`;
    this.state.value_hash = hash;
    cli.output(current ? `Updated Worker secret ${name} on ${script}` : `Set Worker secret ${name} on ${script} again`);
  }

  override delete(): void {
    const script = this.state.script_name ?? this.definition.script_name;
    const name = this.state.name ?? this.definition.name;
    if (leaveAdopted(this.state.existing, `Worker secret ${name} on ${script}`, "delete")) return;
    if (!this.state.id) {
      cli.output("Worker secret was never set; nothing to delete");
      return;
    }
    // A script that's gone took its secrets with it: remove() counts that as done.
    if (this.remove(`/accounts/${this.accountId()}/workers/scripts/${script}/secrets/${encodeURIComponent(name)}`)) {
      cli.output(`Deleted Worker secret ${name} from ${script}`);
    } else {
      cli.output(`Worker secret ${name} on ${script} was already gone`);
    }
    this.state.id = undefined;
    this.state.value_hash = undefined;
  }

  override checkReadiness(): boolean {
    if (!this.state.id) return false;
    return !!this.findSecret(this.accountId(), this.definition.script_name, this.definition.name);
  }

  @action("get-info")
  getInfo(): void {
    const s = this.findSecret(this.accountId(), this.definition.script_name, this.definition.name);
    cli.output(JSON.stringify(s ?? { missing: true }, null, 2));
  }

  private findSecret(accountId: string, script: string, name: string): SecretBinding | undefined {
    return this.getOrUndefined<SecretBinding>(`/accounts/${accountId}/workers/scripts/${script}/secrets/${encodeURIComponent(name)}`);
  }

  /** Sets the secret (a PUT: sending it again sets the same value). */
  private put(accountId: string, script: string, name: string, value: string): SecretBinding {
    return this.call<SecretBinding>("PUT", `/accounts/${accountId}/workers/scripts/${script}/secrets`, {
      name,
      text: value,
      type: "secret_text",
    });
  }

  private value(): string {
    const key = this.definition.value_secret;
    let v: string | undefined;
    try {
      v = secret.get(key);
    } catch {
      v = undefined;
    }
    if (v === undefined || v === null || v === "") {
      throw new Error(`Monk secret ${key} is not set, or the instance doesn't have it in permissions.secrets`);
    }
    return v;
  }

  /** A keyed hash, so the same value on two bindings doesn't hash the same. */
  private hash(value: string): string {
    return crypto.hmac(`${this.path}/${this.definition.script_name}/${this.definition.name}`, value);
  }
}
