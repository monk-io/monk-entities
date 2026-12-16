import { MonkEntity } from "monkec/base";
import { deleteIfExists, httpFailure, isAmbiguous } from "monkec/resilience";
import secret from "secret";
import cli from "cli";
import { request, field, listAll, madeSince, lookFor, findPending, clearPending, removeSecret, storedSecret, FindCreated, PendingCreate } from "monkec/digitalocean";
import { DEFAULT_ACCESS_KEY_SECRET, DEFAULT_SECRET_KEY_SECRET } from "./do-s3-base.ts";

/** What a key may do with a bucket. */
export interface Grant {
    /** @description Bucket name; empty for all buckets */
    bucket: string;
    /** @description read, readwrite or fullaccess */
    permission: string;
}

export interface DOSpacesKeysDefinition {
    /**
     * @description Name of the key (default: one naming the Monk instance,
     * with a random part kept in state, so this instance's keys are told
     * from any other's by name)
     */
    name?: string;
    /** @description What the key may do (default: full access to all buckets) */
    grants?: Grant[];
    /** @description Secret the access key ID is written to (default do-spaces-access-key); list it in permitted-secrets */
    access_key_secret_ref?: string;
    /** @description Secret the secret key is written to (default do-spaces-secret-key); list it in permitted-secrets */
    secret_key_secret_ref?: string;
}

export interface DOSpacesKeysState extends PendingCreate {
    /** @description The access key ID, which is DigitalOcean's ID for the key (same as access_key) */
    id?: string;
    /** @description The access key ID, for S3-compatible access */
    access_key?: string;
    /** @description The key's name */
    name?: string;
    /** @description Secret holding the access key ID */
    access_key_secret?: string;
    /** @description Secret holding the secret key */
    secret_key_secret?: string;
    /** @description No longer used: cleared on create and delete; kept so state written by older versions still loads */
    existing?: boolean;
    /** @description The random part of the default key name, made on the first create (unset when the definition names the key) */
    name_marker?: string;
    /** @description Another instance's live key the access key secret was last found to hold; updates aren't run again just for it */
    others_key?: string;
}

// adoption: none, a Spaces key's secret is only in the answer to its
// create, so a key someone else made can't be used: every create makes a
// new key, and the keys found by name are only ones this instance's lost
// creates made. state.existing, which older versions set on every key they
// made, is not read: such a key is this entity's, kept by update and
// deleted by delete, as before.
const KEYS = "/v2/spaces/keys";

/** A random part for a default key name: 8 lowercase letters and digits. */
function randomMarker(): string {
    let m = "";
    try {
        m = String(secret.randString(16) || "").toLowerCase().replace(/[^a-z0-9]/g, "");
    } catch (_e) {
        // no generator; fall back below
    }
    while (m.length < 8) m += Math.random().toString(36).slice(2);
    return m.slice(0, 8);
}

function grantsKey(grants: any[]): string {
    // DigitalOcean leaves bucket out of an all-buckets grant it answers
    // with ([{ permission: "fullaccess" }]); it is sent as "".
    return JSON.stringify((grants || []).map((g) => `${g.bucket ?? ""}:${g.permission}`).sort());
}

/**
 * The name a key should have: the definition's; else the default, which
 * names the instance (path) and carries its random part. A key an older
 * version made (no random part, and no secrets in state) keeps the name it
 * has (state.name, recorded by the first update): that version named it
 * monk-spaces-full-access-<time>.
 */
export function keyNameFor(
    definitionName: string | undefined,
    path: string | undefined,
    state: { name_marker?: string; name?: string; access_key_secret?: string },
): string {
    if (definitionName) return definitionName;
    if (!state.name_marker && !state.access_key_secret && state.name) return state.name;
    const marker = state.name_marker ? `-${state.name_marker}` : "";
    const base = `monk-${String(path || "spaces-keys").replace(/[^A-Za-z0-9_-]/g, "-")}`;
    // DigitalOcean takes key names of 3 to 128 characters.
    return `${base.slice(0, 128 - marker.length)}${marker}`;
}

/**
 * The secrets a key was written to, by its state. State from older
 * versions names none: they wrote the default secrets.
 */
export function keySecrets(state: { access_key_secret?: string; secret_key_secret?: string }): [string, string] {
    if (!state.access_key_secret) return [DEFAULT_ACCESS_KEY_SECRET, DEFAULT_SECRET_KEY_SECRET];
    return [state.access_key_secret, state.secret_key_secret || DEFAULT_SECRET_KEY_SECRET];
}

/**
 * @description DigitalOcean Spaces Keys entity.
 * A Spaces access key, written to two secrets for S3-compatible access:
 * the access key ID to `access_key_secret_ref` and the secret key to
 * `secret_key_secret_ref` (by default `do-spaces-access-key` and
 * `do-spaces-secret-key`, which digitalocean-spaces/bucket reads).
 *
 * ## Secrets
 * - Writes: the access key ID and the secret key, to the two secrets above
 *
 * ## A create whose answer is lost
 * The secret key is only in the create's response, so a key whose create
 * answer was lost is useless: it is looked for (a few times, as listing may
 * lag), deleted, and made again. One not found yet is remembered
 * (state.create_sent) and looked for, and deleted, by the next update and
 * by delete. A key is this instance's by its name when the name is the
 * default (which carries a random part); a name from the definition is
 * shared by anyone who uses it, so then a key is taken to be this
 * instance's only if it was made since the create was sent (within a few
 * minutes): another key of that name made in that window would be
 * deleted too.
 *
 * ## Secrets shared by name
 * Two instances on the same secret names (the defaults, say) overwrite each
 * other's secrets: the last one made wins. Delete removes the secrets only
 * while the access key secret still holds this instance's key, so deleting
 * one instance leaves another's keys in place.
 *
 * ## State Fields for Composition
 * - `state.access_key` - Access key ID
 * - `state.access_key_secret` / `state.secret_key_secret` - the secrets' names
 */
export class SpacesKeys extends MonkEntity<DOSpacesKeysDefinition, DOSpacesKeysState> {
    static readonly readiness = { period: 5, initialDelay: 1, attempts: 10 };

    private keyName(): string {
        return keyNameFor(this.definition.name, this.path, this.state);
    }

    private grants(): Grant[] {
        const g = this.definition.grants;
        if (!g || g.length === 0) return [{ bucket: "", permission: "fullaccess" }];
        for (const x of g) {
            if (!["read", "readwrite", "fullaccess"].includes(x.permission)) {
                throw new Error(`grant permission must be read, readwrite or fullaccess, not ${x.permission}`);
            }
        }
        const all = g.map((x) => ({ bucket: x.bucket || "", permission: x.permission }));
        // Full access to all buckets covers every other grant, and
        // DigitalOcean keeps only it: compared with what it answers, the
        // others would replace the key on every update.
        const full = all.find((x) => x.bucket === "" && x.permission === "fullaccess");
        return full ? [full] : all;
    }

    private accessSecret(): string {
        return this.definition.access_key_secret_ref || DEFAULT_ACCESS_KEY_SECRET;
    }

    private secretSecret(): string {
        return this.definition.secret_key_secret_ref || DEFAULT_SECRET_KEY_SECRET;
    }

    /** Keys with this instance's key name. */
    private findByName(): any[] {
        const name = this.keyName();
        return listAll(`${KEYS}?name=${encodeURIComponent(name)}`, "keys").filter((k: any) => k.name === name);
    }

    /**
     * How a key a lost create made is found: by this instance's key name;
     * with the default name (random part and all) every one is this
     * instance's, with a name from the definition one made since the create
     * was sent. The key in state is never one.
     */
    private lookup(): FindCreated<any> {
        const marked = !this.definition.name && !!this.state.name_marker;
        return {
            find: () => this.findByName().filter((k: any) => k.access_key !== this.state.id),
            owned: (k: any, sentAt: number) => marked || madeSince(k.created_at, sentAt),
        };
    }

    /** Deletes keys; says how many. */
    private deleteKeys(keys: any[]): void {
        for (const k of keys) deleteIfExists(() => request("DELETE", `${KEYS}/${encodeURIComponent(k.access_key)}`));
        if (keys.length > 0) cli.output(`Deleted ${keys.length} Spaces key(s) whose create answer was lost (their secret is only in that answer)`);
    }

    /**
     * Deletes the keys a create whose answer was lost made (state.create_sent),
     * looked for looks times, delayMs apart, then forgets that create. Throws
     * (keeping it) when no look gets an answer.
     */
    private removeLost(looks: number, delayMs: number): void {
        if (this.state.create_sent == null) return;
        this.deleteKeys(findPending(this.state, this.lookup(), { looks, delayMs }));
        clearPending(this.state);
    }

    /**
     * Updates aren't skipped while a create whose answer was lost is
     * pending (the update is what looks for it, and sends it again), nor
     * while the access key secret doesn't hold this key (the update repairs
     * a write of the secrets that failed midway).
     */
    protected override isIdempotentUpdateEnabled(): boolean {
        if (this.state.create_sent != null) return false;
        if (!this.state.access_key_secret) return true;
        const held = this.heldKey();
        return held === null || held === this.state.access_key || (held !== undefined && held === this.state.others_key);
    }

    /**
     * Keys this instance's lost create made since sentAt, looked for 3
     * times 5s apart (listing may lag); undefined when none shows. Kept out
     * of create: goja misreads a catch parameter in a function where any
     * arrow function uses `this`.
     */
    private lookForOwn(sentAt: number): any[] | undefined {
        return lookFor(() => {
            const own = this.lookup().find().filter((k: any) => this.lookup().owned(k, sentAt));
            return own.length > 0 ? own : undefined;
        }, 3, 5000);
    }

    override create(): void {
        const grants = this.grants();
        if (!this.definition.name && !this.state.name_marker) this.state.name_marker = randomMarker();
        // A key an earlier create made but whose answer was lost: deleted
        // before another is made (its secret is gone).
        this.removeLost(2, 5000);
        const name = this.keyName();
        const body = { name, grants };
        let key: any;
        let firstSent: number | undefined;
        let unfound = false;
        for (let attempt = 1; ; attempt++) {
            const sentAt = Date.now();
            try {
                key = field(request("POST", KEYS, body), "key", "POST", KEYS);
                break;
            } catch (e) {
                const why = e instanceof Error ? e.message.split("\n")[0] : String(e);
                if (firstSent === undefined) {
                    if (!isAmbiguous(e)) throw e;
                    firstSent = sentAt;
                } else if (!isAmbiguous(e)) {
                    // The first create may have made a key: it must be found
                    // and deleted later, so this doesn't throw.
                    return this.leavePending(firstSent, `making it again failed (${why})`);
                }
                // The key may have been made, but its secret is only in the
                // lost answer: look for it (listing may lag), delete it, and
                // make another.
                let found: any[] | undefined;
                try {
                    found = this.lookForOwn(firstSent);
                } catch (_e) {
                    return this.leavePending(firstSent, `it failed midway (${why}), and the keys can't be listed`);
                }
                if (found) this.deleteKeys(found);
                else unfound = true;
                if (attempt >= 3) return this.leavePending(firstSent, `it failed midway ${attempt} times (${why})`);
                cli.output(`Creating Spaces key ${name} failed midway (${why}); making it again`);
            }
        }
        if (!key.access_key || !key.secret_key) throw new Error("DigitalOcean made a Spaces key but sent no secret for it");
        // A lost create that wasn't found yet may still show: the next update
        // and delete look for it (owned keys other than this one).
        if (unfound) this.state.create_sent = firstSent;
        else clearPending(this.state);
        this.state.id = key.access_key;
        this.state.access_key = key.access_key;
        this.state.name = key.name ?? name;
        this.state.existing = undefined;
        try {
            secret.set(this.accessSecret(), key.access_key);
            secret.set(this.secretSecret(), key.secret_key);
        } catch (e) {
            // State isn't saved when create throws, so the key would leak.
            deleteIfExists(() => request("DELETE", `${KEYS}/${encodeURIComponent(key.access_key)}`));
            throw e;
        }
        this.state.access_key_secret = this.accessSecret();
        this.state.secret_key_secret = this.secretSecret();
        cli.output(`Created Spaces key ${this.state.name}; written to secrets ${this.accessSecret()} and ${this.secretSecret()}`);
    }

    /**
     * Ends a create that made no key it has the secret of, without throwing
     * (a throwing step keeps no state, and the key it may have made would be
     * forgotten): the next update deletes what it made and makes the key.
     */
    private leavePending(sentAt: number, why: string): void {
        this.state.create_sent = sentAt;
        cli.output(`Creating Spaces key ${this.keyName()}: ${why}; the next update deletes any key it made, and makes it again`);
    }

    override update(): void {
        if (!this.state.id) {
            this.create();
            return;
        }
        // A key a lost create made besides the one in state.
        this.removeLost(2, 5000);
        const path = `${KEYS}/${encodeURIComponent(this.state.id)}`;
        let key: any;
        try {
            key = field(request("GET", path), "key", "GET", path);
        } catch (e) {
            if (httpFailure(e)?.status !== 404) throw e;
            cli.output(`Spaces key ${this.state.access_key} is gone; making a new one`);
            this.state.id = undefined;
            this.create();
            return;
        }
        // DigitalOcean only renames a key; its grants can't change. And the
        // secret key can't be read back, so renamed secrets need a new key too.
        const [hadAccess, hadSecret] = keySecrets(this.state);
        const renamedSecrets = hadAccess !== this.accessSecret() || hadSecret !== this.secretSecret();
        if (grantsKey(key.grants) !== grantsKey(this.grants()) || renamedSecrets) {
            this.replaceKey();
            return;
        }
        // A write of the secrets that failed midway (the access key ID
        // written, the secret key not) leaves a key that is gone in the
        // access key secret; the secret key can't be read back, so a new
        // key is made. A live key there is another instance's on the same
        // secret names, and is left alone.
        if (this.secretsBroken()) {
            cli.output(`Secret ${this.state.access_key_secret} doesn't hold a live Spaces key; making a new key for the secrets`);
            this.replaceKey();
            return;
        }
        // A key an older version made keeps its name (see keyNameFor).
        if (!this.definition.name && !this.state.name_marker && !this.state.access_key_secret && !this.state.name) {
            this.state.name = key.name;
        }
        if (key.name !== this.keyName()) {
            request("PUT", path, { name: this.keyName(), grants: key.grants });
            this.state.name = this.keyName();
            cli.output(`Renamed Spaces key to ${this.state.name}`);
        }
    }

    /**
     * The key ID the access key secret holds: undefined if it is missing,
     * null if the entity can't read it (not in its permitted-secrets), in
     * which case the entity does what it did before it checked: it trusts
     * its state.
     */
    private heldKey(ref: string | undefined = this.state.access_key_secret): string | undefined | null {
        if (!ref) return null;
        try {
            return storedSecret(ref);
        } catch (_e) {
            return null;
        }
    }

    /**
     * Whether the access key secret holds neither this key nor any live key
     * (missing, or a key that was deleted).
     */
    private secretsBroken(): boolean {
        if (!this.state.access_key_secret) return false;
        const held = this.heldKey();
        if (held === null || held === this.state.access_key) return false;
        if (held === undefined) return true;
        if (held === this.state.others_key) return false;
        try {
            request("GET", `${KEYS}/${encodeURIComponent(held)}`);
            // Another instance's on the same secret names: remembered, so
            // the next updates are skipped again and don't look it up.
            this.state.others_key = held;
            return false;
        } catch (e) {
            if (httpFailure(e)?.status === 404) return true;
            throw e;
        }
    }

    /** Makes a new key, puts it in the secrets, then deletes the old key. */
    private replaceKey(): void {
        const oldKey = this.state.id!;
        const oldSecrets = keySecrets(this.state);
        // Removed below only while they hold the old key: another instance
        // on the same secret names may have written its own key there.
        const held = this.heldKey(oldSecrets[0]);
        const oldHeld = held === null || held === undefined || held === oldKey;
        // state.id stays the old key while the new one is made, so a lost
        // create's lookups don't take it for the key that create made.
        this.create();
        if (this.state.id === oldKey) return; // no new key yet; the next update makes it
        // The new key is in the secrets and in state now. A failure here
        // mustn't throw: state wouldn't be saved, and the new key would leak.
        try {
            deleteIfExists(() => request("DELETE", `${KEYS}/${encodeURIComponent(oldKey)}`));
        } catch (e) {
            cli.output(`Warning: could not delete the old Spaces key ${oldKey}; delete it by hand: ${(e as Error).message}`);
        }
        if (oldHeld) for (const s of oldSecrets) if (s !== this.accessSecret() && s !== this.secretSecret()) removeSecret(s);
        cli.output(`Replaced Spaces key ${oldKey} with ${this.state.access_key}`);
    }

    override delete(): void {
        // Keys a create whose answer was lost made, looked for a while: what
        // isn't found now is left behind.
        this.removeLost(9, 10000);
        if (!this.state.id) {
            cli.output("No Spaces key to delete");
            return;
        }
        const gone = !deleteIfExists(() => request("DELETE", `${KEYS}/${encodeURIComponent(this.state.id!)}`));
        cli.output(gone ? `Spaces key ${this.state.access_key} not found (already deleted)` : `Deleted Spaces key ${this.state.name ?? this.state.access_key}`);
        // Removed, so entities using them fail with "missing credentials"
        // rather than a 403 from DigitalOcean; but only while they hold this
        // key: another instance on the same secret names may have written
        // its own key there since.
        const [accessRef, secretRef] = keySecrets(this.state);
        const held = this.heldKey(accessRef);
        if (held === null || held === undefined || held === this.state.access_key) {
            removeSecret(accessRef);
            removeSecret(secretRef);
        } else {
            cli.output(`Left secrets ${accessRef} and ${secretRef} in place: they hold another Spaces key now`);
        }
        this.state.id = undefined;
        this.state.access_key = undefined;
        this.state.others_key = undefined;
        this.state.access_key_secret = undefined;
        this.state.secret_key_secret = undefined;
        this.state.existing = undefined;
    }

    override checkReadiness(): boolean {
        if (!this.state.id) {
            if (this.state.create_sent != null) cli.output("The Spaces key isn't made yet (its create failed midway); an update makes it");
            return false;
        }
        const path = `${KEYS}/${encodeURIComponent(this.state.id)}`;
        try {
            request("GET", path);
            return true;
        } catch (e) {
            if (httpFailure(e)?.status === 404) throw new Error(`Spaces key ${this.state.access_key} not found`);
            throw e;
        }
    }
}
