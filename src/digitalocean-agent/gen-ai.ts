// Helpers the Agent Platform (GenAI) entities share: the marker tag that
// finds what an instance created, the default project, models, and
// DigitalOcean's ENUM_PREFIXED values, and keyed digests of secrets sent.
// Creates whose answer is lost are monkec/digitalocean's (createOnce,
// findPending).
import secret from "secret";
import crypto from "crypto";
import { httpFailure } from "monkec/resilience";
import { request, field, listAll, malformed, storedSecret, removeSecret, FindCreated, PendingCreate } from "monkec/digitalocean";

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
    /** The secret holding that key, when digest_key_secret_ref names one and the entity wrote it */
    digest_key_secret?: string;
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

/** The key in secret ref, or nothing if it is missing or empty; one that can't be read fails. */
function keyThere(ref: string): string | undefined {
    try {
        return storedSecret(ref);
    } catch (e) {
        throw new Error(`${(e as Error).message}; digest_key_secret_ref must be listed in permitted-secrets`);
    }
}

/**
 * The key secret values are hashed with. Without ref it is kept in state
 * (state.digest_key, made on first use). With ref (the definition's
 * digest_key_secret_ref) it is in that secret, so state holds no key: one
 * already there is used and never written over; a missing or empty one gets
 * the key the entity had (in state, or in a secret it wrote under another
 * name), so digests made with it stay valid, or a new one.
 * state.digest_key_secret records a secret the entity wrote, which
 * forgetDigestKey removes.
 */
function digestKey(state: Digesting, ref: string | undefined): string {
    const mine = state.digest_key_secret;
    if (!ref) {
        if (mine) {
            // The ref was removed: the key goes back to state.
            state.digest_key = state.digest_key || keyThere(mine) || randomKey();
            removeSecret(mine);
            state.digest_key_secret = undefined;
        }
        if (!state.digest_key) state.digest_key = randomKey();
        return state.digest_key;
    }
    if (mine === ref && !state.digest_key) {
        const k = keyThere(ref);
        if (k) return k;
    }
    const carried = state.digest_key || (mine && mine !== ref ? keyThere(mine) : undefined);
    const there = keyThere(ref);
    const key = there || carried || randomKey();
    if (!there) secret.set(ref, key);
    // A secret there already is the entity's only if it holds the key the
    // entity had (written by a step that failed) or the entity wrote it.
    const ours = !there || there === carried || mine === ref;
    if (mine && mine !== ref) removeSecret(mine);
    state.digest_key_secret = ours ? ref : undefined;
    state.digest_key = undefined;
    return key;
}

/** Removes the digest key's secret if the entity wrote it, and forgets the key. */
export function forgetDigestKey(state: Digesting): void {
    removeSecret(state.digest_key_secret);
    state.digest_key_secret = undefined;
    state.digest_key = undefined;
}

/**
 * A short digest of what was sent, to tell whether it changed: plain (no
 * secret values) as it is, and the secret values hashed with the entity's
 * random key (see digestKey: in state, or in the secret keyRef names), so
 * state never holds a plain hash of a secret.
 */
export function digest(state: Digesting, plain: unknown, secrets: Record<string, string> = {}, keyRef?: string): string {
    const key = digestKey(state, keyRef);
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
