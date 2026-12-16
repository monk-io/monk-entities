import { action } from "monkec/base";
import { ensureOwned, leaveAdopted } from "monkec-ts/resilience";
import cli from "cli";
import secret from "secret";
import { CloudflareEntity, type CloudflareEntityDefinition, type CloudflareEntityState } from "./cloudflare-base.ts";

// ownership: state-only, a Hyperdrive config has only a name, an origin and settings (no tags, metadata or description to carry a marker)

/**
 * Cloudflare Hyperdrive config
 * @see https://developers.cloudflare.com/api/resources/hyperdrive/subresources/configs/
 */
export interface CloudflareHyperdriveConfigDefinition extends CloudflareEntityDefinition {
  /** @description Config name, unique in the account; changing it renames the config */
  name: string;
  /** @description Database host Hyperdrive connects to (must be reachable from Cloudflare) */
  origin_host: string;
  /** @description Database port (default 5432, or 3306 for mysql) */
  origin_port?: number;
  /** @description Database name */
  origin_database: string;
  /** @description Database user */
  origin_user: string;
  /**
   * @description Protocol: postgres, postgresql or mysql
   * @default postgres
   */
  origin_scheme?: string;
  /** @description Monk secret holding the database password (the instance needs it in permitted-secrets) */
  password_secret: string;
  /** @description Most connections Hyperdrive opens to the database (Cloudflare's default when left out) */
  origin_connection_limit?: number;
  /** @description Turn query caching off */
  caching_disabled?: boolean;
  /** @description Seconds a cached query result is served (Cloudflare's default 60 when left out) */
  caching_max_age?: number;
  /** @description Seconds a stale result may be served while it is refreshed (Cloudflare's default 15 when left out) */
  caching_stale_while_revalidate?: number;
}

export interface CloudflareHyperdriveConfigState extends CloudflareEntityState {
  /** @description Hyperdrive config ID (what a Worker's Hyperdrive binding takes) */
  id?: string;
  /** @description Config name */
  name?: string;
  /** @description Database host */
  origin_host?: string;
  /** @description Database port */
  origin_port?: number;
  /** @description Database name */
  origin_database?: string;
  /** @description Database user */
  origin_user?: string;
}

interface Origin {
  host?: string;
  port?: number;
  database?: string;
  user?: string;
  scheme?: string;
  password?: string;
}

interface Caching {
  disabled?: boolean;
  max_age?: number;
  stale_while_revalidate?: number;
}

interface HyperdriveConfig {
  id: string;
  name: string;
  origin: Origin;
  caching?: Caching;
  origin_connection_limit?: number;
  created_on?: string;
  modified_on?: string;
}

/**
 * @description Cloudflare Hyperdrive config.
 * Creates a Hyperdrive config that pools and caches connections from
 * Workers to a Postgres or MySQL database, keeps its name, origin, caching
 * and connection limit as the definition says, and deletes it when the
 * entity is deleted. Cloudflare connects to the database when the config is
 * created or its origin changes, and refuses the change if it can't.
 *
 * The password is read from the Monk secret `password_secret` names and sent
 * to Cloudflare only; it is never kept in state or printed. Cloudflare
 * doesn't return it, so a changed password can't be seen: after changing
 * the secret, run the `update-password` action.
 *
 * A config with the same name that this entity didn't make is refused
 * unless `adopt: true`; an adopted config is never changed or deleted.
 * Hyperdrive configs carry no tags, so Monk knows its own by the ID it
 * recorded.
 *
 * ## Secrets
 * - Reads: `secret_ref` (default `cloudflare-api-token`) — needs Hyperdrive:Edit
 * - Reads: `password_secret` — the database password
 * - Reads: `cloudflare-account-id` when `account_id` is left out (optional)
 *
 * ## State Fields for Composition
 * - `state.id` - Hyperdrive config ID
 * - `state.name` - Config name
 *
 * ## Binding it to a Worker
 * A Worker binds Hyperdrive with `[[hyperdrive]] binding, id` in
 * wrangler.toml. `cloudflare/wrangler-deploy`'s `bindings-json` has no
 * Hyperdrive entry yet (it writes vars, r2, kv, queues and durable_objects
 * only), so bind it in a wrangler.toml the bundle carries, or extend the
 * runnable with `{"hyperdrive": [{"name": "DB", "id": "<state.id>"}]}`.
 *
 * ## Composing with Other Entities
 * Works with:
 * - `cloudflare/wrangler-deploy` - Workers that query through the config
 */
export class CloudflareHyperdriveConfig extends CloudflareEntity<CloudflareHyperdriveConfigDefinition, CloudflareHyperdriveConfigState> {
  static readonly readiness = { period: 5, initialDelay: 1, attempts: 20 };

  override create(): void {
    const account = this.accountId();
    const name = this.definition.name;
    const { resource, existing } = ensureOwned<HyperdriveConfig>({
      find: () => this.findConfig(account, name),
      create: () => this.call<HyperdriveConfig>("POST", `/accounts/${account}/hyperdrive/configs`, this.payload(), { once: true }),
      owner: this.path,
      adopt: this.definition.adopt,
      ownedBefore: !!this.state.id && !this.state.existing,
      what: `Hyperdrive config ${name}`,
    });
    this.state.existing = existing;
    // Made from the whole definition; one found again was made by this
    // step's own create, so there is nothing to converge here.
    this.record(resource);
  }

  override update(): void {
    if (leaveAdopted(this.state.existing, `Hyperdrive config ${this.state.name ?? this.definition.name}`, "update")) return;
    const account = this.accountId();
    const current = this.state.id ? this.getOrUndefined<HyperdriveConfig>(this.configPath(account)) : undefined;
    if (!current) {
      // Gone (deleted outside Monk): make it again.
      this.state.id = undefined;
      this.create();
      return;
    }
    const patch = this.changes(current);
    if (Object.keys(patch).length === 0) {
      this.record(current);
      return;
    }
    // Setting the same values again changes nothing, so a retry is safe.
    const updated = this.call<HyperdriveConfig>("PATCH", this.configPath(account), patch);
    this.record(updated ?? current);
    cli.output(`Updated Hyperdrive config ${this.definition.name}: ${Object.keys(patch).join(", ")}`);
  }

  override delete(): void {
    const name = this.state.name ?? this.definition.name;
    if (leaveAdopted(this.state.existing, `Hyperdrive config ${name}`, "delete")) return;
    if (!this.state.id) {
      cli.output("Hyperdrive config was never created; nothing to delete");
      return;
    }
    if (this.remove(this.configPath(this.accountId()))) {
      cli.output(`Deleted Hyperdrive config ${name}`);
    } else {
      cli.output(`Hyperdrive config ${name} was already gone`);
    }
    this.state.id = undefined;
  }

  override checkReadiness(): boolean {
    if (!this.state.id) return false;
    return !!this.getOrUndefined<HyperdriveConfig>(this.configPath(this.accountId()));
  }

  @action("get-info")
  getInfo(): void {
    if (!this.state.id) {
      cli.output("No Hyperdrive config yet");
      return;
    }
    const cfg = this.getOrUndefined<HyperdriveConfig>(this.configPath(this.accountId()));
    if (cfg?.origin) delete cfg.origin.password;
    cli.output(JSON.stringify(cfg ?? { missing: true }, null, 2));
  }

  /** Sends the password secret's current value to Cloudflare (after the secret changed). */
  @action("update-password")
  updatePassword(): void {
    if (leaveAdopted(this.state.existing, `Hyperdrive config ${this.state.name ?? this.definition.name}`, "update")) return;
    if (!this.state.id) throw new Error("No Hyperdrive config yet");
    this.call("PATCH", this.configPath(this.accountId()), { origin: this.origin() });
    cli.output(`Sent the password from secret ${this.definition.password_secret} to Hyperdrive config ${this.state.name ?? this.definition.name}`);
  }

  @action("get-cost-estimate")
  getCostEstimate(): void {
    cli.output("Cloudflare Hyperdrive config cost estimate");
    cli.output(`  Config:     ${this.state.name ?? this.definition.name}${this.state.existing ? " - not made by this entity" : ""}`);
    cli.output("  Total:      $0.00 per month");
    cli.output(
      "Notes: Hyperdrive is included in the Workers Free and Paid plans at no extra charge " +
        "(https://developers.cloudflare.com/hyperdrive/platform/pricing/; Free is limited to 100,000 queries a day). " +
        "The database it connects to, and the Workers plan itself, are billed separately."
    );
  }

  @action("costs")
  costs(): void {
    // Included in every Workers plan: nothing billed per config.
    cli.output(JSON.stringify({ type: "cloudflare-hyperdrive-config", costs: { month: { amount: "0.00", currency: "USD" } } }));
  }

  /** The config with this name, if there is one. */
  private findConfig(account: string, name: string): HyperdriveConfig | undefined {
    return this.list<HyperdriveConfig>(`/accounts/${account}/hyperdrive/configs`).find((c) => c.name === name);
  }

  /** The database password, from the secret the definition names. */
  private password(): string {
    const ref = this.definition.password_secret;
    if (!ref) throw new Error("Give password_secret: the Monk secret holding the database password");
    let value: string | undefined;
    try {
      value = secret.get(ref);
    } catch {
      value = undefined;
    }
    if (!value) throw new Error(`Missing database password in secret ${ref} (is it in the instance's permitted-secrets?)`);
    return value;
  }

  private scheme(): string {
    return this.definition.origin_scheme || "postgres";
  }

  private port(): number {
    if (typeof this.definition.origin_port === "number") return this.definition.origin_port;
    return this.scheme() === "mysql" ? 3306 : 5432;
  }

  /** The origin as the definition says, with the password. */
  private origin(): Origin {
    const d = this.definition;
    return {
      host: d.origin_host,
      port: this.port(),
      database: d.origin_database,
      user: d.origin_user,
      scheme: this.scheme(),
      password: this.password(),
    };
  }

  /** The caching settings the definition sets (the rest are left to Cloudflare). */
  private caching(): Caching | undefined {
    const d = this.definition;
    const c: Caching = {};
    if (typeof d.caching_disabled === "boolean") c.disabled = d.caching_disabled;
    if (typeof d.caching_max_age === "number") c.max_age = d.caching_max_age;
    if (typeof d.caching_stale_while_revalidate === "number") c.stale_while_revalidate = d.caching_stale_while_revalidate;
    return Object.keys(c).length ? c : undefined;
  }

  private payload(): Record<string, unknown> {
    const body: Record<string, unknown> = { name: this.definition.name, origin: this.origin() };
    const caching = this.caching();
    if (caching) body.caching = caching;
    if (typeof this.definition.origin_connection_limit === "number") body.origin_connection_limit = this.definition.origin_connection_limit;
    return body;
  }

  /** What differs between the config and the definition, as a PATCH body. */
  private changes(current: HyperdriveConfig): Record<string, unknown> {
    const d = this.definition;
    const patch: Record<string, unknown> = {};
    if (current.name !== d.name) patch.name = d.name;
    const o = current.origin ?? {};
    if (o.host !== d.origin_host || o.port !== this.port() || o.database !== d.origin_database || o.user !== d.origin_user || (o.scheme ?? "postgres") !== this.scheme()) {
      // Cloudflare takes the origin whole, password included.
      patch.origin = this.origin();
    }
    const want = this.caching();
    if (want) {
      const have = current.caching ?? {};
      const differs =
        (want.disabled !== undefined && (have.disabled ?? false) !== want.disabled) ||
        (want.max_age !== undefined && have.max_age !== want.max_age) ||
        (want.stale_while_revalidate !== undefined && have.stale_while_revalidate !== want.stale_while_revalidate);
      if (differs) patch.caching = want;
    }
    if (typeof d.origin_connection_limit === "number" && current.origin_connection_limit !== d.origin_connection_limit) {
      patch.origin_connection_limit = d.origin_connection_limit;
    }
    return patch;
  }

  private configPath(account: string): string {
    return `/accounts/${account}/hyperdrive/configs/${this.state.id}`;
  }

  private record(cfg: HyperdriveConfig): void {
    this.state.id = cfg.id;
    this.state.name = cfg.name;
    this.state.origin_host = cfg.origin?.host;
    this.state.origin_port = cfg.origin?.port;
    this.state.origin_database = cfg.origin?.database;
    this.state.origin_user = cfg.origin?.user;
  }
}
