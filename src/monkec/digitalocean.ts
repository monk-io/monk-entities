// Requests to the DigitalOcean API for DigitalOcean entities, through the
// provider's token (cloud/digitalocean): errors carry what monkec/resilience
// reads, safe requests are retried, and lists are paged. Also: creates whose
// answer is lost (createOnce, findPending), and secrets (secretValue,
// storedSecret, removeSecret).
import cli from "cli";
import secret from "secret";
import { retry, isRetryable, isAmbiguous, httpFailure } from "monkec/resilience";
import digitalocean from "cloud/digitalocean";

/**
 * The error a failed request throws, with the properties
 * monkec/resilience reads (status, kind, method, url, body, headers).
 */
function failure(
    message: string,
    kind: "status" | "transport" | "malformed",
    method: string,
    url: string,
    status: number,
    body: string,
    headers: Record<string, string>,
): Error {
    const err: any = new Error(message);
    err.name = "HttpError";
    err.kind = kind;
    err.status = status;
    err.method = method;
    err.url = url;
    err.body = body;
    err.headers = headers;
    return err;
}

/**
 * The error a response that isn't what the API sends throws (kind
 * "malformed", as monkec/resilience reads it): what describes what is
 * missing, e.g. `without "droplet"`.
 */
export function malformed(method: string, path: string, resp: unknown, what: string): Error {
    return failure(`DigitalOcean ${method} ${path} answered ${what}`, "malformed", method, path, 200, JSON.stringify(resp ?? null), {});
}

/** Sends one request to the DigitalOcean API; throws if it fails. */
function send(method: string, path: string, body?: unknown): any {
    const options: any = { headers: { "Accept": "application/json" } };
    if (body !== undefined) {
        options.headers["Content-Type"] = "application/json";
        options.body = JSON.stringify(body);
    }
    let resp;
    switch (method) {
        case "GET": resp = digitalocean.get(path, options); break;
        case "POST": resp = digitalocean.post(path, options); break;
        case "PUT": resp = digitalocean.put(path, options); break;
        case "PATCH": resp = digitalocean.do(path, { method: "PATCH", ...options }); break;
        case "DELETE": resp = digitalocean.delete(path, options); break;
        default: throw new Error(`unsupported method ${method}`);
    }
    const headers = resp.headers || {};
    if (!resp.statusCode) {
        throw failure(`DigitalOcean ${method} ${path} failed: ${resp.error || "no response"}`, "transport", method, path, 0, "", headers);
    }
    const text = resp.body || "";
    if (resp.statusCode >= 400) {
        let detail = text;
        try {
            const b = JSON.parse(text);
            if (b && b.message) detail = b.id ? `${b.id}: ${b.message}` : b.message;
        } catch (_e) {
            // not JSON; keep the body as it is
        }
        throw failure(`DigitalOcean ${method} ${path} failed: ${resp.statusCode} ${detail}`.trim(), "status", method, path, resp.statusCode, text, headers);
    }
    if (text.trim() === "") return {};
    try {
        return JSON.parse(text);
    } catch (_e) {
        throw failure(`DigitalOcean ${method} ${path} answered with something that is not JSON`, "malformed", method, path, resp.statusCode, text, headers);
    }
}

/**
 * How long before a create a resource found by name still counts as made by
 * that create, when its response was lost (DigitalOcean's clock and ours
 * may differ). An older one is someone else's.
 */
const JUST_MADE_MS = 5 * 60 * 1000;

/**
 * Whether a resource created at createdAt (an ISO time) was made by a create
 * started at startedAt (ms): the owned test of a resource found by a name
 * the entity chose. A resource with the same name that someone else made
 * within JUST_MADE_MS of the create passes too; where a resource can carry
 * a per-instance marker (a tag, a random name part), test that instead.
 */
export function madeSince(createdAt: string | undefined, startedAt: number): boolean {
    const t = Date.parse(createdAt || "");
    return !isNaN(t) && t >= startedAt - JUST_MADE_MS;
}

/**
 * The field key of a response, which must be an object; a response
 * without it is garbled, and fails like one.
 */
export function field(resp: any, key: string, method: string, path: string): any {
    const v = resp ? resp[key] : undefined;
    if (v === null || v === undefined || typeof v !== "object") {
        throw malformed(method, path, resp, `without "${key}"`);
    }
    return v;
}

/** text with every value (raw, escaped as in JSON, or URL-encoded) replaced by (hidden). */
function scrub(text: string, values: string[]): string {
    let out = text;
    for (const v of values) out = out.split(v).join("(hidden)");
    return out;
}

/** The forms a secret value may take in a message: raw, escaped as in JSON, URL-encoded; longest first. */
function hiddenForms(hide: string[]): string[] {
    const forms = new Set<string>();
    for (const v of hide) {
        if (!v) continue;
        forms.add(v);
        forms.add(JSON.stringify(v).slice(1, -1));
        try {
            forms.add(encodeURIComponent(v));
        } catch (_e) {
            // a lone surrogate; the raw form is enough
        }
    }
    return [...forms].filter((f) => f).sort((a, b) => b.length - a.length);
}

/**
 * err with every value of hide replaced by (hidden): in an Error's message,
 * body and stack (and any other string property), or in a thrown string.
 * Another thrown value becomes an Error whose message is its scrubbed text.
 */
export function hideSecrets(err: unknown, hide: string[]): unknown {
    const values = hiddenForms(hide);
    if (values.length === 0) return err;
    if (typeof err === "string") return scrub(err, values);
    if (typeof err !== "object" || err === null) return new Error(scrub(String(err), values));
    const e = err as any;
    for (const k of new Set(["message", "body", "stack", ...Object.keys(e)])) {
        try {
            if (typeof e[k] === "string") e[k] = scrub(e[k], values);
        } catch (_e) {
            // a read-only property
        }
    }
    return err;
}

/** How request sends. */
export interface RequestOptions {
    /**
     * Secret values in the body (or path): replaced by (hidden) in every
     * error request throws, and in what its retries print, before either
     * is seen.
     */
    hide?: string[];
}

/**
 * Whether err is a 403 that Managed Agents' harness runtime answers now and
 * then to a request it answers the next time (seen live on 2026-12-04:
 * about one request in six, list, get, create, update and delete alike, with
 * "You are not authorized to perform this operation"). A 403 is a refusal,
 * so nothing was done and even a POST is safe to send again; a 403 that
 * stays (a token without the scope) still fails, after FLAKY_REFUSAL_RETRIES
 * retries (about a minute). Fewer retries would fail a real refusal faster,
 * but at one in six, 3 retries leave one request in 1296 failing, and a
 * lifecycle sends hundreds; 5 leave one in 46656.
 */
const FLAKY_REFUSAL_RETRIES = 5;

function isFlakyRefusal(err: unknown, path: string): boolean {
    const f = httpFailure(err);
    if (!f || f.kind !== "status" || f.status !== 403) return false;
    if (!path.startsWith("/v2/harness-runtime/") && path !== "/v2/harness-runtime") return false;
    return /not authorized to perform this operation/i.test(`${f.body} ${String(err)}`);
}

/**
 * Sends a request to the DigitalOcean API, retrying what is safe to retry:
 * rate limits and unavailability, and failures of requests that can be
 * sent twice. A POST whose response is lost is not retried.
 *
 * opts.hide names secret values the request carries: an API error may quote
 * the body, so each failure is scrubbed before it is retried (and printed)
 * or thrown.
 */
export function request(method: string, path: string, body?: unknown, opts: RequestOptions = {}): any {
    const hide = (opts.hide || []).filter((v) => typeof v === "string" && v !== "");
    const attempt = hide.length === 0 ? () => send(method, path, body) : () => {
        try {
            return send(method, path, body);
        } catch (e) {
            throw hideSecrets(e, hide);
        }
    };
    let refusals = 0;
    return retry(attempt, {
        attempts: 6,
        delayMs: 2000,
        maxDelayMs: 30000,
        when: (e) => isRetryable(e, method) || (isFlakyRefusal(e, path) && ++refusals <= FLAKY_REFUSAL_RETRIES),
        what: hide.length === 0 ? `DigitalOcean ${method} ${path}` : String(hideSecrets(`DigitalOcean ${method} ${path}`, hide)),
    });
}

/**
 * The items under key of a page of a list. DigitalOcean answers an empty
 * list with null under key (GET /v2/databases), or without key at all
 * (GET /v2/gen-ai/agents), in a page that still has its links or meta;
 * a page with neither is not a list.
 */
function pageItems(resp: any, key: string): any[] | undefined {
    if (!resp || typeof resp !== "object") return undefined;
    const items = resp[key];
    if (Array.isArray(items)) return items;
    if (key in resp && items === null) return [];
    const isPage = typeof resp.links === "object" || typeof resp.meta === "object" || "next_page_token" in resp;
    return items === undefined && isPage ? [] : undefined;
}

/**
 * The most pages listAll and listPages read. A list longer than that throws
 * rather than being cut short: callers look resources up by name before
 * they create or adopt one, and a missed item would be created twice.
 */
const MAX_PAGES = 100;

function tooLong(path: string): Error {
    return new Error(`DigitalOcean GET ${path} has more than ${MAX_PAGES} pages of 100 items; the list is too long to look through`);
}

/** Every item of a paginated list, the array key of each page. */
export function listAll(path: string, key: string): any[] {
    const out: any[] = [];
    const sep = path.includes("?") ? "&" : "?";
    for (let page = 1; ; page++) {
        if (page > MAX_PAGES) throw tooLong(path);
        const p = `${path}${sep}page=${page}&per_page=100`;
        const resp = request("GET", p);
        const items = pageItems(resp, key);
        if (!items) throw malformed("GET", p, resp, `without "${key}"`);
        out.push(...items);
        // DigitalOcean may page with fewer items than asked for; only the
        // next link says whether there are more.
        if (items.length === 0 || !resp.links?.pages?.next) break;
    }
    return out;
}

/**
 * Every item of a keyset-paged list, the array key of each page: lists that
 * page with page_size and page_token and say there is more with
 * next_page_token (listAll follows page/links paging instead).
 */
export function listPages(path: string, key: string): any[] {
    const out: any[] = [];
    const sep = path.includes("?") ? "&" : "?";
    let token = "";
    for (let page = 0; ; page++) {
        if (page >= MAX_PAGES) throw tooLong(path);
        const p = `${path}${sep}page_size=100${token ? `&page_token=${encodeURIComponent(token)}` : ""}`;
        const resp = request("GET", p);
        const items = pageItems(resp, key);
        if (!items) throw malformed("GET", p, resp, `without "${key}"`);
        out.push(...items);
        token = typeof resp.next_page_token === "string" ? resp.next_page_token : "";
        if (!token || items.length === 0) break;
    }
    return out;
}

/** The object under key of GET path, or nothing if DigitalOcean has none (404). */
export function getOrNone(path: string, key: string): any {
    let resp: any;
    try {
        resp = request("GET", path);
    } catch (e) {
        if (httpFailure(e)?.status === 404) return undefined;
        throw e;
    }
    return field(resp, key, "GET", path);
}

// ------------------------------------------------------- creates whose answer is lost

/**
 * Looks up to times times, delayMs apart, with find: the first thing found,
 * or nothing when a look answered that it isn't there. When every look
 * fails, the last failure is thrown: an unknown answer is not "absent".
 */
export function lookFor<T>(find: () => T | undefined | null, times: number, delayMs: number): T | undefined {
    let failure: unknown;
    let answered = false;
    for (let i = 0; i < times; i++) {
        if (i > 0) sleep(delayMs);
        try {
            const r = find();
            if (r !== undefined && r !== null) return r;
            answered = true;
        } catch (e) {
            failure = e;
        }
    }
    if (!answered && failure !== undefined) throw failure;
    return undefined;
}

/**
 * What a create whose answer was lost leaves in an entity's state until it
 * is resolved (an entity's State extends it). Both are set together by
 * createOnce, and cleared when the resource is found or made.
 */
export interface PendingCreate {
    /** When a create whose outcome is unknown was sent (ms). */
    create_sent?: number;
    /** What that create sent, as the caller digests it (CreateOnce.digest), to record when it is found. */
    pending_digest?: string;
}

/** How createOnce and findPending find what a create made. */
export interface FindCreated<T> {
    /**
     * The resources that may be the one the create makes: by the name the
     * create gives it, or by a marker it carries. Throws when the lookup
     * fails (an unknown answer is never taken as "absent").
     */
    find: () => T[] | T | undefined | null;
    /**
     * Whether r is the one a create sent at sentAt (ms) made, not someone
     * else's: it carries the instance's marker, or (found by name) it was
     * made since, `madeSince(r.created_at, sentAt)`.
     */
    owned: (r: T, sentAt: number) => boolean;
}

/** What createOnce needs. */
export interface CreateOnce<T> extends FindCreated<T> {
    /** What is created, for messages. */
    what: string;
    /** Sends the create; its failures throw (send with request, which retries what is safe). */
    post: () => T;
    /**
     * A digest of what post sends (the caller's: settings, keyed secret
     * values). Kept as state.pending_digest while the create is pending, and
     * returned with what it made, so the entity records what was sent, not
     * what the definition says by the time it is found.
     */
    digest?: string;
    /**
     * Whether one find finds before any create is sent is someone else's,
     * used as it is (adopted). Default true. False skips that look: for
     * resources found by marker, or names the entity has just checked free.
     */
    adopt?: boolean;
}

/** What createOnce found or made. */
export interface Created<T> {
    /** The resource; nothing while pending. */
    resource?: T;
    /** Whether it existed before the entity: someone else's, never changed, and left in place on delete. */
    adopted: boolean;
    /** Whether the create's outcome is still unknown: state.create_sent is set, and the step must not throw. */
    pending: boolean;
    /** The digest of what made resource: CreateOnce.digest, or the pending create's. */
    digest?: string;
}

/** find's answer as a list. */
function candidates<T>(spec: FindCreated<T>): T[] {
    const r = spec.find();
    if (r === undefined || r === null) return [];
    return (Array.isArray(r) ? r : [r]).filter((x) => x !== undefined && x !== null);
}

/** Clears what a pending create left in state (see PendingCreate). */
export function clearPending(state: PendingCreate): void {
    state.create_sent = undefined;
    state.pending_digest = undefined;
}

/**
 * Creates a resource without making it twice when the create's answer is
 * lost, and without taking someone else's for the entity's own. Call it
 * from create() and update() only, never from checkReadiness (which only
 * looks, with findPending): a readiness check that isn't ready keeps no
 * state, so a create sent from one is sent again by the next.
 *
 * - No create pending: with adopt (the default), a resource find finds is
 *   someone else's, and is adopted. Else the create is sent.
 * - A create whose outcome is unknown (isAmbiguous) is looked for a few
 *   times. When the looks answer it isn't there, it is sent once more.
 *   Not found after that (or when no look got an answer), this doesn't
 *   throw (a throwing step keeps no state, and the next would send the
 *   create again and take what the first made for someone else's): it sets
 *   state.create_sent and state.pending_digest and returns pending.
 * - A create pending (state.create_sent): it is looked for. One owned is
 *   the entity's own, made by what was sent (digest: state.pending_digest).
 *   When the looks answer it is absent, the create is sent again; when
 *   every look fails, the failure is thrown (state keeps the marker).
 *
 * ```typescript
 * const { resource, adopted, pending, digest } = createOnce(this.state, {
 *     what: `registry ${name}`,
 *     find: () => listAll("/v2/things", "things").filter((t) => t.name === name),
 *     owned: (t, sentAt) => madeSince(t.created_at, sentAt),
 *     post: () => field(request("POST", "/v2/things", body, { hide: [token] }), "thing", "POST", "/v2/things"),
 *     digest: sentDigest,
 * });
 * if (pending) return;                   // the readiness check looks for it (findPending)
 * this.state.id = resource.id;
 * this.state.existing = adopted || undefined;
 * if (!adopted) this.state.sent_digest = digest;
 * ```
 */
export function createOnce<T>(state: PendingCreate, spec: CreateOnce<T>): Created<T> {
    const adopt = spec.adopt ?? true;
    if (state.create_sent != null) {
        const sentAt = state.create_sent;
        let others = false;
        // Throws when no look gets an answer: the create may have worked.
        const found = lookFor(() => {
            const list = candidates(spec);
            const own = list.find((r) => spec.owned(r, sentAt));
            if (own === undefined && list.length > 0) others = true;
            return own;
        }, 3, 5000);
        if (found !== undefined) {
            const digest = state.pending_digest;
            clearPending(state);
            cli.output(`Found ${spec.what}, which a create whose answer was lost made`);
            return { resource: found, adopted: false, pending: false, digest };
        }
        clearPending(state);
        if (others && adopt) {
            const existing = candidates(spec)[0];
            if (existing !== undefined) return { resource: existing, adopted: true, pending: false };
        }
        cli.output(`${spec.what} was never made; creating it again`);
    } else if (adopt) {
        const existing = candidates(spec)[0];
        if (existing !== undefined) return { resource: existing, adopted: true, pending: false };
    }
    return sendCreate(state, spec);
}

/**
 * Sends the create, and when its outcome is unknown looks for what it made.
 * When the looks answer that nothing was made, it is sent once more (a
 * create that failed before reaching DigitalOcean is then done within the
 * step); when that one's outcome is unknown too, or every look failed, the
 * create is left pending.
 */
function sendCreate<T>(state: PendingCreate, spec: CreateOnce<T>): Created<T> {
    let firstSent: number | undefined;
    for (let round = 0; ; round++) {
        const sentAt = Date.now();
        if (firstSent === undefined) firstSent = sentAt;
        let failure: unknown;
        try {
            const made = spec.post();
            clearPending(state);
            return { resource: made, adopted: false, pending: false, digest: spec.digest };
        } catch (e) {
            failure = e;
        }
        const why = failure instanceof Error ? failure.message.split("\n")[0] : String(failure);
        if (!isAmbiguous(failure)) {
            // The first send's outcome is unknown: this one may fail (a name
            // in use, a quota) because that one worked. Left pending, it is
            // looked for, and sent again by an update only if never found.
            if (round === 0) throw failure;
            return leavePending(state, spec, firstSent, `sending it again failed (${why})`);
        }
        sleep(2000);
        let found: T | undefined;
        let answered = true;
        try {
            // Owned since the first send: the second may find what the first made.
            found = lookFor(() => candidates(spec).find((r) => spec.owned(r, firstSent!)), 3, 2000);
        } catch (_e) {
            answered = false; // the lookups fail too; the next step looks again
        }
        if (found !== undefined) {
            clearPending(state);
            cli.output(`Creating ${spec.what} failed midway (${why}), but it was created`);
            return { resource: found, adopted: false, pending: false, digest: spec.digest };
        }
        if (!answered || round > 0) return leavePending(state, spec, firstSent, `it failed midway (${why})`);
        cli.output(`Creating ${spec.what} failed midway (${why}), and it isn't there; sending it again`);
    }
}

/** Marks a create pending in state (see createOnce), and says so. */
function leavePending<T>(state: PendingCreate, spec: CreateOnce<T>, sentAt: number, why: string): Created<T> {
    state.create_sent = sentAt;
    state.pending_digest = spec.digest;
    cli.output(`Creating ${spec.what}: ${why}; it isn't listed yet, so the readiness check looks for it ` +
        "(and the next update sends it again if it never is)");
    return { adopted: false, pending: true };
}

/** How long findPending looks. */
export interface PendingLooks {
    /** Looks in all (default 2). A delete looks longer: what it doesn't find is left behind. */
    looks?: number;
    /** The wait between two looks (default 5000). */
    delayMs?: number;
}

/**
 * Every resource the pending create (state.create_sent) made, as find
 * lists them and owned accepts: for the readiness check (which only looks,
 * and never sends a create), and for a delete, which deletes each (a create
 * sent again after the looks answered "absent" may have made a second).
 * Empty when no create is pending, or when every look answered that there
 * is none. Throws when no look got an answer. It changes no state: the
 * caller records what it found, and then calls clearPending; the digest of
 * what was sent is state.pending_digest.
 *
 * ```typescript
 * override checkReadiness(): boolean {
 *     if (this.state.create_sent != null) {
 *         let found: any[];
 *         try { found = findPending(this.state, this.lookup()); } catch (_e) { return false; }
 *         if (found.length === 0) return false;        // an update creates it again
 *         this.record(found[0]);
 *         this.state.sent_digest = this.state.pending_digest;
 *         clearPending(this.state);
 *     }
 *     ...
 * }
 * override delete(): void {
 *     for (const r of findPending(this.state, this.lookup(), { looks: 9, delayMs: 10000 })) deleteIfExists(() => ...);
 *     clearPending(this.state);
 *     ...
 * }
 * ```
 */
export function findPending<T>(state: PendingCreate, spec: FindCreated<T>, opts: PendingLooks = {}): T[] {
    const sentAt = state.create_sent;
    if (sentAt == null) return [];
    const found = lookFor(() => {
        const own = candidates(spec).filter((r) => spec.owned(r, sentAt));
        return own.length > 0 ? own : undefined;
    }, Math.max(1, opts.looks ?? 2), opts.delayMs ?? 5000);
    return found ?? [];
}

// ------------------------------------------------------------------ secrets

/**
 * What a secret store's error says when the secret isn't there: monk's
 * secret.get says "Secret \"x\" not found or invalid", its secret.remove
 * "could not find secret 'x'".
 */
const MISSING = /not found|could not find secret|does not exist|no such secret/i;

/**
 * The value of a secret the definition names; one that is missing, empty or
 * can't be read fails with its name (never a value) and what it is for.
 */
export function secretValue(ref: string, what: string): string {
    let v: string | undefined;
    try {
        v = secret.get(ref);
    } catch (_e) {
        v = undefined;
    }
    if (!v) throw new Error(`Secret ${ref} (${what}) is missing or empty; set it and list it in permitted-secrets`);
    return v;
}

/**
 * The value of a secret the entity writes, or nothing if it is confirmed
 * missing (not found, or empty). Any other failure (a secret not in
 * permitted-secrets, the store failing) throws: it says nothing of whether
 * the secret is there.
 */
export function storedSecret(ref: string): string | undefined {
    let v: string | undefined;
    try {
        v = secret.get(ref);
    } catch (e) {
        const why = e instanceof Error ? e.message : String(e);
        if (MISSING.test(why)) return undefined;
        throw new Error(`Reading secret ${ref} failed: ${why}`);
    }
    return v ? v : undefined;
}

/**
 * Removes a secret, if it is there: one not found counts as removed; any
 * other failure throws.
 */
export function removeSecret(ref: string | undefined): void {
    if (!ref) return;
    try {
        secret.remove(ref);
    } catch (e) {
        const why = e instanceof Error ? e.message : String(e);
        if (MISSING.test(why)) return;
        throw new Error(`Removing secret ${ref} failed: ${why}`);
    }
}
