// Helpers the Agent Platform (GenAI) entities share: the marker tag that
// finds what an instance created, the default project, models, and
// DigitalOcean's ENUM_PREFIXED values, and keyed digests of secrets sent.
// Creates whose answer is lost are monkec/digitalocean's (createOnce,
// findPending).
import secret from "secret";
import crypto from "crypto";
import { httpFailure } from "monkec/resilience";
import { request, field, listAll, malformed, FindCreated, PendingCreate } from "monkec/digitalocean";

/** The state an entity keeps to find what it created by its marker tag. */
export interface Marked extends PendingCreate {
    /** Random part of the tag that marks the resource as this instance's. */
    marker?: string;
}

/**
 * The tag that marks a resource as this instance's: its path, and a random
 * part that tells apart instances with the same path in different clusters
 * sharing a DigitalOcean account.
 */
export function markerTag(state: Marked, path: unknown, fallback: string): string {
    if (!state.marker) state.marker = Math.random().toString(36).slice(2, 10);
    const p = String(path || fallback).replace(/[^A-Za-z0-9_:-]/g, "-").slice(0, 180);
    return `monk:${p}:${state.marker}`;
}

/**
 * How createOnce and findPending find what a create made: the items of the
 * list at path (under key) tagged with marker. Each is the instance's own
 * (the marker is), so createOnce takes them with adopt: false.
 */
export function byMarker(path: string, key: string, marker: string): FindCreated<any> {
    return {
        find: () => listAll(path, key).filter((x: any) => Array.isArray(x.tags) && x.tags.includes(marker)),
        owned: () => true,
    };
}

/** The account's default project, or nothing if the token can't read it. */
export function defaultProject(): string | undefined {
    const path = "/v2/projects/default";
    try {
        return field(request("GET", path), "project", "GET", path).id || undefined;
    } catch (e) {
        const status = httpFailure(e)?.status;
        if (status === 403 || status === 404) return undefined;
        throw e;
    }
}

/**
 * The UUID of the model want names (by UUID, name or inference name),
 * among the models for usecase ("agent" or "knowledgebase"). what names
 * the kind of model in the error.
 */
export function resolveModel(want: string, usecase: "agent" | "knowledgebase", what: string): string {
    const w = want.trim();
    if (/^[0-9a-fA-F-]{36}$/.test(w)) return w;
    const models = listAll(`/v2/gen-ai/models?usecases=MODEL_USECASE_${usecase.toUpperCase()}`, "models");
    const lw = w.toLowerCase();
    const match = models.find((m: any) =>
        [m.uuid, m.inference_name, m.name, m.id].some((v) => typeof v === "string" && v.toLowerCase() === lw));
    if (!match) {
        const names = models.map((m: any) => m.name).filter(Boolean).slice(0, 15).join(", ");
        throw new Error(`no ${what} ${w}; some that are: ${names} (monk do <instance>/models lists them all)`);
    }
    return match.uuid;
}

/** "running" from "STATUS_RUNNING" and the like: v without prefix, in lower case. */
export function short(v: string | undefined, prefix = ""): string | undefined {
    if (!v) return undefined;
    return (v.startsWith(prefix) ? v.slice(prefix.length) : v).toLowerCase();
}

/** The state an entity keeps to digest secret values it sent. */
export interface Digesting {
    /** Random key secret values are hashed with, so a digest of one can't be looked up or compared across entities */
    digest_key?: string;
}

function randomKey(): string {
    try {
        const k = secret.randString(32);
        if (k && k.length >= 16) return k;
    } catch (_e) {
        // no generator; fall back below
    }
    let k = "";
    while (k.length < 32) k += Math.random().toString(36).slice(2);
    return k.slice(0, 32);
}

/**
 * A short digest of what was sent, to tell whether it changed: plain (no
 * secret values) as it is, and the secret values hashed with the entity's
 * random key (state.digest_key, made on first use), so state never holds
 * a plain hash of a secret.
 */
export function digest(state: Digesting, plain: unknown, secrets: Record<string, string> = {}): string {
    if (!state.digest_key) state.digest_key = randomKey();
    const key = state.digest_key;
    const entries = Object.keys(secrets).sort().map((k) => [k, secrets[k]]);
    const keyed = entries.length === 0 ? "" : crypto.sha256(`${key}\n${crypto.sha256(`${key}\n${JSON.stringify(entries)}`)}`);
    return crypto.sha256(`${key}\n${keyed}\n${JSON.stringify(plain ?? null)}`).slice(0, 16);
}

/**
 * The items under key of GET path, a list DigitalOcean doesn't page (the
 * evaluation lists). An empty one is answered as {} (seen live), without
 * key; anything else without a key list is garbled.
 */
export function listUnpaged(path: string, key: string): any[] {
    const resp = request("GET", path);
    if (!resp || typeof resp !== "object" || Array.isArray(resp)) throw malformed("GET", path, resp, `without "${key}"`);
    const items = resp[key];
    if (Array.isArray(items)) return items;
    if (items === undefined || items === null) {
        if (Object.keys(resp).length === 0 || key in resp) return [];
    }
    throw malformed("GET", path, resp, `without "${key}"`);
}
