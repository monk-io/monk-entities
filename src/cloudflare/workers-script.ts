import { action } from "monkec/base";
import { ensureOwned, leaveAdopted, httpFailure, OWNER_TAG } from "monkec-ts/resilience";
import cli from "cli";
import {
  CloudflareEntity,
  errorCodes,
  type CloudflareEntityDefinition,
  type CloudflareEntityState,
} from "./cloudflare-base.ts";

// ownership: the script's tags carry "monk.io/owner=<path>" (set in the stub's upload metadata; a later wrangler deploy keeps them)

/**
 * Definition interface for a Cloudflare Worker script resource.
 * Reserves the Worker by name in the account. Code upload is owned
 * by the `cloudflare/wrangler-deploy` runnable, not this entity.
 * @see https://developers.cloudflare.com/api/resources/workers/subresources/scripts/methods/update/
 * @interface CloudflareWorkersScriptDefinition
 */
export interface CloudflareWorkersScriptDefinition extends CloudflareEntityDefinition {
  /** @description Worker script name; canonical identifier */
  name: string;
  /** @description Compatibility date of the initial stub (e.g. "2025-04-01") */
  compatibility_date?: string;
  /**
   * @description If false, delete() refuses to destroy the script (use the force-delete action). Defaults to true.
   * @default true
   */
  allow_destructive_delete?: boolean;
}

/**
 * State interface for a Cloudflare Worker script resource.
 * @interface CloudflareWorkersScriptState
 */
export interface CloudflareWorkersScriptState extends CloudflareEntityState {
  /** @description Worker name; canonical identifier (mirrors definition.name) */
  id?: string;
  /** @description workers.dev URL: https://{name}.{account-subdomain}.workers.dev (when the account has a workers.dev subdomain) */
  url?: string;
  /** @description ISO-8601 timestamp the script was created */
  created_on?: string;
  /** @description ISO-8601 timestamp of last modification */
  modified_on?: string;
  /** @description Worker's etag from the most recent read */
  etag?: string;
}

interface Script {
  id: string;
  tags?: string[] | null;
  created_on?: string;
  modified_on?: string;
  etag?: string;
  handlers?: string[];
}

/** Workers Paid list prices (https://developers.cloudflare.com/workers/platform/pricing/, Standard usage model). */
const PRICE_PER_MILLION_REQUESTS = 0.3;
const PRICE_PER_MILLION_CPU_MS = 0.02;

/** Fixed, so a stub upload is the same request every time. */
const BOUNDARY = "----monk-worker-stub";

const MARKER_PREFIX = `${OWNER_TAG}=`;

/**
 * @description Cloudflare Worker Script entity.
 * Reserves a Worker name as a Cloudflare resource: uploads a tiny stub so
 * the resource exists and other entities and runnables can depend on it.
 * Code is then deployed by the `cloudflare/wrangler-deploy` runnable, which
 * overwrites the stub; this entity never uploads over a script that exists.
 *
 * A script of that name someone else made is refused unless `adopt: true`;
 * an adopted script is never changed or deleted. Scripts Monk makes carry
 * the tag `monk.io/owner=<entity path>`.
 *
 * ## Secrets
 * - Reads: `secret_ref` (defaults to `cloudflare-api-token`) — needs
 *   `Workers Scripts: Edit` on the account (and Account Analytics: Read for usage in cost estimates).
 *
 * ## State Fields for Composition
 * - `state.id` — script name, pass to wrangler-deploy as `script-name`
 *   and to `workers-route`, `workers-cron-trigger`, `workers-custom-domain`
 *   and `workers-secret` as `script_name`/`service`.
 *
 * ## Delete posture
 * delete() destroys the script by default. Set `allow_destructive_delete: false`
 * to make delete refuse, and use the `force-delete` action for an explicit
 * one-shot removal. Adopted scripts are never deleted.
 *
 * ## Actions
 * - `get-info` — script metadata from Cloudflare
 * - `force-delete` — explicit destructive delete; refuses adopted scripts
 * - `get-cost-estimate` / `costs` — usage over the last 30 days at Workers Paid rates
 */
export class CloudflareWorkersScript extends CloudflareEntity<
  CloudflareWorkersScriptDefinition,
  CloudflareWorkersScriptState
> {
  static readonly readiness = { period: 5, initialDelay: 1, attempts: 6 };

  override create(): void {
    const accountId = this.accountId();
    const name = this.definition.name;
    const { resource, existing, created } = ensureOwned<Script>({
      find: () => this.findScript(accountId, name),
      create: () => this.uploadStub(accountId, name),
      ownerOf: (s) => ownerOf(s),
      owner: this.path,
      adopt: this.definition.adopt,
      ownedBefore: !!this.state.id && !this.state.existing,
      what: `Worker script ${name}`,
    });
    this.state.existing = existing;
    this.record(accountId, resource);
    if (created) cli.output(`Created Worker script ${name} (a stub; deploy code with cloudflare/wrangler-deploy)`);
    // One of ours found again (made before scripts carried a marker): mark it.
    if (!existing && !created) this.mark(accountId, resource);
  }

  override update(): void {
    const name = this.definition.name;
    if (leaveAdopted(this.state.existing, `Worker script ${name}`, "update")) return;
    const accountId = this.accountId();
    if (this.state.id && this.state.id !== name) {
      // Renamed: the new name gets its own stub; the old script is ours to remove.
      const old = this.state.id;
      this.state.id = undefined;
      this.create();
      this.destroy(accountId, old);
      return;
    }
    const current = this.findScript(accountId, name);
    if (!current) {
      // Gone (deleted outside Monk): reserve it again.
      this.state.id = undefined;
      this.create();
      return;
    }
    // Content belongs to wrangler-deploy: keep the marker and refresh metadata.
    this.mark(accountId, current);
    this.record(accountId, current);
  }

  override delete(): void {
    const name = this.state.id ?? this.definition.name;
    if (leaveAdopted(this.state.existing, `Worker script ${name}`, "delete")) return;
    if (!this.state.id) {
      cli.output("Worker script was never created; nothing to delete");
      return;
    }
    if (this.definition.allow_destructive_delete === false) {
      throw new Error(
        `Worker script ${name} delete is disabled. Remove allow_destructive_delete: false ` +
          `or run the force-delete action to remove it.`
      );
    }
    this.destroy(this.accountId(), name);
    this.state.id = undefined;
  }

  override checkReadiness(): boolean {
    if (!this.state.id) return false;
    return !!this.getOrUndefined(`/accounts/${this.accountId()}/workers/scripts/${this.state.id}/settings`);
  }

  @action("get-info")
  getInfo(): void {
    if (!this.state.id) {
      cli.output("No script yet");
      return;
    }
    const meta = this.findScript(this.accountId(), this.state.id);
    cli.output(JSON.stringify(meta ?? { missing: true }, null, 2));
  }

  @action("force-delete")
  forceDelete(): void {
    if (!this.state.id) {
      cli.output("No script to delete");
      return;
    }
    if (leaveAdopted(this.state.existing, `Worker script ${this.state.id}`, "delete")) return;
    this.destroy(this.accountId(), this.state.id);
    this.state.id = undefined;
  }

  @action("get-cost-estimate")
  getCostEstimate(): void {
    cli.output("Cloudflare Worker script cost estimate");
    cli.output(`  Script:   ${this.definition.name}${this.state.existing ? " - not made by this entity, counted as 0" : ""}`);
    let usage = { requests: 0, cpuMs: 0 };
    if (this.state.id && !this.state.existing) {
      // The analytics query is a POST: it isn't sent again here, and a failure is reported, not retried.
      try {
        usage = this.usage();
      } catch (err) {
        cli.output(`  Usage:    unavailable (${err instanceof Error ? err.message : String(err)}); counted as 0`);
      }
    }
    const cost = usageCost(usage);
    cli.output(`  Usage:    ${usage.requests} requests, ${Math.round(usage.cpuMs)} CPU ms in the last 30 days`);
    cli.output(`  Rates:    $${PRICE_PER_MILLION_REQUESTS} per million requests, $${PRICE_PER_MILLION_CPU_MS} per million CPU ms (Workers Paid)`);
    cli.output(`  Total:    $${cost.toFixed(2)} per month`);
    cli.output(
      "Notes: Workers bills per account, not per script. On the Free plan this costs nothing (up to 100,000 requests a day). " +
        "On Workers Paid the account pays $5 a month, which includes 10 million requests and 30 million CPU ms; " +
        "the total above is this script's usage at the rates beyond that allowance, so it is what the script adds once the allowance is used up."
    );
  }

  @action("costs")
  costs(): void {
    let amount = 0;
    let error: string | undefined;
    if (this.state.id && !this.state.existing) {
      try {
        amount = usageCost(this.usage());
      } catch (err) {
        error = err instanceof Error ? err.message : String(err);
      }
    }
    const month: Record<string, string> = { amount: amount.toFixed(2), currency: "USD" };
    if (error) month.error = error;
    cli.output(JSON.stringify({ type: "cloudflare-workers-script", costs: { month } }));
  }

  /** The script of this name, from the account's script list (it carries tags and dates). */
  private findScript(accountId: string, name: string): Script | undefined {
    return this.list<Script>(`/accounts/${accountId}/workers/scripts`).find((s) => s.id === name);
  }

  /** Adds the owner marker to one of our scripts that lacks it. */
  private mark(accountId: string, s: Script): void {
    if (ownerOf(s) === this.path) return;
    const tags = (s.tags ?? []).filter((t) => !t.startsWith(MARKER_PREFIX));
    tags.push(MARKER_PREFIX + this.path);
    s.tags = this.call<string[]>("PUT", `/accounts/${accountId}/workers/scripts/${s.id}/tags`, tags);
  }

  private destroy(accountId: string, name: string): void {
    try {
      if (this.remove(`/accounts/${accountId}/workers/scripts/${name}`)) {
        cli.output(`Deleted Worker script ${name}`);
      } else {
        cli.output(`Worker script ${name} was already gone`);
      }
    } catch (e) {
      if (httpFailure(e) && errorCodes(httpFailure(e)?.body).includes(10064)) {
        // Still a queue consumer; the consumer's delete usually runs alongside, and Monk retries this one.
        throw new Error(`Worker script ${name} is still a queue consumer; it is deleted once the consumer is gone`);
      }
      throw e;
    }
  }

  private record(accountId: string, s: Script): void {
    this.state.id = s.id;
    this.state.created_on = s.created_on ?? this.state.created_on;
    this.state.modified_on = s.modified_on ?? this.state.modified_on;
    this.state.etag = s.etag ?? this.state.etag;
    if (!this.state.url) this.state.url = this.workersDevUrl(accountId, s.id);
  }

  /** The script's workers.dev URL; undefined when the account has no workers.dev subdomain. */
  private workersDevUrl(accountId: string, name: string): string | undefined {
    const sub = this.getOrUndefined<{ subdomain?: string }>(`/accounts/${accountId}/workers/subdomain`);
    return sub?.subdomain ? `https://${name}.${sub.subdomain}.workers.dev` : undefined;
  }

  /** Requests and CPU time over the last 30 days, from the Workers analytics (GraphQL) API. */
  private usage(): { requests: number; cpuMs: number } {
    const to = new Date();
    const from = new Date(to.getTime() - 30 * 24 * 3600 * 1000);
    const day = (d: Date) => d.toISOString().slice(0, 10);
    const query =
      "query($a:String!,$s:String!,$from:Date!,$to:Date!){viewer{accounts(filter:{accountTag:$a})" +
      "{workersInvocationsAdaptive(limit:1000,filter:{scriptName:$s,date_geq:$from,date_leq:$to}){sum{requests cpuTimeUs}}}}}";
    const body: any = this.envelope("POST", "/graphql", {
      query,
      variables: { a: this.accountId(), s: this.state.id, from: day(from), to: day(to) },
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

  /**
   * Uploads a minimal stub Worker via the multipart script-upload endpoint.
   * This reserves the script name as a real Cloudflare resource so dependent
   * entities (routes, queue consumers, cron triggers) can wire to it.
   * The body is overwritten on the first `wrangler deploy`; the tags stay.
   *
   * Module syntax with `fetch`, `queue`, and `scheduled` handlers — the
   * Cloudflare API refuses to attach a queue consumer or cron trigger to
   * a script that doesn't export the corresponding handler. The literal
   * `export default` is split below to bypass esbuild's tree-shaker,
   * which strips it from compiled string literals.
   */
  private uploadStub(accountId: string, name: string): Script {
    const exp = "export" + " " + "default";
    const stub =
      `${exp} {\n` +
      `  async fetch() { return new Response("monk: pending wrangler-deploy", { status: 503 }); },\n` +
      `  async queue() { /* monk stub: drops messages until wrangler deploys real handler */ },\n` +
      `  async scheduled() { /* monk stub: no-op cron handler */ }\n` +
      `};\n`;
    const metadata = {
      main_module: "script.js",
      compatibility_date: this.definition.compatibility_date || "2025-04-01",
      tags: [MARKER_PREFIX + this.path],
    };
    const body =
      `--${BOUNDARY}\r\n` +
      `Content-Disposition: form-data; name="metadata"\r\n` +
      `Content-Type: application/json\r\n\r\n` +
      `${JSON.stringify(metadata)}\r\n` +
      `--${BOUNDARY}\r\n` +
      `Content-Disposition: form-data; name="script.js"; filename="script.js"\r\n` +
      `Content-Type: application/javascript+module\r\n\r\n` +
      `${stub}\r\n` +
      `--${BOUNDARY}--\r\n`;
    // A PUT: sending it again uploads the same stub, so it may be retried.
    return this.call<Script>("PUT", `/accounts/${accountId}/workers/scripts/${name}`, body, {
      headers: { "Content-Type": `multipart/form-data; boundary=${BOUNDARY}` },
    });
  }
}

function ownerOf(s: Script): string | undefined {
  const tag = (s.tags ?? []).find((t) => t.startsWith(MARKER_PREFIX));
  return tag ? tag.slice(MARKER_PREFIX.length) : undefined;
}

function usageCost(u: { requests: number; cpuMs: number }): number {
  return (u.requests / 1e6) * PRICE_PER_MILLION_REQUESTS + (u.cpuMs / 1e6) * PRICE_PER_MILLION_CPU_MS;
}
