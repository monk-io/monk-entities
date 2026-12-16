import { action, type Args } from "monkec/base";
import { HttpClient } from "monkec/http-client";
import { ensureOwned, leaveAdopted, retry, isRetryable } from "monkec-ts/resilience";
import cli from "cli";
import secret from "secret";
import {
  API,
  DEFAULT_TOKEN_SECRET,
  CloudflareEntity,
  isNotFound,
  type CloudflareEntityDefinition,
  type CloudflareEntityState,
} from "./cloudflare-base.ts";

// ownership: state-only, a KV namespace has only an ID and a title (no tags, metadata or description to carry a marker)

/**
 * Cloudflare Workers KV namespace
 * @see https://developers.cloudflare.com/api/resources/kv/subresources/namespaces/
 */
export interface CloudflareKVNamespaceDefinition extends CloudflareEntityDefinition {
  /** @description Namespace title (Cloudflare's "title"), unique in the account; changing it renames the namespace */
  name: string;
}

export interface CloudflareKVNamespaceState extends CloudflareEntityState {
  /** @description Namespace ID (what a Worker's KV binding takes) */
  id?: string;
  /** @description Namespace title */
  name?: string;
}

interface KVNamespace {
  id: string;
  title: string;
  supports_url_encoding?: boolean;
}

// Workers Paid rates, https://developers.cloudflare.com/kv/platform/pricing/
// (checked 2026-12). Each account also gets 10M reads, 1M writes, 1M
// deletes, 1M lists and 1 GB stored a month included; that allowance is
// shared by every namespace, so it isn't taken off one namespace's figure.
const PRICE = {
  readsPerMillion: 0.5,
  writesPerMillion: 5.0,
  deletesPerMillion: 5.0,
  listsPerMillion: 5.0,
  storagePerGBMonth: 0.5,
};
const GB = 1e9;

interface KVUsage {
  reads: number;
  writes: number;
  deletes: number;
  lists: number;
  bytes: number;
  keys: number;
}

/**
 * @description Cloudflare Workers KV namespace.
 * Creates a KV namespace with the definition's title, renames it when the
 * title changes, and deletes it (with every key in it) when the entity is
 * deleted.
 *
 * A namespace with the same title that this entity didn't make is refused
 * unless `adopt: true`; an adopted namespace is never renamed or deleted.
 * KV namespaces carry no tags, so Monk knows its own by the ID it recorded.
 * The key actions (`put-key`, `delete-key`) run on adopted namespaces too:
 * they do only what the person running them asked.
 *
 * ## Secrets
 * - Reads: `secret_ref` (default `cloudflare-api-token`) — needs Workers KV Storage:Edit,
 *   and Account Analytics:Read for the cost actions
 * - Reads: `cloudflare-account-id` when `account_id` is left out (optional)
 *
 * ## State Fields for Composition
 * - `state.id` - Namespace ID
 * - `state.name` - Namespace title
 *
 * ## Binding it to a Worker
 * `cloudflare/wrangler-deploy` takes KV bindings in `bindings-json`:
 * `{"kv": [{"name": "CACHE", "namespace_id": "<state.id>"}]}`, with the ID
 * read from this entity through a connection, e.g. one named `cache`:
 * `connection-target("cache") entity-state get-member("id")`. See
 * example-kv-namespace.yaml.
 *
 * ## Composing with Other Entities
 * Works with:
 * - `cloudflare/wrangler-deploy` - Workers that bind the namespace
 */
export class CloudflareKVNamespace extends CloudflareEntity<CloudflareKVNamespaceDefinition, CloudflareKVNamespaceState> {
  static readonly readiness = { period: 5, initialDelay: 1, attempts: 20 };

  override create(): void {
    const account = this.accountId();
    const title = this.definition.name;
    const { resource, existing } = ensureOwned<KVNamespace>({
      find: () => this.findNamespace(account, title),
      create: () => this.call<KVNamespace>("POST", `/accounts/${account}/storage/kv/namespaces`, { title }, { once: true }),
      owner: this.path,
      adopt: this.definition.adopt,
      ownedBefore: !!this.state.id && !this.state.existing,
      what: `KV namespace ${title}`,
    });
    this.state.existing = existing;
    this.record(resource);
  }

  override update(): void {
    if (leaveAdopted(this.state.existing, `KV namespace ${this.state.name ?? this.definition.name}`, "update")) return;
    const account = this.accountId();
    const current = this.state.id ? this.getOrUndefined<KVNamespace>(this.nsPath(account)) : undefined;
    if (!current) {
      // Gone (deleted outside Monk): make it again.
      this.state.id = undefined;
      this.create();
      return;
    }
    const title = this.definition.name;
    if (current.title !== title) {
      this.call("PUT", this.nsPath(account), { title });
      cli.output(`Renamed KV namespace ${current.title} to ${title}`);
      current.title = title;
    }
    this.record(current);
  }

  override delete(): void {
    const title = this.state.name ?? this.definition.name;
    if (leaveAdopted(this.state.existing, `KV namespace ${title}`, "delete")) return;
    if (!this.state.id) {
      cli.output("KV namespace was never created; nothing to delete");
      return;
    }
    if (this.remove(this.nsPath(this.accountId()))) {
      cli.output(`Deleted KV namespace ${title}`);
    } else {
      cli.output(`KV namespace ${title} was already gone`);
    }
    this.state.id = undefined;
  }

  override checkReadiness(): boolean {
    if (!this.state.id) return false;
    return !!this.getOrUndefined<KVNamespace>(this.nsPath(this.accountId()));
  }

  @action("get-info")
  getInfo(): void {
    if (!this.state.id) {
      cli.output("No KV namespace yet");
      return;
    }
    const ns = this.getOrUndefined<KVNamespace>(this.nsPath(this.accountId()));
    cli.output(JSON.stringify(ns ?? { missing: true }, null, 2));
  }

  /** Lists keys: args prefix (optional), limit (default 100, at most 1000). */
  @action("list-keys")
  listKeys(args?: Args): void {
    const id = this.requireId();
    const limit = Math.min(1000, Math.max(10, Number(args?.limit ?? 100) || 100));
    const env = this.envelope<Array<{ name: string; expiration?: number }>>("GET", `${this.nsPath(this.accountId())}/keys`, undefined, {
      query: { prefix: args?.prefix || undefined, limit },
    });
    const keys = env.result ?? [];
    cli.output(`${keys.length} key(s) in KV namespace ${this.state.name ?? id}${args?.prefix ? ` with prefix ${args.prefix}` : ""}`);
    for (const k of keys) cli.output(`  ${k.name}${k.expiration ? `  expires ${new Date(k.expiration * 1000).toISOString()}` : ""}`);
    if (env.result_info?.cursor) cli.output("(more keys; raise limit or narrow prefix)");
  }

  /** Prints one key's value: args key. */
  @action("get-key")
  getKey(args?: Args): void {
    this.requireId();
    const key = requireArg(args, "key");
    const value = this.readValue(`${this.nsPath(this.accountId())}/values/${encodeURIComponent(key)}`);
    cli.output(value === undefined ? `No key ${key}` : value);
  }

  /** Writes one key: args key, value, and optionally ttl (seconds, at least 60). */
  @action("put-key")
  putKey(args?: Args): void {
    this.requireId();
    const key = requireArg(args, "key");
    const value = args?.value ?? "";
    const pair: Record<string, unknown> = { key, value };
    if (args?.ttl) pair.expiration_ttl = Number(args.ttl);
    // PUT with the same pair again changes nothing, so a retry is safe.
    this.call("PUT", `${this.nsPath(this.accountId())}/bulk`, [pair]);
    cli.output(`Wrote key ${key}`);
  }

  /** Deletes one key: args key. */
  @action("delete-key")
  deleteKey(args?: Args): void {
    this.requireId();
    const key = requireArg(args, "key");
    this.remove(`${this.nsPath(this.accountId())}/values/${encodeURIComponent(key)}`);
    cli.output(`Deleted key ${key}`);
  }

  @action("get-cost-estimate")
  getCostEstimate(): void {
    cli.output("Cloudflare Workers KV namespace cost estimate");
    cli.output(`  Namespace:  ${this.state.name ?? this.definition.name}${this.state.existing ? " - not made by this entity, so not counted" : ""}`);
    if (!this.state.id) {
      cli.output("  No namespace yet: $0.00 per month");
      return;
    }
    let u: KVUsage;
    try {
      u = this.usage();
    } catch (err) {
      // The analytics query is a POST: reporting the failure instead of failing keeps it from being sent again.
      cli.output(`  Usage unavailable: ${err instanceof Error ? err.message : String(err)}`);
      cli.output(`  Rates: reads $${PRICE.readsPerMillion}/M, writes, deletes and lists $${PRICE.writesPerMillion}/M, storage $${PRICE.storagePerGBMonth}/GB-month`);
      return;
    }
    const c = cost(u);
    cli.output(`  Last 30 days: ${u.reads} reads, ${u.writes} writes, ${u.deletes} deletes, ${u.lists} lists`);
    cli.output(`  Stored:     ${u.keys} keys, ${(u.bytes / GB).toFixed(6)} GB`);
    cli.output(`  Reads:      $${c.reads.toFixed(4)} ($${PRICE.readsPerMillion} per million)`);
    cli.output(`  Writes:     $${c.writes.toFixed(4)} ($${PRICE.writesPerMillion} per million)`);
    cli.output(`  Deletes:    $${c.deletes.toFixed(4)} ($${PRICE.deletesPerMillion} per million)`);
    cli.output(`  Lists:      $${c.lists.toFixed(4)} ($${PRICE.listsPerMillion} per million)`);
    cli.output(`  Storage:    $${c.storage.toFixed(4)} ($${PRICE.storagePerGBMonth} per GB-month)`);
    cli.output(`  Total:      $${c.total.toFixed(2)} per month`);
    cli.output(
      "Notes: Workers Paid rates; usage is the last 30 days from Cloudflare's analytics. " +
        "The account's monthly allowance (10M reads, 1M writes, deletes and lists, 1 GB) is shared by all namespaces and not taken off here, " +
        "so most small namespaces cost nothing in practice. On the Workers Free plan KV is free within its daily limits."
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
    cli.output(JSON.stringify({ type: "cloudflare-kv-namespace", costs: { month } }));
  }

  /** The namespace with this title, if there is one. */
  private findNamespace(account: string, title: string): KVNamespace | undefined {
    return this.list<KVNamespace>(`/accounts/${account}/storage/kv/namespaces`, {}, 100).find((n) => n.title === title);
  }

  /** The last 30 days' operations and the latest stored size, from the GraphQL analytics API. */
  private usage(): KVUsage {
    const to = new Date();
    const from = new Date(to.getTime() - 30 * 86400 * 1000);
    const data = this.graphql(KV_USAGE, { account: this.accountId(), id: this.state.id, from: day(from), to: day(to) });
    const acc = data?.viewer?.accounts?.[0] ?? {};
    const u: KVUsage = { reads: 0, writes: 0, deletes: 0, lists: 0, bytes: 0, keys: 0 };
    for (const g of acc.ops ?? []) {
      const n = Number(g?.sum?.requests ?? 0);
      const kind = String(g?.dimensions?.actionType ?? "");
      if (kind === "read") u.reads += n;
      else if (kind === "write") u.writes += n;
      else if (kind === "delete") u.deletes += n;
      else if (kind === "list") u.lists += n;
    }
    const st = acc.storage?.[0]?.max;
    u.bytes = Number(st?.byteCount ?? 0);
    u.keys = Number(st?.keyCount ?? 0);
    return u;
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

  /**
   * A key's value, or undefined when there is no such key. The values
   * endpoint answers with the raw value, not the JSON envelope, so this
   * reads it with a client that doesn't expect JSON.
   */
  private readValue(path: string): string | undefined {
    const ref = this.definition.secret_ref || DEFAULT_TOKEN_SECRET;
    const raw = new HttpClient({
      baseUrl: API,
      headers: { Authorization: `Bearer ${secret.get(ref)}` },
      parseJson: false,
      stringifyJson: false,
      timeout: 30000,
    });
    try {
      return retry(() => raw.get<string>(path).raw, { when: (e) => isRetryable(e, "GET"), what: `Cloudflare GET ${path}` });
    } catch (e) {
      if (isNotFound(e)) return undefined;
      throw e;
    }
  }

  private requireId(): string {
    if (!this.state.id) throw new Error("No KV namespace yet");
    return this.state.id;
  }

  private nsPath(account: string): string {
    return `/accounts/${account}/storage/kv/namespaces/${this.state.id}`;
  }

  private record(ns: KVNamespace): void {
    this.state.id = ns.id;
    this.state.name = ns.title;
  }
}

const KV_USAGE = `query($account: String!, $id: String!, $from: Date!, $to: Date!) {
  viewer { accounts(filter: {accountTag: $account}) {
    ops: kvOperationsAdaptiveGroups(limit: 20, filter: {namespaceId: $id, date_geq: $from, date_leq: $to}) { sum { requests } dimensions { actionType } }
    storage: kvStorageAdaptiveGroups(limit: 1, filter: {namespaceId: $id, date_geq: $from, date_leq: $to}, orderBy: [date_DESC]) { max { byteCount keyCount } dimensions { date } }
  } }
}`;

function cost(u: KVUsage) {
  const reads = (u.reads / 1e6) * PRICE.readsPerMillion;
  const writes = (u.writes / 1e6) * PRICE.writesPerMillion;
  const deletes = (u.deletes / 1e6) * PRICE.deletesPerMillion;
  const lists = (u.lists / 1e6) * PRICE.listsPerMillion;
  const storage = (u.bytes / GB) * PRICE.storagePerGBMonth;
  return { reads, writes, deletes, lists, storage, total: reads + writes + deletes + lists + storage };
}

function day(d: Date): string {
  return d.toISOString().slice(0, 10);
}

function requireArg(args: Args | undefined, name: string): string {
  const v = args?.[name];
  if (!v) throw new Error(`Give ${name}=...`);
  return v;
}
