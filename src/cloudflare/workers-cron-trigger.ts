import { action } from "monkec/base";
import { ensureOwned, leaveAdopted } from "monkec-ts/resilience";
import cli from "cli";
import {
  CloudflareEntity,
  isNotFound,
  type CloudflareEntityDefinition,
  type CloudflareEntityState,
} from "./cloudflare-base.ts";

// ownership: state-only, a script's schedules are a bare list of cron strings with nowhere to put a marker

/**
 * Definition interface for a Cloudflare Workers cron trigger.
 * Owns the whole cron list of a Worker script: applying this entity
 * replaces the script's `/schedules`.
 * @see https://developers.cloudflare.com/api/resources/workers/subresources/scripts/subresources/schedules/
 * @interface CloudflareWorkersCronTriggerDefinition
 */
export interface CloudflareWorkersCronTriggerDefinition extends CloudflareEntityDefinition {
  /** @description Worker script name whose cron list this entity owns */
  script_name: string;
  /**
   * @description List of cron expressions (standard 5-field UTC).
   * An empty list disables all crons on the script.
   */
  crons: string[];
}

/**
 * State interface for a Cloudflare Workers cron trigger.
 * @interface CloudflareWorkersCronTriggerState
 */
export interface CloudflareWorkersCronTriggerState extends CloudflareEntityState {
  /** @description Synthetic id: "{account_id}/{script_name}" */
  id?: string;
  /** @description Script whose schedules this entity set */
  script_name?: string;
  /** @description Most recently applied cron list */
  applied_crons?: string[];
}

interface Schedules {
  crons: string[];
}

/**
 * @description Cloudflare Workers Cron Trigger entity.
 * Manages the cron schedule list of a Worker script via `PUT /schedules`,
 * which replaces the whole list: this entity owns all of it.
 *
 * Someone else's schedule: a script whose schedule list is not empty when
 * this entity first applies it (set by wrangler.toml `[triggers]`, the
 * dashboard or another tool) is refused unless `adopt: true`, even if it
 * holds the same crons; an adopted list is never changed or cleared. A
 * script with no crons is free to take. The list can't carry a marker, so
 * the entity knows its own by its state.
 *
 * Delete clears the list (PUT []).
 *
 * ## Secrets
 * - Reads: `secret_ref` (defaults to `cloudflare-api-token`) — needs
 *   `Workers Scripts: Edit` on the account.
 *
 * ## Actions
 * - `get-schedules` — list current schedules from Cloudflare
 * - `apply` — re-apply the configured cron list (useful after a script swap)
 */
export class CloudflareWorkersCronTrigger extends CloudflareEntity<
  CloudflareWorkersCronTriggerDefinition,
  CloudflareWorkersCronTriggerState
> {
  static readonly readiness = { period: 5, initialDelay: 1, attempts: 6 };

  override create(): void {
    const accountId = this.accountId();
    const script = this.definition.script_name;
    const desired = this.desired();
    const { resource, existing } = ensureOwned<Schedules>({
      find: () => {
        const crons = this.getSchedules(accountId, script);
        return crons.length ? { crons } : undefined;
      },
      create: () => ({ crons: this.putSchedules(accountId, script, desired) }),
      owner: this.path,
      adopt: this.definition.adopt,
      ownedBefore: !!this.state.id && !this.state.existing && (this.state.script_name ?? script) === script,
      what: `cron schedule of Worker ${script}`,
    });
    this.state.existing = existing;
    this.state.id = `${accountId}/${script}`;
    this.state.script_name = script;
    this.state.applied_crons = resource.crons.slice();
    if (existing) return;
    if (!sameSet(resource.crons, desired)) {
      this.state.applied_crons = this.putSchedules(accountId, script, desired);
    }
    cli.output(`Cron schedule of Worker ${script}: [${desired.join(", ")}]`);
  }

  override update(): void {
    const script = this.definition.script_name;
    if (leaveAdopted(this.state.existing, `cron schedule of Worker ${script}`, "update")) return;
    const accountId = this.accountId();
    if (this.state.id && this.state.script_name && this.state.script_name !== script) {
      // Moved to another script: take that one's list, then clear ours on the old one.
      const old = this.state.script_name;
      this.state.id = undefined;
      this.create();
      this.clear(accountId, old);
      return;
    }
    if (!this.state.id) {
      this.create();
      return;
    }
    const current = this.getSchedules(accountId, script);
    const desired = this.desired();
    if (sameSet(current, desired)) {
      this.state.applied_crons = current;
      return;
    }
    this.state.applied_crons = this.putSchedules(accountId, script, desired);
    cli.output(`Set cron schedule of Worker ${script}: [${desired.join(", ")}]`);
  }

  override delete(): void {
    const script = this.state.script_name ?? this.definition.script_name;
    if (leaveAdopted(this.state.existing, `cron schedule of Worker ${script}`, "delete")) return;
    if (!this.state.id) {
      cli.output("Cron schedule was never applied; nothing to clear");
      return;
    }
    this.clear(this.accountId(), script);
    this.state.id = undefined;
    this.state.applied_crons = undefined;
  }

  override checkReadiness(): boolean {
    if (!this.state.id) return false;
    const current = this.getSchedules(this.accountId(), this.definition.script_name);
    return this.state.existing ? true : sameSet(current, this.desired());
  }

  @action("get-schedules")
  getSchedulesAction(): void {
    const schedules = this.getSchedules(this.accountId(), this.definition.script_name);
    cli.output(JSON.stringify(schedules, null, 2));
  }

  @action("apply")
  apply(): void {
    const script = this.definition.script_name;
    if (leaveAdopted(this.state.existing, `cron schedule of Worker ${script}`, "update")) return;
    this.state.applied_crons = this.putSchedules(this.accountId(), script, this.desired());
    cli.output(`Re-applied cron schedule on ${script}`);
  }

  private desired(): string[] {
    return ((this.definition.crons as string[] | undefined) ?? []).slice();
  }

  /** Clears the list on a script; a script that's gone has no schedule left to clear. */
  private clear(accountId: string, script: string): void {
    try {
      this.putSchedules(accountId, script, []);
      cli.output(`Cleared cron schedule on ${script}`);
    } catch (e) {
      if (!isNotFound(e)) throw e;
      cli.output(`Worker ${script} is gone; no cron schedule to clear`);
    }
  }

  private getSchedules(accountId: string, script: string): string[] {
    const res = this.call<any>("GET", `/accounts/${accountId}/workers/scripts/${script}/schedules`);
    return crons(res);
  }

  private putSchedules(accountId: string, script: string, list: string[]): string[] {
    const res = this.call<any>(
      "PUT",
      `/accounts/${accountId}/workers/scripts/${script}/schedules`,
      list.map((c) => ({ cron: c }))
    );
    return crons(res);
  }
}

function crons(result: any): string[] {
  const list = Array.isArray(result) ? result : Array.isArray(result?.schedules) ? result.schedules : [];
  return list.map((s: any) => s?.cron).filter((c: unknown): c is string => typeof c === "string" && c !== "");
}

function sameSet(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const sa = [...a].sort();
  const sb = [...b].sort();
  return sa.every((v, i) => v === sb[i]);
}
