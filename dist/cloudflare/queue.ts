import { action, type Args } from "monkec/base";
import { ensureOwned, leaveAdopted, isAmbiguous } from "monkec-ts/resilience";
import cli from "cli";
import { CloudflareEntity, type CloudflareEntityDefinition, type CloudflareEntityState } from "./cloudflare-base.ts";

// ownership: state-only, queues carry no tags, labels or free-text field to hold a marker

/** Queue settings as the definition gives them. */
export interface QueueSettings {
  /** @description Seconds to delay delivery of new messages (0-43200) */
  delivery_delay?: number;
  /** @description Pause delivery to consumers */
  delivery_paused?: boolean;
  /** @description Seconds a message is kept (60-1209600, 14 days) */
  message_retention_period?: number;
}

/**
 * Cloudflare Queue
 * @see https://developers.cloudflare.com/api/resources/queues/
 */
export interface CloudflareQueueDefinition extends CloudflareEntityDefinition {
  /** @description Queue name, unique in the account */
  name: string;
  /** @description Queue settings; settings left out keep what the queue has */
  settings?: QueueSettings;
  /**
   * @description Delete the queue when the entity is deleted; left false, the queue (and its messages) is kept
   * @default false
   */
  allow_destructive_delete?: boolean;
}

export interface CloudflareQueueState extends CloudflareEntityState {
  /** @description Queue ID */
  id?: string;
  /** @description Queue name */
  name?: string;
  /** @description When the queue was created */
  created_on?: string;
  /** @description When the queue was last changed */
  modified_on?: string;
}

interface Queue {
  queue_id: string;
  queue_name: string;
  settings?: QueueSettings;
  created_on?: string;
  modified_on?: string;
  consumers_total_count?: number;
  producers_total_count?: number;
}

/** Values Cloudflare gives a setting the queue has never had set. */
const DEFAULT_SETTINGS: Required<QueueSettings> = {
  delivery_delay: 0,
  delivery_paused: false,
  message_retention_period: 345600,
};

// Cloudflare Queues pricing, https://developers.cloudflare.com/queues/platform/pricing/
// (December 2026): $0.40 per million operations; an operation is each 64 KB
// written, read or deleted. Workers Paid includes 1 million operations a
// month per account (the free plan 10,000 a day), not subtracted here.
const PRICE_PER_MILLION_OPS = 0.4;

/**
 * @description Cloudflare Queue entity.
 * Creates and manages a queue in a Cloudflare account. A queue with the
 * definition's name that this entity didn't create is refused unless
 * `adopt: true`; an adopted queue is never changed or deleted.
 *
 * Deleting the entity keeps the queue (it may hold messages) unless
 * `allow_destructive_delete: true`; the `force-delete` action deletes a
 * queue the entity made.
 *
 * ## Secrets
 * - Reads: `secret_ref` (default `cloudflare-api-token`) — needs Queues:Edit on the account
 * - Reads: `cloudflare-account-id` when `account_id` is left out (optional)
 *
 * ## State Fields for Composition
 * - `state.id` - Queue ID (consumers' `queue_id`)
 * - `state.name` - Queue name (Worker producer and consumer bindings)
 *
 * ## Composing with Other Entities
 * Works with:
 * - `cloudflare/cloudflare-queue-consumer` - What reads the queue
 * - `cloudflare/cloudflare-workers-script` - Producers and consumers
 *
 * ## Actions
 * - `get-info` - The queue as Cloudflare has it
 * - `send-message` - Send one message (`message` arg)
 * - `pull-messages` - Pull messages without acknowledging them (needs an http_pull consumer)
 * - `drain-messages` - Pull and acknowledge messages until the queue is empty (needs an http_pull consumer)
 * - `force-delete` - Delete the queue (not an adopted one)
 * - `get-cost-estimate` / `costs` - Monthly cost from the last 30 days' operations
 */
export class CloudflareQueue extends CloudflareEntity<CloudflareQueueDefinition, CloudflareQueueState> {
  static readonly readiness = { period: 5, initialDelay: 1, attempts: 12 };

  override create(): void {
    const accountId = this.accountId();
    const name = this.definition.name;
    const { resource, existing } = ensureOwned<Queue>({
      find: () => this.findQueue(accountId, name),
      create: () => {
        const body: Record<string, unknown> = { queue_name: name };
        const settings = this.wantedSettings();
        if (Object.keys(settings).length) body.settings = settings;
        return this.call<Queue>("POST", `/accounts/${accountId}/queues`, body, { once: true });
      },
      owner: this.path,
      adopt: this.definition.adopt,
      ownedBefore: !!this.state.id && !this.state.existing,
      what: `queue ${name}`,
    });
    this.state.existing = existing;
    this.record(resource);
    // Ours found again (a create whose answer was lost, or made before): put the settings on it.
    if (!existing) this.converge(accountId, resource);
  }

  override update(): void {
    if (leaveAdopted(this.state.existing, `queue ${this.definition.name}`, "update")) return;
    const accountId = this.accountId();
    const current = this.state.id ? this.getQueue(accountId, this.state.id) : undefined;
    if (!current) {
      // Gone (deleted outside Monk): make it again.
      this.state.id = undefined;
      this.create();
      return;
    }
    if (current.queue_name !== this.definition.name) {
      // Renamed in the definition: a queue can't be renamed, so this is another queue.
      throw new Error(
        `Queue ${current.queue_name} can't be renamed to ${this.definition.name}; delete the entity and create it again`
      );
    }
    this.converge(accountId, current);
  }

  override delete(): void {
    const name = this.state.name ?? this.definition.name;
    if (leaveAdopted(this.state.existing, `queue ${name}`, "delete")) return;
    if (!this.state.id) {
      cli.output("Queue was never created; nothing to delete");
      return;
    }
    if (!this.definition.allow_destructive_delete) {
      cli.output(
        `Kept queue ${name} and its messages: set allow_destructive_delete: true, or run the force-delete action, to delete it`
      );
      return;
    }
    this.destroy();
  }

  override checkReadiness(): boolean {
    if (!this.state.id) return false;
    return !!this.getQueue(this.accountId(), this.state.id);
  }

  @action("get-info")
  getInfo(): void {
    if (!this.state.id) {
      cli.output("No queue yet");
      return;
    }
    const q = this.getQueue(this.accountId(), this.state.id);
    cli.output(JSON.stringify(q ?? { missing: true }, null, 2));
  }

  @action("send-message")
  sendMessage(args?: Args): void {
    const id = this.requireQueue();
    const message = String(args?.message ?? `monk test message ${new Date().toISOString()}`);
    let res: any;
    try {
      res = this.call<any>("POST", `/accounts/${this.accountId()}/queues/${id}/messages`, {
        body: message,
        content_type: "text",
      });
    } catch (e) {
      if (!isAmbiguous(e)) throw e;
      // Failing here would have it sent again: the queue could get it twice.
      cli.output(
        `Sending the message failed midway (${e instanceof Error ? e.message : String(e)}); it may have been sent. ` +
          "Check with pull-messages before sending it again."
      );
      return;
    }
    cli.output(`Sent message: ${message}`);
    const backlog = res?.metadata?.metrics?.backlog_count;
    if (backlog !== undefined) cli.output(`Messages waiting: ${backlog}`);
  }

  @action("pull-messages")
  pullMessages(args?: Args): void {
    const id = this.requireQueue();
    const batchSize = Number(args?.batch_size ?? 25);
    const visibilityMs = Number(args?.visibility_timeout_ms ?? 5000);
    const res = this.call<any>("POST", `/accounts/${this.accountId()}/queues/${id}/messages/pull`, {
      batch_size: batchSize,
      visibility_timeout_ms: visibilityMs,
    });
    const messages: any[] = res?.messages ?? [];
    cli.output(`Pulled ${messages.length} message(s); they return to the queue after ${visibilityMs} ms unless acknowledged`);
    for (const m of messages) cli.output(`- ${m.id}: ${typeof m.body === "string" ? m.body : JSON.stringify(m.body)}`);
  }

  @action("drain-messages")
  drainMessages(): void {
    const id = this.requireQueue();
    const accountId = this.accountId();
    let total = 0;
    for (let i = 0; i < 50; i++) {
      const res = this.call<any>("POST", `/accounts/${accountId}/queues/${id}/messages/pull`, {
        batch_size: 100,
        visibility_timeout_ms: 30000,
      });
      const messages: any[] = res?.messages ?? [];
      if (messages.length === 0) break;
      this.call("POST", `/accounts/${accountId}/queues/${id}/messages/ack`, {
        acks: messages.map((m) => ({ lease_id: m.lease_id })),
        retries: [],
      });
      total += messages.length;
    }
    cli.output(`Removed ${total} message(s) from queue ${this.state.name ?? this.definition.name}`);
  }

  @action("force-delete")
  forceDelete(): void {
    const name = this.state.name ?? this.definition.name;
    if (this.state.existing) {
      cli.output(`Refused: queue ${name} was adopted, not made by this entity; Monk never deletes it`);
      return;
    }
    if (!this.state.id) {
      cli.output("No queue to delete");
      return;
    }
    this.destroy();
  }

  @action("get-cost-estimate")
  getCostEstimate(): void {
    const name = this.state.name ?? this.definition.name;
    cli.output("Cloudflare Queue cost estimate");
    cli.output(`  Queue:      ${name}${this.state.existing ? " - adopted, not made by this entity (counted as 0)" : ""}`);
    if (!this.state.id) {
      cli.output("  No queue yet: $0.00 per month");
      return;
    }
    cli.output(`  Rate:       $${PRICE_PER_MILLION_OPS.toFixed(2)} per million operations`);
    let ops: { billable: number; detail: string };
    try {
      ops = this.operations();
    } catch (err) {
      // Reported, not thrown: running the action again would only send the query again.
      cli.output(`  Operations: unavailable (${err instanceof Error ? err.message : String(err)})`);
      return;
    }
    const cost = this.state.existing ? 0 : (ops.billable / 1e6) * PRICE_PER_MILLION_OPS;
    cli.output(`  Last 30 days: ${ops.billable} billable operations (${ops.detail || "none"})`);
    cli.output(`  Total:      $${cost.toFixed(2)} per month`);
    cli.output(
      "Notes: assumes the next month sees as many operations as the last 30 days. Each 64 KB written, read or deleted is one operation. " +
        "The account's included operations (1 million a month on Workers Paid) are shared by all queues and not subtracted, so a small queue may cost nothing."
    );
  }

  @action("costs")
  costs(): void {
    let amount = 0;
    let error: string | undefined;
    if (this.state.id && !this.state.existing) {
      try {
        amount = (this.operations().billable / 1e6) * PRICE_PER_MILLION_OPS;
      } catch (err) {
        error = err instanceof Error ? err.message : String(err);
      }
    }
    const month: Record<string, string> = { amount: amount.toFixed(2), currency: "USD" };
    if (error) month.error = error;
    cli.output(JSON.stringify({ type: "cloudflare-queue", costs: { month } }));
  }

  /** Billable operations on the queue in the last 30 days, from the GraphQL analytics API. */
  private operations(): { billable: number; detail: string } {
    const end = new Date();
    const start = new Date(end.getTime() - 30 * 24 * 3600 * 1000);
    const res = this.envelope<any>("POST", "/graphql", {
      query:
        "query($a:String!,$q:String!,$s:Time!,$e:Time!){viewer{accounts(filter:{accountTag:$a}){" +
        "queueMessageOperationsAdaptiveGroups(limit:100,filter:{queueId:$q,datetime_geq:$s,datetime_leq:$e})" +
        "{sum{billableOperations} dimensions{actionType}}}}}",
      variables: { a: this.accountId(), q: this.state.id, s: start.toISOString(), e: end.toISOString() },
    }) as any;
    if (Array.isArray(res?.errors) && res.errors.length) {
      throw new Error(`Cloudflare analytics: ${res.errors.map((e: any) => e?.message).join("; ")}`);
    }
    const groups: any[] = res?.data?.viewer?.accounts?.[0]?.queueMessageOperationsAdaptiveGroups ?? [];
    let billable = 0;
    const parts: string[] = [];
    for (const g of groups) {
      const n = Number(g?.sum?.billableOperations ?? 0);
      billable += n;
      parts.push(`${g?.dimensions?.actionType ?? "?"} ${n}`);
    }
    return { billable, detail: parts.join(", ") };
  }

  private requireQueue(): string {
    if (!this.state.id) throw new Error("No queue yet");
    return this.state.id;
  }

  private findQueue(accountId: string, name: string): Queue | undefined {
    return this.list<Queue>(`/accounts/${accountId}/queues`).find((q) => q.queue_name === name);
  }

  private getQueue(accountId: string, id: string): Queue | undefined {
    return this.getOrUndefined<Queue>(`/accounts/${accountId}/queues/${id}`);
  }

  /** The settings the definition gives, leaving out those it doesn't. */
  private wantedSettings(): QueueSettings {
    const s = this.definition.settings ?? {};
    const out: QueueSettings = {};
    if (typeof s.delivery_delay === "number") out.delivery_delay = s.delivery_delay;
    if (typeof s.delivery_paused === "boolean") out.delivery_paused = s.delivery_paused;
    if (typeof s.message_retention_period === "number") out.message_retention_period = s.message_retention_period;
    return out;
  }

  /** Puts the definition's settings on one of our queues, if they differ. */
  private converge(accountId: string, current: Queue): void {
    const want = this.wantedSettings();
    const have = { ...DEFAULT_SETTINGS, ...(current.settings ?? {}) };
    const changed = (Object.keys(want) as Array<keyof QueueSettings>).filter((k) => want[k] !== have[k]);
    if (!changed.length) return;
    // PUT replaces every setting, so the ones the definition leaves out are sent as they are.
    const updated = this.call<Queue>("PUT", `/accounts/${accountId}/queues/${current.queue_id}`, {
      queue_name: current.queue_name,
      settings: { ...have, ...want },
    });
    this.record(updated ?? current);
    cli.output(`Updated queue ${current.queue_name}: ${changed.join(", ")}`);
  }

  private destroy(): void {
    const name = this.state.name ?? this.definition.name;
    if (this.remove(`/accounts/${this.accountId()}/queues/${this.state.id}`)) {
      cli.output(`Deleted queue ${name}`);
    } else {
      cli.output(`Queue ${name} was already gone`);
    }
    this.state.id = undefined;
  }

  private record(q: Queue): void {
    this.state.id = q.queue_id;
    this.state.name = q.queue_name;
    this.state.created_on = q.created_on;
    this.state.modified_on = q.modified_on;
  }
}
