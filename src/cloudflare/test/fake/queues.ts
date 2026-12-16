// Queues in the fake Cloudflare API: /accounts/:account/queues, their
// consumers and messages. See ../fake-cloudflare.ts.
import { Request } from "monk/test";
import { CFState, Route, store, newId, ok, fail, paged } from "./core.ts";

export interface FakeQueue {
  queue_id: string;
  queue_name: string;
  settings: { delivery_delay: number; delivery_paused?: boolean; message_retention_period: number };
  created_on: string;
  modified_on: string;
  /** Messages waiting, oldest first. */
  messages: Array<{ id: string; body: unknown; lease_id?: string }>;
}

export interface FakeConsumer {
  consumer_id: string;
  queue_id: string;
  queue_name: string;
  type: string;
  script?: string;
  settings: Record<string, number>;
  dead_letter_queue?: string;
  created_on: string;
}

export function queues(st: CFState): Map<string, FakeQueue> {
  return store<FakeQueue>(st, "queues");
}

export function consumers(st: CFState): Map<string, FakeConsumer> {
  return store<FakeConsumer>(st, "queue_consumers");
}

const NOW = "2026-12-16T00:00:00.000000Z";

/** Adds a queue to the fake, as someone else made it. */
export function addQueue(st: CFState, name: string): FakeQueue {
  const q: FakeQueue = {
    queue_id: newId(st),
    queue_name: name,
    settings: { delivery_delay: 0, message_retention_period: 345600 },
    created_on: NOW,
    modified_on: NOW,
    messages: [],
  };
  queues(st).set(q.queue_id, q);
  return q;
}

/** Adds a consumer to the fake, as someone else made it. */
export function addConsumer(st: CFState, queueId: string, c: Partial<FakeConsumer> & { type: string }): FakeConsumer {
  const q = queues(st).get(queueId);
  const out: FakeConsumer = {
    consumer_id: newId(st),
    queue_id: queueId,
    queue_name: q?.queue_name ?? "",
    settings: { batch_size: 10, max_retries: 3, retry_delay: 0 },
    created_on: NOW,
    ...c,
  };
  consumers(st).set(out.consumer_id, out);
  return out;
}

function view(q: FakeQueue) {
  const { messages: _m, ...rest } = q;
  return rest;
}

function consumerView(c: FakeConsumer) {
  const out: any = { ...c };
  if (c.type !== "worker") delete out.script;
  return out;
}

export function routes(st: CFState): Record<string, Route> {
  const noQueue = (id: string) => fail(404, 11000, `Queue '${id}' not found. Please verify it exists and try again.`);
  const noConsumer = (id: string) => fail(404, 11006, `Queue consumer '${id}' not found. Please make sure it exists and try again.`);
  const consumerSettings = (b: any, type: string) => ({
    batch_size: 10,
    max_retries: 3,
    retry_delay: 0,
    ...(type === "http_pull" ? { visibility_timeout_ms: 30000 } : { max_wait_time_ms: 5000 }),
    ...(b?.settings ?? {}),
  });
  return {
    "GET /accounts/:account/queues": (req: Request) => paged(req, [...queues(st).values()].map(view)),
    "POST /accounts/:account/queues": (req: Request) => {
      const b = req.json();
      const name = String(b?.queue_name ?? "");
      if ([...queues(st).values()].some((q) => q.queue_name === name)) {
        return fail(409, 11009, `Queue name '${name}' is already taken. Please use a different name and try again.`);
      }
      const q = addQueue(st, name);
      Object.assign(q.settings, b?.settings ?? {});
      st.changes.push(`POST queues ${name}`);
      return ok(view(q));
    },
    "GET /accounts/:account/queues/:id": (req: Request) => {
      const q = queues(st).get(req.params.id);
      return q ? ok(view(q)) : noQueue(req.params.id);
    },
    "PUT /accounts/:account/queues/:id": (req: Request) => {
      const q = queues(st).get(req.params.id);
      if (!q) return noQueue(req.params.id);
      const b = req.json();
      // PUT replaces the settings: those left out go back to their defaults.
      q.settings = { delivery_delay: 0, message_retention_period: 345600, ...(b?.settings ?? {}) };
      q.modified_on = NOW;
      st.changes.push(`PUT queues ${q.queue_name}`);
      return ok(view(q));
    },
    "DELETE /accounts/:account/queues/:id": (req: Request) => {
      const q = queues(st).get(req.params.id);
      if (!q) return noQueue(req.params.id);
      queues(st).delete(q.queue_id);
      for (const c of [...consumers(st).values()]) if (c.queue_id === q.queue_id) consumers(st).delete(c.consumer_id);
      st.changes.push(`DELETE queues ${q.queue_name}`);
      return ok(null);
    },
    "POST /accounts/:account/queues/:id/messages": (req: Request) => {
      const q = queues(st).get(req.params.id);
      if (!q) return noQueue(req.params.id);
      q.messages.push({ id: newId(st), body: req.json()?.body });
      return ok({ metadata: { metrics: { backlog_count: q.messages.length } } });
    },
    "POST /accounts/:account/queues/:id/messages/pull": (req: Request) => {
      const q = queues(st).get(req.params.id);
      if (!q) return noQueue(req.params.id);
      if (![...consumers(st).values()].some((c) => c.queue_id === q.queue_id && c.type === "http_pull")) {
        return fail(400, 11010, "Queue has no http_pull consumer");
      }
      const n = Number(req.json()?.batch_size ?? 5);
      const batch = q.messages.filter((m) => !m.lease_id).slice(0, n);
      for (const m of batch) m.lease_id = `lease-${m.id}`;
      return ok({ message_backlog_count: q.messages.length, messages: batch.map((m) => ({ id: m.id, body: m.body, lease_id: m.lease_id, attempts: 0 })) });
    },
    "POST /accounts/:account/queues/:id/messages/ack": (req: Request) => {
      const q = queues(st).get(req.params.id);
      if (!q) return noQueue(req.params.id);
      const leases = new Set((req.json()?.acks ?? []).map((a: any) => a.lease_id));
      const before = q.messages.length;
      q.messages = q.messages.filter((m) => !m.lease_id || !leases.has(m.lease_id));
      return ok({ ackCount: before - q.messages.length, retryCount: 0, warnings: [] });
    },
    "GET /accounts/:account/queues/:id/consumers": (req: Request) => {
      if (!queues(st).get(req.params.id)) return noQueue(req.params.id);
      return paged(req, [...consumers(st).values()].filter((c) => c.queue_id === req.params.id).map(consumerView));
    },
    "POST /accounts/:account/queues/:id/consumers": (req: Request) => {
      const q = queues(st).get(req.params.id);
      if (!q) return noQueue(req.params.id);
      if ([...consumers(st).values()].some((c) => c.queue_id === q.queue_id)) {
        return fail(400, 11004, `Queue '${q.queue_name}' (UUID '${q.queue_id}') already has a consumer.`);
      }
      const b = req.json();
      const type = String(b?.type ?? "worker");
      if (type === "worker" && !b?.script_name) return fail(400, 11003, "script_name is required for worker consumers");
      const c = addConsumer(st, q.queue_id, {
        type,
        script: b?.script_name,
        settings: consumerSettings(b, type),
        dead_letter_queue: b?.dead_letter_queue ?? "",
      });
      st.changes.push(`POST consumers ${q.queue_name} ${type}`);
      return ok(consumerView(c));
    },
    "GET /accounts/:account/queues/:id/consumers/:consumer": (req: Request) => {
      const c = consumers(st).get(req.params.consumer);
      return c && c.queue_id === req.params.id ? ok(consumerView(c)) : noConsumer(req.params.consumer);
    },
    "PUT /accounts/:account/queues/:id/consumers/:consumer": (req: Request) => {
      const c = consumers(st).get(req.params.consumer);
      if (!c || c.queue_id !== req.params.id) return noConsumer(req.params.consumer);
      const b = req.json();
      c.type = String(b?.type ?? c.type);
      if (b?.script_name) c.script = b.script_name;
      // PUT replaces the settings: those left out go back to their defaults.
      c.settings = consumerSettings(b, c.type);
      c.dead_letter_queue = b?.dead_letter_queue ?? "";
      st.changes.push(`PUT consumers ${c.queue_name} ${c.type}`);
      return ok(consumerView(c));
    },
    "DELETE /accounts/:account/queues/:id/consumers/:consumer": (req: Request) => {
      const c = consumers(st).get(req.params.consumer);
      if (!c || c.queue_id !== req.params.id) return noConsumer(req.params.consumer);
      consumers(st).delete(c.consumer_id);
      st.changes.push(`DELETE consumers ${c.queue_name} ${c.type}`);
      return ok(null);
    },
  };
}
