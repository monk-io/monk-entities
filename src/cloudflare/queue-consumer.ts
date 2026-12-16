import { action } from "monkec/base";
import { ensureOwned, leaveAdopted } from "monkec-ts/resilience";
import cli from "cli";
import { CloudflareEntity, type CloudflareEntityDefinition, type CloudflareEntityState } from "./cloudflare-base.ts";

// ownership: state-only, queue consumers carry no tags, labels or free-text field to hold a marker

/** Consumer delivery settings. */
export interface QueueConsumerSettings {
  /** @description Most messages delivered at once */
  batch_size?: number;
  /** @description Most concurrent Worker invocations (worker consumers) */
  max_concurrency?: number;
  /** @description Deliveries of a message before it goes to the dead-letter queue or is dropped */
  max_retries?: number;
  /** @description Longest wait in ms before a partial batch is delivered (worker consumers) */
  max_wait_time_ms?: number;
  /** @description Seconds before a failed message is delivered again */
  retry_delay?: number;
  /** @description Milliseconds a pulled message stays hidden before it is delivered again (http_pull consumers) */
  visibility_timeout_ms?: number;
}

/**
 * Cloudflare Queue consumer
 * @see https://developers.cloudflare.com/api/resources/queues/subresources/consumers/
 */
export interface CloudflareQueueConsumerDefinition extends CloudflareEntityDefinition {
  /** @description Queue ID (e.g. a cloudflare-queue's state.id) */
  queue_id: string;
  /**
   * @description "worker" delivers messages to a Worker script; "http_pull" lets clients pull them over the API
   * @default "worker"
   */
  consumer_type?: "worker" | "http_pull";
  /** @description Worker script that receives the messages (worker consumers) */
  script_name?: string;
  /** @description Delivery settings; settings left out keep what the consumer has */
  settings?: QueueConsumerSettings;
  /** @description Name of the queue that messages go to after max_retries */
  dead_letter_queue?: string;
}

export interface CloudflareQueueConsumerState extends CloudflareEntityState {
  /** @description Consumer ID */
  id?: string;
  /** @description Queue the consumer reads */
  queue_id?: string;
  /** @description Queue name */
  queue_name?: string;
  /** @description worker or http_pull */
  consumer_type?: string;
  /** @description Worker script the consumer delivers to */
  script_name?: string;
}

interface Consumer {
  consumer_id: string;
  type?: string;
  script?: string;
  script_name?: string;
  queue_id?: string;
  queue_name?: string;
  settings?: QueueConsumerSettings;
  dead_letter_queue?: string;
}

/** The settings each kind of consumer takes (Cloudflare refuses the others). */
const SETTING_KEYS: Record<string, Array<keyof QueueConsumerSettings>> = {
  worker: ["batch_size", "max_concurrency", "max_retries", "max_wait_time_ms", "retry_delay"] as Array<keyof QueueConsumerSettings>,
  http_pull: ["batch_size", "max_retries", "retry_delay", "visibility_timeout_ms"] as Array<keyof QueueConsumerSettings>,
};

/**
 * @description Cloudflare Queue Consumer entity.
 * Makes a Worker script (`consumer_type: worker`) or the pull API
 * (`consumer_type: http_pull`) the consumer of a queue. A consumer of the
 * same kind (and script) on the queue that this entity didn't create is
 * refused unless `adopt: true`; an adopted consumer is never changed or
 * deleted. A queue has one consumer.
 *
 * Deleting the entity removes the consumer; the queue and the script stay.
 *
 * ## Secrets
 * - Reads: `secret_ref` (default `cloudflare-api-token`) — needs Queues:Edit on the account
 * - Reads: `cloudflare-account-id` when `account_id` is left out (optional)
 *
 * ## State Fields for Composition
 * - `state.id` - Consumer ID
 * - `state.queue_name` - Queue name
 *
 * ## Composing with Other Entities
 * Works with:
 * - `cloudflare/cloudflare-queue` - The queue it reads (`queue_id` from its state.id)
 * - `cloudflare/cloudflare-workers-script` - The script a worker consumer delivers to
 *
 * ## Actions
 * - `get-info` - The consumer as Cloudflare has it
 * - `list-consumers` - Every consumer of the queue
 */
export class CloudflareQueueConsumer extends CloudflareEntity<CloudflareQueueConsumerDefinition, CloudflareQueueConsumerState> {
  static readonly readiness = { period: 5, initialDelay: 1, attempts: 12 };

  override create(): void {
    const accountId = this.accountId();
    const queueId = this.definition.queue_id;
    const kind = this.kind();
    const script = this.definition.script_name;
    if (kind === "worker" && !script) throw new Error("script_name is required when consumer_type is worker");
    const what = this.what();
    const { resource, existing } = ensureOwned<Consumer>({
      find: () => this.findConsumer(accountId, queueId),
      create: () =>
        this.call<Consumer>("POST", `/accounts/${accountId}/queues/${queueId}/consumers`, this.payload({}), { once: true }),
      owner: this.path,
      adopt: this.definition.adopt,
      ownedBefore: !!this.state.id && !this.state.existing && this.state.queue_id === queueId,
      what,
    });
    this.state.existing = existing;
    this.record(resource, queueId);
    if (!existing) this.converge(accountId, queueId, resource);
  }

  override update(): void {
    if (leaveAdopted(this.state.existing, this.what(), "update")) return;
    const accountId = this.accountId();
    const queueId = this.definition.queue_id;
    const kind = this.kind();
    const moved =
      (this.state.queue_id && this.state.queue_id !== queueId) ||
      (this.state.consumer_type && this.state.consumer_type !== kind) ||
      (kind === "worker" && this.state.script_name && this.state.script_name !== this.definition.script_name);
    if (this.state.id && moved) {
      // Another queue, kind or script: a queue has one consumer, so remove ours first.
      this.remove(`/accounts/${accountId}/queues/${this.state.queue_id}/consumers/${this.state.id}`);
      this.state.id = undefined;
      this.create();
      return;
    }
    const current = this.state.id ? this.getConsumer(accountId, queueId, this.state.id) : undefined;
    if (!current) {
      // Gone (deleted outside Monk): make it again.
      this.state.id = undefined;
      this.create();
      return;
    }
    this.converge(accountId, queueId, current);
  }

  override delete(): void {
    if (leaveAdopted(this.state.existing, this.what(), "delete")) return;
    if (!this.state.id || !this.state.queue_id) {
      cli.output("Queue consumer was never created; nothing to delete");
      return;
    }
    if (this.remove(`/accounts/${this.accountId()}/queues/${this.state.queue_id}/consumers/${this.state.id}`)) {
      cli.output(`Deleted ${this.what()}`);
    } else {
      cli.output(`${this.what()} was already gone`);
    }
    this.state.id = undefined;
  }

  override checkReadiness(): boolean {
    if (!this.state.id || !this.state.queue_id) return false;
    return !!this.getConsumer(this.accountId(), this.state.queue_id, this.state.id);
  }

  @action("get-info")
  getInfo(): void {
    if (!this.state.id || !this.state.queue_id) {
      cli.output("No consumer yet");
      return;
    }
    const c = this.getConsumer(this.accountId(), this.state.queue_id, this.state.id);
    cli.output(JSON.stringify(c ?? { missing: true }, null, 2));
  }

  @action("list-consumers")
  listConsumers(): void {
    const consumers = this.list<Consumer>(`/accounts/${this.accountId()}/queues/${this.definition.queue_id}/consumers`);
    cli.output(JSON.stringify(consumers, null, 2));
  }

  private kind(): "worker" | "http_pull" {
    return this.definition.consumer_type ?? "worker";
  }

  private what(): string {
    const kind = this.kind();
    const target = kind === "worker" ? `worker ${this.definition.script_name ?? "?"}` : "http_pull";
    return `queue consumer (${target}) of queue ${this.state.queue_name ?? this.definition.queue_id}`;
  }

  /** The consumer of this kind (and script) on the queue, if there is one. */
  private findConsumer(accountId: string, queueId: string): Consumer | undefined {
    const kind = this.kind();
    const consumers = this.list<Consumer>(`/accounts/${accountId}/queues/${queueId}/consumers`);
    return consumers.find(
      (c) => kindOf(c) === kind && (kind !== "worker" || scriptOf(c) === this.definition.script_name)
    );
  }

  private getConsumer(accountId: string, queueId: string, id: string): Consumer | undefined {
    return this.getOrUndefined<Consumer>(`/accounts/${accountId}/queues/${queueId}/consumers/${id}`);
  }

  /** The definition's settings, leaving out those it doesn't give. */
  private wantedSettings(): QueueConsumerSettings {
    const s = this.definition.settings ?? {};
    const out: QueueConsumerSettings = {};
    for (const k of SETTING_KEYS[this.kind()]) if (typeof s[k] === "number") out[k] = s[k];
    return out;
  }

  /** The body that makes or replaces the consumer; settings the definition leaves out are taken from `have`. */
  private payload(have: QueueConsumerSettings): Record<string, unknown> {
    const kind = this.kind();
    const body: Record<string, unknown> = { type: kind };
    if (kind === "worker") body.script_name = this.definition.script_name;
    const settings = { ...have, ...this.wantedSettings() };
    if (Object.keys(settings).length) body.settings = settings;
    if (this.definition.dead_letter_queue) body.dead_letter_queue = this.definition.dead_letter_queue;
    return body;
  }

  /** Puts the definition on one of our consumers, if it differs. */
  private converge(accountId: string, queueId: string, current: Consumer): void {
    const want = this.wantedSettings();
    const have = current.settings ?? {};
    const changed: string[] = (Object.keys(want) as Array<keyof QueueConsumerSettings>).filter((k) => want[k] !== have[k]);
    const dlq = this.definition.dead_letter_queue;
    if (dlq !== undefined && (current.dead_letter_queue ?? "") !== dlq) changed.push("dead_letter_queue");
    if (!changed.length) return;
    // PUT replaces the consumer, so settings the definition leaves out are sent as they are.
    const keep: QueueConsumerSettings = {};
    for (const k of SETTING_KEYS[this.kind()]) if (typeof have[k] === "number") keep[k] = have[k];
    const updated = this.call<Consumer>(
      "PUT",
      `/accounts/${accountId}/queues/${queueId}/consumers/${current.consumer_id}`,
      this.payload(keep)
    );
    this.record(updated ?? current, queueId);
    cli.output(`Updated ${this.what()}: ${changed.join(", ")}`);
  }

  private record(c: Consumer, queueId: string): void {
    this.state.id = c.consumer_id;
    this.state.queue_id = queueId;
    if (c.queue_name) this.state.queue_name = c.queue_name;
    this.state.consumer_type = kindOf(c) ?? this.kind();
    this.state.script_name = scriptOf(c) ?? this.definition.script_name;
  }
}

function kindOf(c: Consumer): string | undefined {
  return c.type ?? (scriptOf(c) ? "worker" : undefined);
}

function scriptOf(c: Consumer): string | undefined {
  return c.script_name ?? c.script ?? undefined;
}
