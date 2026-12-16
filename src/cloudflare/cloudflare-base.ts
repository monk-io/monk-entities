// Requests to the Cloudflare API for Cloudflare entities, through an API
// token held in a Monk secret: errors carry what monkec-ts/resilience reads,
// safe requests are retried, the {success, errors, result} envelope is
// unwrapped, lists are paged, and an entity's account and zone are resolved
// the same way everywhere.
import { MonkEntity } from "monkec/base";
import { HttpClient } from "monkec/http-client";
import { retry, isRetryable, httpFailure, deleteIfExists } from "monkec-ts/resilience";
import secret from "secret";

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
// 81044: DNS record not found; 1551: custom hostname not found.
const NOT_FOUND_CODES = new Set([7003, 10006, 10007, 81044, 1551]);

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

  // LEGACY (removed once every entity is converted): the old base's API.
  /** @deprecated use call() */
  protected request<T = any>(method: Method, path: string, body?: any, headers?: Record<string, string>): T {
    return this.envelope<any>(method, path, body, { headers }) as unknown as T;
  }
  /** @deprecated use findZone() */
  protected findZoneByName(name: string): { id: string; status?: string } | null {
    return this.findZone(name) ?? null;
  }
  /** @deprecated use fullName() */
  protected canonicalizeHostname(raw: string, zoneName?: string): string {
    return this.fullName(raw, zoneName);
  }

  /** A record or hostname name as Cloudflare stores it: "@" and bare labels made full. */
  protected fullName(raw: string, zoneName?: string): string {
    if (raw === "@" && zoneName) return zoneName;
    if (zoneName && !raw.endsWith(zoneName) && !raw.endsWith(".")) return `${raw}.${zoneName}`;
    return raw.replace(/\.$/, "");
  }
}

function describeErrors(errors?: Array<{ code?: number; message?: string }>): string {
  if (!errors?.length) return "no error detail";
  return errors.map((e) => `${e.code ?? "?"} ${e.message ?? ""}`.trim()).join("; ");
}
