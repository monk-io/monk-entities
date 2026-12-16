// Helpers the Managed Agents entities (Harness Runtime and Action Gateway)
// share: updates whose response is lost, secrets put into manifests, and
// keyed digests of what was sent. Creates whose response is lost, and
// reading and writing secrets, are monkec/digitalocean's (createOnce,
// findPending, secretValue, storedSecret, removeSecret).
import cli from "cli";
import secret from "secret";
import crypto from "crypto";
import { isAmbiguous, ensureOwned } from "monkec/resilience";
import {
    request, field, getOrNone, madeSince, secretValue, storedSecret, removeSecret, createOnce, FindCreated, CreateOnce, Created, PendingCreate,
} from "monkec/digitalocean";

/**
 * Why every entity here overrides isIdempotentUpdateEnabled to return
 * false: what an update compares isn't all in the definition. Drift (a
 * resource deleted or changed outside Monk) and secret values (a rotated
 * key, a manifest's `${secret:…}`) change nothing in it, so a skipped
 * update would never apply them. Update reads what is there, compares it
 * with what it would send, and sends nothing when nothing changed.
 */
export function compareOnEveryUpdate(): boolean {
    return false;
}

/** The ID (or name) an action needs; fails as `No <what> yet` before it is created. */
export function requireId(id: string | undefined, what: string): string {
    if (!id) throw new Error(`No ${what} yet`);
    return id;
}

/**
 * How createOnce and findPending find a resource the entity names itself
 * (find: those with the name), when the resource can carry no marker of
 * the instance: one made since the create was sent is the create's.
 */
export function byName<T>(find: () => T | T[] | undefined | null, createdAt: (r: T) => string | undefined): FindCreated<T> {
    return { find, owned: (r, sentAt) => madeSince(createdAt(r), sentAt) };
}

/** What ownedOnce needs: createOnce's spec, and the adoption rule's settings. */
export interface OwnedOnce<T> extends CreateOnce<T> {
    /** The entity's path, for messages and the rule (none of these resources carries it). */
    owner: string;
    /** The definition's adopt: use a resource someone else made, as it is. */
    adopt?: boolean;
    /** State records the resource as the entity's own: made by an earlier version, before this rule. */
    ownedBefore?: boolean;
}

/**
 * createOnce under the adoption rule (doc/resilience.md, "Resources that
 * exist already"). None of these resources can carry an owner marker, so
 * ownership is state-only: a resource find finds before a create is sent
 * is someone else's, refused (ForeignResourceError, which says adopt:
 * true) unless the definition sets adopt, and then adopted (Created.adopted:
 * never changed, left in place on delete); unless ownedBefore says it is
 * the entity's. A create pending in state (state.create_sent) is left to
 * createOnce, which takes as the entity's only one made since that create
 * was sent; a create whose answer is lost is looked for the same way.
 */
export function ownedOnce<T>(state: PendingCreate, spec: OwnedOnce<T>): Created<T> {
    let made: Created<T> | undefined;
    const { resource, existing } = ensureOwned<any>({
        what: spec.what,
        owner: spec.owner,
        adopt: spec.adopt,
        ownedBefore: spec.ownedBefore,
        find: () => {
            if (state.create_sent != null) return undefined;
            const r = spec.find();
            return Array.isArray(r) ? r[0] : r;
        },
        create: () => {
            made = createOnce(state, { ...spec, adopt: false });
            return made.resource ?? null;
        },
    });
    if (made) return made;
    return { resource, adopted: existing, pending: false };
}

/** Whether a value sent shows in what the API answers: each field of an object, the whole of anything else. */
function shows(sent: any, shown: any): boolean {
    if (sent !== null && typeof sent === "object" && !Array.isArray(sent)) {
        if (shown === null || typeof shown !== "object") return false;
        return Object.keys(sent).every((k) => shows(sent[k], shown[k]));
    }
    return JSON.stringify(sent ?? null) === JSON.stringify(shown ?? null);
}

/**
 * Sends a PATCH of path, answered with the resource under key, so that one
 * whose answer is lost is neither lost nor taken as applied when it wasn't
 * (an updated_at that moved may be someone else's edit). The resource read
 * again (after) is compared with what was sent, and with what it was
 * (before): a PATCH applies whole, so when every field sent that it shows
 * has the value sent, and one of them changed, it was applied, the
 * write-only fields (writeOnly: what no answer returns, secret material)
 * with them. Otherwise (fields that don't show, or only write-only ones
 * sent) the PATCH, which sets the same values again, is sent once more.
 * secrets (values in the patch) are hidden from what fails.
 */
export function patchOnce(path: string, key: string, patch: any, before: any, writeOnly: string[] = [], secrets: string[] = []): any {
    const send = () => field(request("PATCH", path, patch, { hide: secrets }), key, "PATCH", path);
    try {
        return send();
    } catch (e) {
        if (!isAmbiguous(e)) throw e;
        const after = getOrNone(path, key);
        if (!after) throw e;
        const visible = Object.keys(patch).filter((k) => !writeOnly.includes(k));
        const shown = visible.every((k) => shows(patch[k], after[k]));
        const changed = visible.some((k) => !shows(patch[k], before?.[k]));
        if (shown && (changed || visible.length === Object.keys(patch).length)) {
            cli.output("The update failed midway, but it was applied");
            return after;
        }
        cli.output("The update failed midway; sending it again");
        return send();
    }
}

// ------------------------------------------------------------------ secrets

const PLACEHOLDER = /\$\{secret:([A-Za-z0-9._-]+)\}/g;

/** The secrets a spec's placeholders name, each once. */
function secretsNamed(yaml: string): string[] {
    const out: string[] = [];
    const re = new RegExp(PLACEHOLDER.source, "g");
    let m: RegExpExecArray | null;
    while ((m = re.exec(yaml)) !== null) if (!out.includes(m[1])) out.push(m[1]);
    return out;
}

/** A line whose value is a placeholder and nothing else: `key: ${secret:x}`, `- ${secret:x}`, `- key: ${secret:x}`; a comment may follow. */
const WHOLE_VALUE = /^\s*(?:-\s+)*(?:(?:[A-Za-z0-9_][A-Za-z0-9_.\/-]*|"[^"\\]*"|'[^']*')\s*:\s+|-\s+)\$\{secret:[A-Za-z0-9._-]+\}\s*(?:#.*)?$/;

/** Tags and anchors a node may start with (`!!str `, `&a `, `!t &a `). */
const PROPS = String.raw`(?:[!&][^\s]*\s+)*`;

/** A line that starts a block scalar (`key: |`, `- >-`, `key: !!str |`, `key: &a >` and the like). */
const BLOCK_START = new RegExp(String.raw`(?:^\s*|:\s+|-\s+)${PROPS}[|>][-+0-9]*\s*(?:#.*)?$`);

/**
 * A line's key or sequence entry and the value after it: the column of the
 * node a plain value continues under (the key's, else the last dash's),
 * and the value's text (tags and anchors dropped). Nothing for a line that
 * has neither (a comment, a continuation, a bare scalar).
 */
function valueOf(line: string): { owner: number; value: string } | undefined {
    let i = line.length - line.trimStart().length;
    let owner = -1;
    while (line[i] === "-" && (i + 1 === line.length || line[i + 1] === " " || line[i + 1] === "\t")) {
        owner = i;
        i++;
        while (line[i] === " " || line[i] === "\t") i++;
    }
    const rest = line.slice(i);
    const key = rest.match(/^(?:"(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[^\s#"'\[\]{},][^#]*?)\s*:(?:\s+|$)/);
    if (key) {
        owner = i;
        i += key[0].length;
    } else if (owner < 0) {
        return undefined;
    }
    const value = line.slice(i).replace(new RegExp(`^${PROPS}`), "").trim();
    return { owner, value };
}

/** Whether a value (from valueOf) is a plain scalar, which may go on over more-indented lines. */
function plain(value: string): boolean {
    return value !== "" && !/^(?:#|["'\[{|>*!&])/.test(value);
}

type Quote = "" | "\"" | "'";

/**
 * The quote a line leaves open (a quoted scalar that goes on to the next
 * line), given the one open when it starts. A quote opens only where a
 * scalar starts: at the line's start, after `- `, `key: `, a tag or anchor,
 * or `[`, `{` and `,` in a flow collection.
 */
function quoteAfter(line: string, open: Quote): Quote {
    let q = open;
    let atStart = true;
    let depth = 0;
    for (let i = 0; i < line.length; i++) {
        const c = line[i];
        if (q === "\"") {
            if (c === "\\") i++;
            else if (c === "\"") { q = ""; atStart = false; }
            continue;
        }
        if (q === "'") {
            if (c === "'" && line[i + 1] === "'") i++;
            else if (c === "'") { q = ""; atStart = false; }
            continue;
        }
        if (c === " " || c === "\t") continue;
        if (c === "#" && (i === 0 || line[i - 1] === " " || line[i - 1] === "\t")) break;
        if (atStart && (c === "\"" || c === "'")) { q = c; continue; }
        if (atStart && (c === "!" || c === "&")) {
            while (i + 1 < line.length && line[i + 1] !== " " && line[i + 1] !== "\t") i++;
            continue;
        }
        if (atStart && c === "-" && (i + 1 === line.length || line[i + 1] === " ")) continue;
        if ((atStart || depth > 0) && (c === "[" || c === "{")) { depth++; atStart = true; continue; }
        if (depth > 0 && c === ",") { atStart = true; continue; }
        if (depth > 0 && (c === "]" || c === "}")) { depth--; atStart = false; continue; }
        if (c === ":" && (i + 1 === line.length || line[i + 1] === " " || line[i + 1] === "\t" || (depth > 0 && ",]}".includes(line[i + 1])))) {
            atStart = true;
            continue;
        }
        atStart = false;
    }
    return q;
}

/** A string as a YAML double-quoted scalar: JSON's escapes, with YAML's other line breaks and non-printables escaped too. */
function yamlQuoted(v: string): string {
    return JSON.stringify(v).replace(/[\u007f-\u009f\u2028\u2029\ufeff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

/** An environment spec with its secret values put in. */
interface WithSecrets {
    /** The spec as it is sent, the values in it. */
    text: string;
    /** The values, by secret name. */
    values: Record<string, string>;
}

/**
 * An environment spec (YAML) with each `${secret:<name>}` replaced by the
 * secret's value, as a double-quoted YAML scalar. A placeholder must be a
 * whole plain value (`key: ${secret:x}`): one in a quoted string (one that
 * spans lines included), a block scalar (tagged or anchored too), a plain
 * scalar that goes on over lines, or a flow collection, or with other text
 * around it, is refused,
 * naming the placeholder, as the value put there wouldn't be what was
 * meant (or valid YAML). The definition, and so Monk's state, keeps only
 * the placeholders.
 */
export function withSecrets(yaml: string, what: string): WithSecrets {
    const values: Record<string, string> = {};
    const names = secretsNamed(yaml);
    if (names.length === 0) return { text: yaml, values };
    const lines = yaml.split("\n");
    const has = (i: number) => lines[i].includes("${secret:");
    let blockIndent = -1; // the indent of the line that started the block scalar being read
    let quote: Quote = ""; // the quote of a quoted scalar that goes on over lines
    let plainOwner = -1; // the column of the node a plain scalar being read is the value of
    let plainFirst = -1; // the line that plain scalar started on
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const indent = line.length - line.trimStart().length;
        const blank = line.trim() === "" || line.trimStart().startsWith("#");
        if (quote) {
            // Inside a quoted scalar that started on an earlier line.
            if (has(i)) throw misplaced(lines[i], i, what);
            quote = quoteAfter(line, quote);
            continue;
        }
        if (blockIndent >= 0) {
            if (line.trim() === "" || indent > blockIndent) {
                if (has(i)) throw misplaced(line, i, what);
                continue;
            }
            blockIndent = -1;
        }
        if (plainOwner >= 0) {
            if (blank) continue;
            if (indent > plainOwner) {
                // A plain scalar going on: no placeholder in it, nor on its first line.
                if (has(i)) throw misplaced(line, i, what);
                if (has(plainFirst)) throw misplaced(lines[plainFirst], plainFirst, what);
                continue;
            }
            plainOwner = -1;
        }
        if (has(i) && !WHOLE_VALUE.test(line)) throw misplaced(line, i, what);
        if (blank) continue;
        if (BLOCK_START.test(line.replace(/\s+$/, ""))) {
            blockIndent = indent;
            continue;
        }
        quote = quoteAfter(line, "");
        if (quote) {
            if (has(i)) throw misplaced(line, i, what);
            continue;
        }
        const v = valueOf(line);
        if (v && plain(v.value)) {
            plainOwner = v.owner;
            plainFirst = i;
        }
    }
    // Values are read first: a throw inside replace's callback loses its message.
    for (const name of names) values[name] = secretValue(name, `${what} placeholder`);
    const text = yaml.replace(PLACEHOLDER, (_m, name) => yamlQuoted(values[name]));
    return { text, values };
}

function misplaced(line: string, i: number, what: string): Error {
    const ph = (line.match(new RegExp(PLACEHOLDER.source)) || ["${secret:…}"])[0];
    return new Error(`${ph} on line ${i + 1} of ${what} must be a whole value on its own (key: ${ph}), ` +
        "not in a quoted string, a block scalar or a flow collection, or with other text");
}

// ------------------------------------------------------------------ digests

/** The state a digest keeps: the random key secret values are hashed with, or the secret holding it. */
interface Digesting {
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
 * secret values: manifests with their placeholders) as it is, and the secret values hashed with the entity's
 * random key (see digestKey: in state, or in the secret keyRef names), so
 * neither state nor a name made from a digest gives away a plain hash of a
 * secret.
 */
export function digest(state: Digesting, plain: unknown, secrets: Record<string, string> = {}, keyRef?: string): string {
    const key = digestKey(state, keyRef);
    const entries = Object.keys(secrets).sort().map((k) => [k, secrets[k]]);
    const keyed = entries.length === 0 ? "" : crypto.sha256(`${key}\n${crypto.sha256(`${key}\n${JSON.stringify(entries)}`)}`);
    return crypto.sha256(`${key}\n${keyed}\n${JSON.stringify(plain ?? null)}`).slice(0, 16);
}

/** A name the entity cleaned to letters, digits and -, for default secret names. */
export function slug(name: string, fallback: string): string {
    const s = name.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "");
    return s || fallback;
}
