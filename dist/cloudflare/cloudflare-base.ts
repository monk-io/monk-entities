// Requests to the Cloudflare API for Cloudflare entities, through an API
// token held in a Monk secret: errors carry what monkec-ts/resilience reads,
// safe requests are retried, the {success, errors, result} envelope is
// unwrapped, lists are paged, and an entity's account and zone are resolved
// the same way everywhere.
import { MonkEntity } from "monkec/base";
import { HttpClient } from "monkec/http-client";
import { retry, isRetryable, httpFailure, deleteIfExists, OWNER_TAG } from "monkec-ts/resilience";
import secret from "secret";
import cli from "cli";

export const API = "https://api.cloudflare.com/client/v4";

/** The secret holding the API token when the definition names none. */
export const DEFAULT_TOKEN_SECRET = "cloudflare-api-token";

/** The secret an account ID is read from when the definition gives none. */
export const ACCOUNT_SECRET = "cloudflare-account-id";

/**
 * Cloudflare shared definition
 */
export interface CloudflareEntityDefinition {
  /**
   * @description Secret holding the Cloudflare API token (default cloudflare-api-token)
   */
  secret_ref?: string;
  /**
   * @description Account ID; if left out, read from the cloudflare-account-id secret, or the token's only account
   */
  account_id?: string;
  /**
   * @description Use a resource someone else made, as it is: Monk never changes or deletes it
   */
  adopt?: boolean;
}

/**
 * Cloudflare shared state
 */
export interface CloudflareEntityState {
  /**
   * @description Someone else made it and the definition adopts it: Monk never changes or deletes it
   */
  existing?: boolean;
  /**
   * @description Account the resource lives in
   */
  account_id?: string;
}

/** The Cloudflare answer envelope. */
interface Envelope<T> {
  success?: boolean;
  errors?: Array<{ code?: number; message?: string }>;
  result?: T;
  result_info?: { page?: number; per_page?: number; total_pages?: number; count?: number; total_count?: number; cursor?: string };
}

type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export interface RequestOptions {
  /** Query parameters. */
  query?: Record<string, string | number | boolean | undefined>;
  /** Extra headers (e.g. a multipart Content-Type). */
  headers?: Record<string, string>;
  /** Don't retry this request, even when it would be safe to. */
  once?: boolean;
}

/** Whether a failed request means the resource isn't there (404, or Cloudflare's not-found codes). */
export function isNotFound(err: unknown): boolean {
  const f = httpFailure(err);
  if (!f) return false;
  if (f.status === 404 || f.status === 410) return true;
  // Some Cloudflare APIs answer 400 with a not-found code for an unknown ID.
  const codes = errorCodes(f.body);
  return codes.some((c) => NOT_FOUND_CODES.has(c));
}

// 7003: could not route to the given path (unknown zone/account ID);
// 10007: Workers script not found; 10006: R2 bucket not found;
// 81044: DNS record not found; 1551: custom hostname not found;
// 1609: container application not found.
const NOT_FOUND_CODES = new Set([7003, 10006, 10007, 81044, 1551, 1609]);

/** The owner marker a Worker script Monk makes carries, as a script tag: "monk.io/owner=<path>". */
export const SCRIPT_MARKER_PREFIX = `${OWNER_TAG}=`;

/** A Worker script as the account's script list shows it (it carries tags and dates). */
export interface WorkerScript {
  id: string;
  tags?: string[] | null;
  created_on?: string;
  modified_on?: string;
  etag?: string;
  handlers?: string[];
  /** Exported classes and their handlers: a Durable Object class has the handler "class". */
  named_handlers?: Array<{ name?: string; handlers?: string[] }> | null;
}

/** The owner a script's marker tag names, or undefined. */
export function scriptOwner(s: WorkerScript): string | undefined {
  const tag = (s.tags ?? []).find((t) => t.startsWith(SCRIPT_MARKER_PREFIX));
  return tag ? tag.slice(SCRIPT_MARKER_PREFIX.length) : undefined;
}

/** Workers Paid list prices (https://developers.cloudflare.com/workers/platform/pricing/, Standard usage model). */
export const PRICE_PER_MILLION_REQUESTS = 0.3;
export const PRICE_PER_MILLION_CPU_MS = 0.02;

/** What a Worker's usage costs at Workers Paid rates beyond the plan's allowance. */
export function workerUsageCost(u: { requests: number; cpuMs: number }): number {
  return (u.requests / 1e6) * PRICE_PER_MILLION_REQUESTS + (u.cpuMs / 1e6) * PRICE_PER_MILLION_CPU_MS;
}

/** Fixed, so a stub upload is the same request every time. */
const STUB_BOUNDARY = "----monk-worker-stub";

interface DurableObjectNamespace {
  id: string;
  name?: string;
  script?: string;
  class?: string;
  use_containers?: boolean;
}

interface ContainerApp {
  id: string;
  name: string;
  durable_objects?: { namespace_id?: string };
}

/** The Cloudflare error codes a failed request's body carries. */
export function errorCodes(body: unknown): number[] {
  let b: any = body;
  if (typeof b === "string") {
    try {
      b = JSON.parse(b);
    } catch {
      return [];
    }
  }
  const errors = Array.isArray(b?.errors) ? b.errors : [];
  return errors.map((e: any) => Number(e?.code)).filter((c: number) => !Number.isNaN(c));
}

export abstract class CloudflareEntity<
  D extends CloudflareEntityDefinition,
  S extends CloudflareEntityState
> extends MonkEntity<D, S> {
  protected http!: HttpClient;

  /** update() runs every time, so changes made outside Monk are put back too. */
  protected override isIdempotentUpdateEnabled(): boolean {
    return false;
  }

  protected override before(): void {
    const ref = this.definition.secret_ref || DEFAULT_TOKEN_SECRET;
    let token: string | undefined;
    try {
      token = secret.get(ref);
    } catch {
      token = undefined;
    }
    if (!token) {
      throw new Error(`Missing Cloudflare API token in secret ${ref}`);
    }
    this.http = new HttpClient({
      baseUrl: API,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      parseJson: true,
      stringifyJson: true,
      expectJson: true,
      timeout: 30000,
    });
  }

  /**
   * Sends one request and returns the envelope's result. GET, PUT and
   * DELETE are retried when that is safe (isRetryable); a POST or PATCH is
   * retried only when the API refused it outright (429, 503, 423).
   */
  protected call<T = any>(method: Method, path: string, body?: unknown, opts: RequestOptions = {}): T {
    return this.envelope<T>(method, path, body, opts).result as T;
  }

  /** Like call, but returns the whole envelope (result_info, etc.). */
  protected envelope<T = any>(method: Method, path: string, body?: unknown, opts: RequestOptions = {}): Envelope<T> {
    const query: Record<string, string> = {};
    for (const [k, v] of Object.entries(opts.query ?? {})) {
      if (v !== undefined) query[k] = String(v);
    }
    const send = (): Envelope<T> => {
      const res = this.http.request<Envelope<T>>(method, path, {
        body,
        headers: opts.headers,
        query: Object.keys(query).length ? query : undefined,
      });
      const data = (res.data ?? {}) as Envelope<T>;
      if (data.success === false) {
        // A 2xx that says it failed: report it as the status error it is.
        const err: any = new Error(`Cloudflare ${method} ${path} failed: ${describeErrors(data.errors)}`);
        err.name = "HttpError";
        err.kind = "status";
        err.status = 400;
        err.method = method;
        err.url = path;
        err.body = JSON.stringify(data);
        err.headers = res.headers || {};
        throw err;
      }
      return data;
    };
    if (opts.once) return send();
    return retry(send, {
      when: (e) => isRetryable(e, method),
      what: `Cloudflare ${method} ${path}`,
    });
  }

  /** GETs a resource; undefined when it isn't there (404 or a not-found code). */
  protected getOrUndefined<T = any>(path: string, opts: RequestOptions = {}): T | undefined {
    try {
      return this.call<T>("GET", path, undefined, opts);
    } catch (e) {
      if (isNotFound(e)) return undefined;
      throw e;
    }
  }

  /** DELETEs a resource; false when it was already gone (404/410 or a not-found code). */
  protected remove(path: string, opts: RequestOptions = {}): boolean {
    try {
      return deleteIfExists(() => {
        this.call("DELETE", path, undefined, opts);
      });
    } catch (e) {
      if (isNotFound(e)) return false;
      throw e;
    }
  }

  /**
   * Every item of a paged list: follows page/total_pages, or cursor where
   * the API pages by cursor (R2, KV).
   */
  protected list<T = any>(path: string, query: Record<string, string | number | boolean | undefined> = {}, perPage = 50): T[] {
    const out: T[] = [];
    let page = 1;
    let cursor: string | undefined;
    for (let guard = 0; guard < 200; guard++) {
      const env = this.envelope<any>("GET", path, undefined, {
        query: { ...query, per_page: perPage, ...(cursor ? { cursor } : { page }) },
      });
      const result = env.result;
      const items: T[] = Array.isArray(result) ? result : Array.isArray(result?.buckets) ? result.buckets : [];
      out.push(...items);
      const info = env.result_info;
      if (info?.cursor) {
        cursor = info.cursor;
        continue;
      }
      if (cursor) break;
      if (!info?.total_pages || page >= info.total_pages || items.length === 0) break;
      page++;
    }
    return out;
  }

  /**
   * The account the entity works in: the definition's account_id, the one
   * state recorded, the cloudflare-account-id secret, or the token's only
   * account. Recorded in state.account_id.
   */
  protected accountId(): string {
    if (this.definition.account_id) {
      this.state.account_id = this.definition.account_id;
      return this.definition.account_id;
    }
    if (this.state.account_id) return this.state.account_id;
    let fromSecret: string | undefined;
    try {
      fromSecret = secret.get(ACCOUNT_SECRET);
    } catch {
      fromSecret = undefined;
    }
    if (fromSecret) {
      this.state.account_id = fromSecret.trim();
      return this.state.account_id;
    }
    const accounts = this.list<{ id: string; name: string }>("/accounts");
    if (accounts.length === 1) {
      this.state.account_id = accounts[0].id;
      return accounts[0].id;
    }
    if (accounts.length === 0) {
      throw new Error("The Cloudflare API token sees no account; give account_id, or a token with account access");
    }
    throw new Error(
      `The Cloudflare API token sees ${accounts.length} accounts; set account_id to one of: ` +
        accounts.map((a) => `${a.id} (${a.name})`).join(", ")
    );
  }

  /** The zone with this name, or undefined; errors other than not-found are thrown. */
  protected findZone(name: string): { id: string; name: string; status?: string } | undefined {
    const zones = this.list<{ id: string; name: string; status?: string }>("/zones", { name });
    return zones.find((z) => z.name === name);
  }

  /**
   * The zone ID from zone_id, or by looking zone_name up. Throws when
   * neither resolves: an entity can't work on a zone it can't find.
   */
  protected resolveZone(zoneId?: string, zoneName?: string): string {
    if (zoneId) return zoneId;
    if (!zoneName) throw new Error("Give zone_id or zone_name");
    const zone = this.findZone(zoneName);
    if (!zone) throw new Error(`No Cloudflare zone ${zoneName} that the API token can see`);
    return zone.id;
  }

  private zoneNames: Record<string, string> = {};

  /**
   * fullName, with the zone's name looked up from zoneId when only that is
   * given and raw is "@" or a bare label (Cloudflare stores full names).
   */
  protected qualifiedName(raw: string, zoneId?: string, zoneName?: string): string {
    if (!zoneName && zoneId && (raw === "@" || !raw.includes("."))) {
      zoneName = this.zoneNames[zoneId] ??= this.call<{ name: string }>("GET", `/zones/${zoneId}`).name;
    }
    return this.fullName(raw, zoneName);
  }

  /** A record or hostname name as Cloudflare stores it: "@" and bare labels made full. */
  protected fullName(raw: string, zoneName?: string): string {
    if (raw === "@" && zoneName) return zoneName;
    if (zoneName && !raw.endsWith(zoneName) && !raw.endsWith(".")) return `${raw}.${zoneName}`;
    return raw.replace(/\.$/, "");
  }

  /** The Worker script of this name, from the account's script list; undefined when there is none. */
  protected findScript(accountId: string, name: string): WorkerScript | undefined {
    return this.list<WorkerScript>(`/accounts/${accountId}/workers/scripts`).find((s) => s.id === name);
  }

  /** Adds this entity's owner marker to a script of its own that lacks it, keeping its other tags. */
  protected markScript(accountId: string, s: WorkerScript): void {
    if (scriptOwner(s) === this.path) return;
    const tags = (s.tags ?? []).filter((t) => !t.startsWith(SCRIPT_MARKER_PREFIX));
    tags.push(SCRIPT_MARKER_PREFIX + this.path);
    s.tags = this.call<string[]>("PUT", `/accounts/${accountId}/workers/scripts/${s.id}/tags`, tags);
  }

  /**
   * Uploads a minimal stub Worker carrying this entity's owner marker, so
   * the script exists as a resource (routes, queue consumers, cron triggers
   * and secrets can attach to it) before code is deployed. A later wrangler
   * deploy replaces the code and keeps the tags.
   *
   * Module syntax with fetch, queue and scheduled handlers: the API refuses
   * a queue consumer or cron trigger on a script without the handler. The
   * literal `export default` is split so esbuild doesn't strip it from the
   * string.
   */
  protected uploadScriptStub(accountId: string, name: string, compatibilityDate?: string): WorkerScript {
    const exp = "export" + " " + "default";
    const stub =
      `${exp} {\n` +
      `  async fetch() { return new Response("monk: pending wrangler-deploy", { status: 503 }); },\n` +
      `  async queue() { /* monk stub: drops messages until wrangler deploys real handler */ },\n` +
      `  async scheduled() { /* monk stub: no-op cron handler */ }\n` +
      `};\n`;
    const metadata = {
      main_module: "script.js",
      compatibility_date: compatibilityDate || "2025-04-01",
      tags: [SCRIPT_MARKER_PREFIX + this.path],
    };
    const body =
      `--${STUB_BOUNDARY}\r\n` +
      `Content-Disposition: form-data; name="metadata"\r\n` +
      `Content-Type: application/json\r\n\r\n` +
      `${JSON.stringify(metadata)}\r\n` +
      `--${STUB_BOUNDARY}\r\n` +
      `Content-Disposition: form-data; name="script.js"; filename="script.js"\r\n` +
      `Content-Type: application/javascript+module\r\n\r\n` +
      `${stub}\r\n` +
      `--${STUB_BOUNDARY}--\r\n`;
    // A PUT: sending it again uploads the same stub, so it may be retried.
    return this.call<WorkerScript>("PUT", `/accounts/${accountId}/workers/scripts/${name}`, body, {
      headers: { "Content-Type": `multipart/form-data; boundary=${STUB_BOUNDARY}` },
    });
  }

  /**
   * Deletes the container applications of a Worker script. Cloudflare keeps
   * them (running and billing) when the Worker is deleted, so a delete of a
   * script Monk owns removes them first. An application belongs to the
   * script when its durable_objects.namespace_id is one of the script's
   * Durable Object namespaces (both scheduling policies). script is the
   * script as the account's list shows it: one without Durable Object
   * classes has no containers, and nothing is looked up. Without it (the
   * script was deleted already, and its namespaces with it), nothing is
   * done unless leftovers: then applications named <script>-... whose
   * namespace no longer exists are taken as the script's, and a token
   * without Containers access is only reported. Returns how many were
   * deleted.
   */
  protected deleteScriptContainers(accountId: string, name: string, script: WorkerScript | undefined, leftovers = false): number {
    const scriptGone = !script;
    if (scriptGone && !leftovers) return 0;
    if (script && !(script.named_handlers ?? []).some((h) => (h.handlers ?? []).includes("class"))) return 0;
    const namespaces = this.list<DurableObjectNamespace>(`/accounts/${accountId}/workers/durable_objects/namespaces`);
    const own = new Set(namespaces.filter((n) => n.script === name).map((n) => n.id));
    if (!scriptGone && !namespaces.some((n) => n.script === name && n.use_containers)) return 0;
    let apps: ContainerApp[];
    try {
      const res = this.call<ContainerApp[]>("GET", `/accounts/${accountId}/containers/applications`);
      apps = Array.isArray(res) ? res : [];
    } catch (e) {
      const status = httpFailure(e)?.status;
      if (scriptGone && (status === 401 || status === 403)) {
        cli.output(`Could not look for container applications Worker ${name} left (the token has no Containers access); list them with npx wrangler containers list`);
        return 0;
      }
      throw e;
    }
    const known = new Set(namespaces.map((n) => n.id));
    const prefix = `${name.toLowerCase()}-`;
    const doomed = apps.filter((a) => {
      const ns = a.durable_objects?.namespace_id;
      if (ns && own.has(ns)) return true;
      return scriptGone && !!ns && !known.has(ns) && a.name.startsWith(prefix);
    });
    let n = 0;
    for (const a of doomed) {
      if (this.remove(`/accounts/${accountId}/containers/applications/${a.id}`)) {
        cli.output(`Deleted container application ${a.name} (${a.id}) of Worker ${name}`);
        n++;
      }
    }
    return n;
  }

  /** Requests and CPU time over the last 30 days, from the Workers analytics (GraphQL) API. */
  protected workerUsage(script: string): { requests: number; cpuMs: number } {
    const to = new Date();
    const from = new Date(to.getTime() - 30 * 24 * 3600 * 1000);
    const day = (d: Date) => d.toISOString().slice(0, 10);
    const query =
      "query($a:String!,$s:String!,$from:Date!,$to:Date!){viewer{accounts(filter:{accountTag:$a})" +
      "{workersInvocationsAdaptive(limit:1000,filter:{scriptName:$s,date_geq:$from,date_leq:$to}){sum{requests cpuTimeUs}}}}}";
    const body: any = this.envelope("POST", "/graphql", {
      query,
      variables: { a: this.accountId(), s: script, from: day(from), to: day(to) },
    });
    if (Array.isArray(body?.errors) && body.errors.length) {
      throw new Error(`Workers analytics: ${body.errors.map((e: any) => e?.message).join("; ")}`);
    }
    let requests = 0;
    let cpuUs = 0;
    for (const acc of body?.data?.viewer?.accounts ?? []) {
      for (const row of acc?.workersInvocationsAdaptive ?? []) {
        requests += Number(row?.sum?.requests ?? 0);
        cpuUs += Number(row?.sum?.cpuTimeUs ?? 0);
      }
    }
    return { requests, cpuMs: cpuUs / 1000 };
  }
}

function describeErrors(errors?: Array<{ code?: number; message?: string }>): string {
  if (!errors?.length) return "no error detail";
  return errors.map((e) => `${e.code ?? "?"} ${e.message ?? ""}`.trim()).join("; ");
}
