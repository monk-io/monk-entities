// What every area of the fake Cloudflare API shares: its state, IDs, the
// answer envelope, paging and zones. See ../fake-cloudflare.ts.
import { fakeApi, json, Request, Response } from "monk/test";

export const API = "https://api.cloudflare.com/client/v4";
export const ACCOUNT = "0123456789abcdef0123456789abcdef";
export const ACCOUNT_NAME = "Test Account";

export type Route = (req: Request) => Response;

export interface FakeZone {
  id: string;
  name: string;
  status: string;
  account: { id: string; name: string };
  plan?: { name: string };
}

export interface CFState {
  accounts: Array<{ id: string; name: string }>;
  zones: Map<string, FakeZone>;
  /** Each product's resources, by area: st.stores.dns_records.get(id). */
  stores: Record<string, Map<string, any>>;
  /** The calls that changed something, in order: "POST dns_records www.example.com", ... */
  changes: string[];
  /** Counter for fake IDs. */
  seq: number;
}

/** The store for an area, made on first use. */
export function store<T = any>(st: CFState, name: string): Map<string, T> {
  if (!st.stores[name]) st.stores[name] = new Map();
  return st.stores[name] as Map<string, T>;
}

/** A fresh 32-hex-character ID, as Cloudflare makes them. */
export function newId(st: CFState): string {
  st.seq++;
  return st.seq.toString(16).padStart(32, "0");
}

export function ok(result: unknown, status = 200): Response {
  return json(status, { success: true, errors: [], messages: [], result });
}

export function fail(status: number, code: number, message: string): Response {
  return json(status, { success: false, errors: [{ code, message }], messages: [], result: null });
}

/** A page of items, as Cloudflare pages lists (page, per_page). */
export function paged(req: Request, items: unknown[]): Response {
  const perPage = Number(req.query?.per_page ?? 20) || 20;
  const page = Number(req.query?.page ?? 1) || 1;
  const slice = items.slice((page - 1) * perPage, page * perPage);
  return json(200, {
    success: true,
    errors: [],
    messages: [],
    result: slice,
    result_info: { page, per_page: perPage, count: slice.length, total_count: items.length, total_pages: Math.max(1, Math.ceil(items.length / perPage)) },
  });
}

/** Adds a zone to the fake, as the account already has it. */
export function addZone(st: CFState, name: string, id?: string): FakeZone {
  const z: FakeZone = { id: id ?? newId(st), name, status: "active", account: { id: ACCOUNT, name: ACCOUNT_NAME }, plan: { name: "Free Website" } };
  st.zones.set(z.id, z);
  return z;
}

export function zoneOf(st: CFState, id: string): FakeZone | undefined {
  return st.zones.get(id);
}

