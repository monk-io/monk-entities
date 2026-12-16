import { action, type Args } from "monkec/base";
import { ensureOwned, leaveAdopted } from "monkec-ts/resilience";
import cli from "cli";
import { CloudflareEntity, type CloudflareEntityDefinition, type CloudflareEntityState } from "./cloudflare-base.ts";

// ownership: state-only, a D1 database has only a name, an ID and settings (no tags, metadata or description to carry a marker)

/**
 * Cloudflare D1 database
 * @see https://developers.cloudflare.com/api/resources/d1/subresources/database/
 */
export interface CloudflareD1DatabaseDefinition extends CloudflareEntityDefinition {
  /** @description Database name, unique in the account. D1 can't rename a database: changing it is refused */
  name: string;
  /** @description Where to place the primary: wnam, enam, weur, eeur, apac or oc (set at creation only) */
  primary_location_hint?: string;
  /** @description Keep the data in a jurisdiction: eu or fedramp (set at creation only) */
  jurisdiction?: string;
  /** @description Read replication: auto (replicas near readers) or disabled */
  read_replication?: string;
}

export interface CloudflareD1DatabaseState extends CloudflareEntityState {
  /** @description Database ID (UUID; what a Worker's D1 binding takes as database_id) */
  id?: string;
  /** @description Database name */
  name?: string;
  /** @description D1 storage version (production for the current backend) */
  version?: string;
  /** @description Size of the database in bytes, when last read */
  file_size?: number;
  /** @description Number of tables, when last read */
  num_tables?: number;
  /** @description Region the primary runs in */
  running_in_region?: string;
}

interface D1Database {
  uuid: string;
  name: string;
  created_at?: string;
  version?: string;
  num_tables?: number;
  file_size?: number;
  running_in_region?: string;
  jurisdiction?: string | null;
  read_replication?: { mode?: string };
}

interface QueryResult {
  results?: Array<Record<string, unknown>>;
  success?: boolean;
  meta?: { duration?: number; changes?: number; rows_read?: number; rows_written?: number; last_row_id?: number };
}

// Workers Paid rates, https://developers.cloudflare.com/d1/platform/pricing/
// (checked 2026-12). Each account also gets 25 billion rows read, 50
// million rows written and 5 GB stored a month included; that allowance is
// shared by every database, so it isn't taken off one database's figure.
const PRICE = {
  rowsReadPerMillion: 0.001,
  rowsWrittenPerMillion: 1.0,
  storagePerGBMonth: 0.75,
};
const GB = 1e9;

interface D1Usage {
  rowsRead: number;
  rowsWritten: number;
  bytes: number;
}

/**
 * @description Cloudflare D1 database.
 * Creates a D1 (serverless SQLite) database with the definition's name and
 * placement, keeps its read replication setting, and deletes it, with its
 * data, when the entity is deleted.
 *
 * A database with the same name that this entity didn't make is refused
 * unless `adopt: true`; an adopted database is never changed or deleted.
 * D1 databases carry no tags, so Monk knows its own by the ID it recorded.
 * The `query` action runs the SQL it is given on adopted databases too: it
 * does only what the person running it asked.
 *
 * ## Secrets
 * - Reads: `secret_ref` (default `cloudflare-api-token`) — needs D1:Edit,
 *   and Account Analytics:Read for the cost actions
 * - Reads: `cloudflare-account-id` when `account_id` is left out (optional)
 *
 * ## State Fields for Composition
 * - `state.id` - Database ID (UUID)
 * - `state.name` - Database name
 *
 * ## Binding it to a Worker
 * A Worker binds D1 with `[[d1_databases]] binding, database_name,
 * database_id` in wrangler.toml. `cloudflare/wrangler-deploy`'s
 * `bindings-json` has no D1 entry yet (it writes vars, r2, kv, queues and
 * durable_objects only), so bind it in a wrangler.toml the bundle carries,
 * or extend the runnable with
 * `{"d1": [{"name": "DB", "database_name": "<state.name>", "database_id": "<state.id>"}]}`.
 *
 * ## Composing with Other Entities
 * Works with:
 * - `cloudflare/wrangler-deploy` - Workers that use the database
 */
export class CloudflareD1Database extends CloudflareEntity<CloudflareD1DatabaseDefinition, CloudflareD1DatabaseState> {
  static readonly readiness = { period: 5, initialDelay: 1, attempts: 20 };

  override create(): void {
    const account = this.accountId();
    const d = this.definition;
    const body: Record<string, unknown> = { name: d.name };
    if (d.primary_location_hint) body.primary_location_hint = d.primary_location_hint;
    if (d.jurisdiction) body.jurisdiction = d.jurisdiction;
    const { resource, existing } = ensureOwned<D1Database>({
      find: () => this.findDatabase(account, d.name),
      create: () => this.call<D1Database>("POST", `/accounts/${account}/d1/database`, body, { once: true }),
      owner: this.path,
      adopt: d.adopt,
      ownedBefore: !!this.state.id && !this.state.existing,
      what: `D1 database ${d.name}`,
    });
    this.state.existing = existing;
    this.record(resource);
    if (!existing && d.read_replication) {
      // A step that fails keeps none of its state, and D1 databases carry no
      // owner marker: failing here would make the next run take the database
      // just made for someone else's. Report it; update() applies it again.
      try {
        this.converge(account, resource);
      } catch (err) {
        cli.output(`Read replication not set yet (applied on the next update): ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  override update(): void {
    if (leaveAdopted(this.state.existing, `D1 database ${this.state.name ?? this.definition.name}`, "update")) return;
    const account = this.accountId();
    const current = this.state.id ? this.getOrUndefined<D1Database>(this.dbPath(account)) : undefined;
    if (!current) {
      // Gone (deleted outside Monk): make it again, empty.
      this.state.id = undefined;
      this.create();
      return;
    }
    if (current.name !== this.definition.name) {
      throw new Error(
        `D1 database ${current.name} can't be renamed to ${this.definition.name}: D1 has no rename. ` +
          `Put the name back, or make a new entity for a new database.`
      );
    }
    this.converge(account, current);
  }

  override delete(): void {
    const name = this.state.name ?? this.definition.name;
    if (leaveAdopted(this.state.existing, `D1 database ${name}`, "delete")) return;
    if (!this.state.id) {
      cli.output("D1 database was never created; nothing to delete");
      return;
    }
    if (this.remove(this.dbPath(this.accountId()))) {
      cli.output(`Deleted D1 database ${name}`);
    } else {
      cli.output(`D1 database ${name} was already gone`);
    }
    this.state.id = undefined;
  }

  override checkReadiness(): boolean {
    if (!this.state.id) return false;
    const db = this.getOrUndefined<D1Database>(this.dbPath(this.accountId()));
    if (!db) return false;
    this.record(db);
    return true;
  }

  @action("get-info")
  getInfo(): void {
    if (!this.state.id) {
      cli.output("No D1 database yet");
      return;
    }
    const db = this.getOrUndefined<D1Database>(this.dbPath(this.accountId()));
    if (db) this.record(db);
    cli.output(JSON.stringify(db ?? { missing: true }, null, 2));
  }

  /**
   * Runs SQL and prints what it returns: args sql, and optionally params
   * (a JSON array bound to ? placeholders). Several statements separated
   * by ";" run in order.
   */
  @action("query")
  query(args?: Args): void {
    if (!this.state.id) throw new Error("No D1 database yet");
    const sql = args?.sql;
    if (!sql) throw new Error("Give sql=...");
    const body: Record<string, unknown> = { sql };
    if (args?.params) {
      let params: unknown;
      try {
        params = JSON.parse(args.params);
      } catch {
        throw new Error("params must be a JSON array, e.g. params='[1, \"a\"]'");
      }
      if (!Array.isArray(params)) throw new Error("params must be a JSON array, e.g. params='[1, \"a\"]'");
      body.params = params;
    }
    // SQL may write: sent once, never retried.
    const results = this.call<QueryResult[]>("POST", `${this.dbPath(this.accountId())}/query`, body, { once: true }) ?? [];
    results.forEach((r, i) => {
      const m = r.meta ?? {};
      if (results.length > 1) cli.output(`Statement ${i + 1}:`);
      cli.output(JSON.stringify(r.results ?? [], null, 2));
      cli.output(`(${(r.results ?? []).length} row(s); ${m.rows_read ?? 0} read, ${m.rows_written ?? 0} written, ${m.changes ?? 0} changed, ${m.duration ?? 0} ms)`);
    });
  }

  @action("get-cost-estimate")
  getCostEstimate(): void {
    cli.output("Cloudflare D1 database cost estimate");
    cli.output(`  Database:   ${this.state.name ?? this.definition.name}${this.state.existing ? " - not made by this entity, so not counted" : ""}`);
    if (!this.state.id) {
      cli.output("  No database yet: $0.00 per month");
      return;
    }
    let u: D1Usage;
    try {
      u = this.usage();
    } catch (err) {
      // The analytics query is a POST: reporting the failure instead of failing keeps it from being sent again.
      cli.output(`  Usage unavailable: ${err instanceof Error ? err.message : String(err)}`);
      cli.output(`  Rates: rows read $${PRICE.rowsReadPerMillion}/M, rows written $${PRICE.rowsWrittenPerMillion}/M, storage $${PRICE.storagePerGBMonth}/GB-month`);
      return;
    }
    const c = cost(u);
    cli.output(`  Last 30 days: ${u.rowsRead} rows read, ${u.rowsWritten} rows written`);
    cli.output(`  Stored:     ${(u.bytes / GB).toFixed(6)} GB`);
    cli.output(`  Rows read:  $${c.read.toFixed(4)} ($${PRICE.rowsReadPerMillion} per million)`);
    cli.output(`  Rows written: $${c.written.toFixed(4)} ($${PRICE.rowsWrittenPerMillion} per million)`);
    cli.output(`  Storage:    $${c.storage.toFixed(4)} ($${PRICE.storagePerGBMonth} per GB-month)`);
    cli.output(`  Total:      $${c.total.toFixed(2)} per month`);
    cli.output(
      "Notes: Workers Paid rates; rows are the last 30 days from Cloudflare's analytics, storage the database's size now. " +
        "The account's monthly allowance (25 billion rows read, 50 million rows written, 5 GB) is shared by all databases and not taken off here, " +
        "so most small databases cost nothing in practice. On the Workers Free plan D1 is free within its daily limits."
    );
  }

  @action("costs")
  costs(): void {
    let amount = 0;
    let error: string | undefined;
    if (this.state.id && !this.state.existing) {
      try {
        amount = cost(this.usage()).total;
      } catch (err) {
        error = err instanceof Error ? err.message : String(err);
      }
    }
    const month: Record<string, string> = { amount: amount.toFixed(2), currency: "USD" };
    if (error) month.error = error;
    cli.output(JSON.stringify({ type: "cloudflare-d1-database", costs: { month } }));
  }

  /** The database with this name, if there is one. D1's list pages without total_pages, so page until a short page. */
  private findDatabase(account: string, name: string): D1Database | undefined {
    const perPage = 100;
    for (let page = 1; page <= 100; page++) {
      const env = this.envelope<D1Database[]>("GET", `/accounts/${account}/d1/database`, undefined, {
        query: { name, page, per_page: perPage },
      });
      const items = env.result ?? [];
      const found = items.find((db) => db.name === name);
      if (found) return found;
      const total = env.result_info?.total_count;
      if (items.length < perPage || (total !== undefined && page * perPage >= total)) return undefined;
    }
    return undefined;
  }

  /** Puts the definition's read replication mode on one of our databases, if it differs. */
  private converge(account: string, current: D1Database): void {
    const want = this.definition.read_replication;
    if (want && (current.read_replication?.mode ?? "disabled") !== want) {
      // Setting a mode again changes nothing, so a retry is safe.
      const updated = this.call<D1Database>("PATCH", this.dbPath(account), { read_replication: { mode: want } });
      cli.output(`Set read replication of D1 database ${current.name} to ${want}`);
      this.record({ ...current, ...(updated ?? {}), read_replication: { mode: want } });
      return;
    }
    this.record(current);
  }

  /** The last 30 days' rows read and written, from the GraphQL analytics API, and the size now. */
  private usage(): D1Usage {
    const to = new Date();
    const from = new Date(to.getTime() - 30 * 86400 * 1000);
    const data = this.graphql(D1_USAGE, { account: this.accountId(), id: this.state.id, from: day(from), to: day(to) });
    const sum = data?.viewer?.accounts?.[0]?.d1?.[0]?.sum ?? {};
    const db = this.getOrUndefined<D1Database>(this.dbPath(this.accountId()));
    if (db) this.record(db);
    return {
      rowsRead: Number(sum.rowsRead ?? 0),
      rowsWritten: Number(sum.rowsWritten ?? 0),
      bytes: Number(db?.file_size ?? this.state.file_size ?? 0),
    };
  }

  /** A query to Cloudflare's GraphQL analytics API; its answer's data. */
  private graphql(query: string, variables: Record<string, unknown>): any {
    // Not the REST envelope: {data, errors}. Sent once: the cost actions
    // report a failure instead of retrying (retry notes would garble costs' JSON).
    const res = this.envelope<unknown>("POST", "/graphql", { query, variables }, { once: true }) as any;
    if (Array.isArray(res?.errors) && res.errors.length) {
      throw new Error(`Cloudflare analytics: ${res.errors.map((e: any) => e?.message ?? "error").join("; ")}`);
    }
    return res?.data;
  }

  private dbPath(account: string): string {
    return `/accounts/${account}/d1/database/${this.state.id}`;
  }

  private record(db: D1Database): void {
    this.state.id = db.uuid;
    this.state.name = db.name;
    if (db.version !== undefined) this.state.version = db.version;
    if (db.file_size !== undefined) this.state.file_size = db.file_size;
    if (db.num_tables !== undefined) this.state.num_tables = db.num_tables;
    if (db.running_in_region !== undefined) this.state.running_in_region = db.running_in_region;
  }
}

const D1_USAGE = `query($account: String!, $id: String!, $from: Date!, $to: Date!) {
  viewer { accounts(filter: {accountTag: $account}) {
    d1: d1AnalyticsAdaptiveGroups(limit: 1, filter: {databaseId: $id, date_geq: $from, date_leq: $to}) { sum { rowsRead rowsWritten } }
  } }
}`;

function cost(u: D1Usage) {
  const read = (u.rowsRead / 1e6) * PRICE.rowsReadPerMillion;
  const written = (u.rowsWritten / 1e6) * PRICE.rowsWrittenPerMillion;
  const storage = (u.bytes / GB) * PRICE.storagePerGBMonth;
  return { read, written, storage, total: read + written + storage };
}

function day(d: Date): string {
  return d.toISOString().slice(0, 10);
}
