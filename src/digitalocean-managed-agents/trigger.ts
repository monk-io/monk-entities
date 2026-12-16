import cli from "cli";
import secret from "secret";
import { action, Args, MonkEntity } from "monkec/base";
import { deleteIfExists, leaveAdopted } from "monkec/resilience";
import {
    request, field, getOrNone, listPages, findPending, clearPending, removeSecret, secretValue, storedSecret, FindCreated,
} from "monkec/digitalocean";
import { byName, compareOnEveryUpdate, digest, forgetDigestKey, ownedOnce, patchOnce, requireId, slug, withSecrets } from "./common.ts";

export interface TriggerDefinition {
    /** @description Trigger name, unique among the team's triggers: letters, digits, ., _ and -, at most 64 */
    name: string;
    /** @description webhook (fires on a delivery) or cron (fires on a schedule); can't change */
    kind: string;
    /** @description Webhook signature scheme: github, gitlab or custom (default custom); can't change */
    webhook_provider?: string;
    /** @description Cron expression, for kind cron, e.g. "0 9 * * 1-5" */
    cron_expr?: string;
    /** @description IANA timezone of the cron expression, for kind cron, e.g. America/New_York */
    timezone?: string;
    /** @description fresh (a new session from session_template on every firing, the default) or reuse (resume bound_session_id); can't change */
    session_mode?: string;
    /** @description Agent manifest (YAML) a fresh session is made from; secret values as ${secret:<monk secret>}, each a whole value */
    session_template?: string;
    /** @description ID of the paused session a reuse trigger resumes */
    bound_session_id?: string;
    /** @description The prompt sent on each firing */
    prompt_template: string;
    /** @description Where the run's output goes: none (default), email or slack */
    output_mode?: string;
    /** @description Address the output is emailed to, for output_mode email */
    output_email?: string;
    /** @description Secret holding the Slack incoming webhook URL, for output_mode slack; list it in permitted-secrets */
    slack_webhook_secret_ref?: string;
    /** @description Whether the trigger is paused (default false) */
    paused?: boolean;
    /** @description Secret the webhook secret is written to, for kind webhook (default <name>-trigger-webhook-secret); list it in permitted-secrets */
    webhook_secret_ref?: string;
    /**
     * @description Secret holding the key secret digests are hashed with,
     * so state holds no key (list it in permitted-secrets); written if
     * missing, and removed on delete if the entity wrote it. Without it the
     * key is kept in state
     */
    digest_key_secret_ref?: string;
    /** @description Use a trigger of this name that someone else made, as it is: Monk never changes or deletes it (nor has its webhook secret). Without it, such a trigger is refused */
    adopt?: boolean;
}

// ownership: state-only. A trigger carries no tags or free-text field (its
// prompt and session template are the definition's, and what it runs), so
// a trigger with the definition's name found before the create is someone
// else's (refused unless adopt: true), and only one this entity's state
// records, or one a create whose answer was lost made since it was sent,
// is its own.

export interface TriggerState {
    /** @description Trigger ID */
    trigger_id?: string;
    /** @description Name */
    name?: string;
    /** @description webhook or cron */
    kind?: string;
    /** @description active or paused */
    status?: string;
    /** @description fresh or reuse */
    session_mode?: string;
    /** @description Payload URL to configure in the external system (kind webhook) */
    webhook_url?: string;
    /** @description Webhook signature scheme (kind webhook) */
    webhook_provider?: string;
    /** @description Next time a cron trigger fires */
    next_run_at?: string;
    /** @description Secret holding the webhook secret */
    webhook_secret?: string;
    /** @description Whether the webhook secret was lost with a create's answer, so no one has it and the next rotation retires it at once */
    webhook_secret_lost?: boolean;
    /** @description Whether a rotated webhook secret couldn't be written to its secret, so the secret there is stale and the next try rotates again */
    webhook_secret_stale?: boolean;
    /** @description Whether keeping the webhook secret, or pausing, is left for the readiness check */
    setup_pending?: boolean;
    /** @description Digest of the settings last sent (secret values keyed), to tell a change (write-only ones are never returned) */
    settings_digest?: string;
    /** @description Random key the digest hashes secret values with, unless digest_key_secret_ref names a secret for it */
    digest_key?: string;
    /** @description Secret holding that key, which the entity wrote and removes on delete */
    digest_key_secret?: string;
    /** @description When a create whose answer was lost was sent (ms), until the trigger is found */
    create_sent?: number;
    /** @description Digest of the settings that create sent, recorded when it is found */
    pending_digest?: string;
    /** @description Whether it existed before the entity; then it is not changed, and left in place on delete */
    existing?: boolean;
}

const BASE = "/v2/harness-runtime/triggers";

/** The settings an update can change, as the API takes them, with the secret values in them. */
interface Settings {
    body: any;
    secrets: Record<string, string>;
    /** The settings without secret values, for the digest. */
    plain: any;
}

/**
 * A Harness Runtime trigger: a webhook delivery or a cron schedule that
 * fires an agent run, each firing recorded as an execution.
 *
 * A webhook trigger's secret is shown once, when it is created; it is
 * written to a secret and never to state or output. A changed
 * `webhook_secret_ref` (or name, for the default one) moves the value to
 * the new secret. If the secret is lost, it is rotated and the new one
 * written: with no grace period when the create's answer was lost (no one
 * has it), else with DigitalOcean's default grace period, so the old one
 * keeps working for a while. Deleting the trigger removes its secret. A
 * trigger with the same name that someone else made is refused unless the
 * definition sets adopt: true; then it is used, never changed, and left in
 * place on delete; its secret is its owner's, so the entity has none.
 *
 * ## Secrets
 * - Reads: `slack_webhook_secret_ref`, `digest_key_secret_ref`, and every `${secret:<name>}` in `session_template`
 * - Writes: the webhook secret, to `webhook_secret_ref` (default `<name>-trigger-webhook-secret`); the digest key, to `digest_key_secret_ref` if it is missing
 *
 * ## State Fields for Composition
 * - `state.webhook_url` - the Payload URL for the external system
 * - `state.webhook_secret` - the secret holding the webhook secret
 */
export class Trigger extends MonkEntity<TriggerDefinition, TriggerState> {
    protected override isIdempotentUpdateEnabled(): boolean {
        return compareOnEveryUpdate();
    }

    private secretName(): string {
        return this.definition.webhook_secret_ref || `${slug(this.definition.name, "trigger")}-trigger-webhook-secret`;
    }

    private mode(): string {
        return this.definition.session_mode || "fresh";
    }

    private check(): void {
        const d = this.definition;
        if (d.kind !== "webhook" && d.kind !== "cron") throw new Error(`Kind must be webhook or cron, not ${d.kind}`);
        if (d.kind === "cron" && (!d.cron_expr || !d.timezone)) throw new Error("A cron trigger needs cron_expr and timezone");
        if (d.kind === "webhook" && (d.cron_expr || d.timezone)) throw new Error("cron_expr and timezone are for cron triggers");
        if (d.kind === "cron" && d.webhook_provider) throw new Error("webhook_provider is for webhook triggers");
        const mode = this.mode();
        if (mode === "fresh" && (!d.session_template || d.bound_session_id)) throw new Error("session_mode fresh needs session_template, and no bound_session_id");
        if (mode === "reuse" && (!d.bound_session_id || d.session_template)) throw new Error("session_mode reuse needs bound_session_id, and no session_template");
        if (mode !== "fresh" && mode !== "reuse") throw new Error(`session_mode must be fresh or reuse, not ${mode}`);
        if (!d.prompt_template) throw new Error("prompt_template is required");
    }

    private settings(): Settings {
        const d = this.definition;
        const secrets: Record<string, string> = {};
        const body: any = { name: d.name, prompt_template: d.prompt_template };
        const plain: any = { ...body };
        const mode = d.output_mode || "none";
        if (mode === "email") {
            if (!d.output_email) throw new Error("output_mode email needs output_email");
            body.output = plain.output = { mode, email: d.output_email };
        } else if (mode === "slack") {
            if (!d.slack_webhook_secret_ref) throw new Error("output_mode slack needs slack_webhook_secret_ref");
            secrets[`slack:${d.slack_webhook_secret_ref}`] = secretValue(d.slack_webhook_secret_ref, "slack_webhook_secret_ref");
            body.output = { mode, slack: { webhook_url: secrets[`slack:${d.slack_webhook_secret_ref}`] } };
            plain.output = { mode, slack: { webhook_url_secret: d.slack_webhook_secret_ref } };
        } else if (mode === "none") {
            body.output = plain.output = { mode };
        } else {
            throw new Error(`output_mode must be none, email or slack, not ${mode}`);
        }
        if (this.mode() === "fresh") {
            const t = withSecrets(d.session_template!, "session_template");
            body.session_template = t.text;
            plain.session_template = d.session_template;
            for (const [k, v] of Object.entries(t.values)) secrets[`template:${k}`] = v;
        } else {
            body.bound_session_id = plain.bound_session_id = d.bound_session_id;
        }
        if (d.kind === "cron") body.cron = plain.cron = { cron_expr: d.cron_expr, timezone: d.timezone };
        return { body, secrets, plain };
    }

    private wantStatus(): string {
        return this.definition.paused ? "paused" : "active";
    }

    private findByName(): any {
        return listPages(BASE, "triggers").find((t: any) => t.name === this.definition.name);
    }

    /** How a create is found: by name, made since it was sent. */
    private lookup(): FindCreated<any> {
        return byName(() => this.findByName(), (t: any) => t.created_at);
    }

    private record(t: any): void {
        this.state.trigger_id = t.trigger_id;
        this.state.name = t.name;
        this.state.kind = t.kind;
        this.state.status = t.status;
        this.state.session_mode = t.session_mode;
        this.state.webhook_url = t.webhook?.webhook_url;
        this.state.webhook_provider = t.webhook?.provider;
        this.state.next_run_at = t.cron?.next_run_at;
    }

    override create(): void {
        this.check();
        const d = this.definition;
        const settings = this.settings();
        const body: any = { kind: d.kind, session_mode: this.mode(), ...settings.body };
        if (d.kind === "webhook") body.webhook = d.webhook_provider ? { provider: d.webhook_provider } : {};
        let made: string | undefined;
        const created = ownedOnce(this.state, {
            what: `trigger ${d.name}`,
            ...this.lookup(),
            owner: this.path,
            adopt: d.adopt,
            ownedBefore: !!this.state.trigger_id && !this.state.existing,
            post: () => {
                // Checked before a trigger is made: its secret can't go there.
                if (d.kind === "webhook") this.claim(this.secretName());
                const resp = request("POST", BASE, body, { hide: Object.values(settings.secrets) });
                const t = field(resp, "trigger", "POST", BASE);
                made = typeof resp.webhook_secret === "string" && resp.webhook_secret ? resp.webhook_secret : undefined;
                return t;
            },
            digest: digest(this.state, settings.plain, settings.secrets, this.definition.digest_key_secret_ref),
        });
        if (created.pending) return;
        this.record(created.resource);
        this.state.existing = created.adopted ? true : undefined;
        if (created.adopted) {
            // A secret the entity kept for a trigger deleted outside Monk is
            // no one's now: the adopted trigger's secret is its owner's.
            const own = this.state.webhook_secret;
            this.state.webhook_secret = undefined;
            removeSecret(own);
            cli.output(`Trigger ${d.name} existed already; it is used as it is (adopt: true), and left in place on delete (its webhook secret is its owner's)`);
            return;
        }
        // What was sent: settings changed since a lost create was sent are
        // sent by the next update.
        this.state.settings_digest = created.digest;
        cli.output(`Created ${d.kind} trigger ${d.name} (${this.state.trigger_id})`);
        // No one has the webhook secret until it is in its secret: one that
        // wasn't in the answer was lost with it.
        if (this.state.kind === "webhook") this.state.webhook_secret_lost = true;
        // It exists now: a failing create would lose the state that names
        // it, so what is left is finished by the readiness check.
        this.finish(made);
    }

    private finish(fromCreate?: string): void {
        this.state.setup_pending = true;
        try {
            this.setup(fromCreate);
            this.state.setup_pending = undefined;
        } catch (e) {
            cli.output(`Finishing the trigger failed for now (${(e as Error).message.split("\n")[0]}); the readiness check tries again`);
        }
    }

    /**
     * Keeps the webhook secret in its secret, and the status as defined.
     * The create's secret goes first (create keeps its state whatever
     * fails); any other is written last, so that nothing fails once it is
     * written, and the readiness check keeps the state that says the entity
     * wrote it.
     */
    private setup(fromCreate?: string): void {
        const webhook = this.state.kind === "webhook";
        if (webhook && fromCreate) this.ensureSecret(fromCreate);
        if (this.state.status && this.state.status !== this.wantStatus()) {
            const path = `${BASE}/${this.state.trigger_id}`;
            this.record(patchOnce(path, "trigger", { status: this.wantStatus() }, { status: this.state.status }));
        }
        if (webhook && !fromCreate) this.ensureSecret();
    }

    /**
     * Fails if secret name holds a value this entity didn't write: it is
     * someone else's, and writing the webhook secret there (and removing it
     * on delete) would lose it. The entity's own is the one state names
     * (state.webhook_secret), or one holding mine, the value it is moving
     * there (a move whose step failed after writing it). A secret confirmed
     * missing is free; one that can't be read fails.
     */
    private claim(name: string, mine?: string): void {
        if (this.state.webhook_secret === name) return;
        const there = storedSecret(name);
        if (there === undefined || (mine !== undefined && there === mine)) return;
        throw new Error(`Secret ${name} already holds a value this trigger didn't write; the webhook secret would overwrite it, ` +
            "and deleting the trigger would remove it. Set webhook_secret_ref to a secret that isn't in use, or remove that secret first");
    }

    /**
     * Keeps the webhook secret in secretName(): the create's, moved from
     * the secret it was in when that was renamed, or a new one when it is
     * confirmed missing (a read that fails otherwise throws, and nothing is
     * rotated).
     */
    private ensureSecret(fromCreate?: string): void {
        const name = this.secretName();
        if (fromCreate) {
            this.claim(name);
            secret.set(name, fromCreate);
            this.state.webhook_secret = name;
            this.state.webhook_secret_lost = undefined;
            return;
        }
        if (this.state.webhook_secret_lost) {
            // No one has the secret: it is retired at once.
            this.rotate(0);
            return;
        }
        if (this.state.webhook_secret_stale) {
            // A rotation's secret was never written: no one has it, but the
            // one before it may still be in use, for the default grace period.
            cli.output(`The webhook secret in secret ${name} is stale (a rotation couldn't write the new one); rotating it again`);
            this.rotate(undefined);
            return;
        }
        const old = this.state.webhook_secret;
        if (old === name && storedSecret(name) !== undefined) return;
        if (old && old !== name) {
            const value = storedSecret(old);
            if (value !== undefined) {
                // Renamed: the same secret, in the new place.
                this.claim(name, value);
                secret.set(name, value);
                this.state.webhook_secret = name;
                removeSecret(old);
                cli.output(`Moved the webhook secret from secret ${old} to ${name}`);
                return;
            }
        }
        // Lost from Monk; the external system may still have it, so it keeps
        // working for DigitalOcean's default grace period.
        cli.output(`The webhook secret isn't in secret ${old || name}; rotating it`);
        this.rotate(undefined);
    }

    /**
     * Rotates the webhook secret (grace: how long the old one keeps working;
     * DigitalOcean's default when undefined) and writes the new one.
     *
     * If writing it fails, DigitalOcean has a secret no one has, and the
     * secret Monk keeps is stale: state.webhook_secret_stale is set (kept
     * when the step that called this doesn't fail: create and update don't)
     * and the stale secret is removed (so a step that fails, whose state is
     * lost, finds it missing next time). Either way the next try rotates
     * again; the error (an UnsavedRotation) says what holds.
     */
    private rotate(grace: number | undefined): any {
        const q = grace === undefined ? "" : `?grace_period_seconds=${grace}`;
        const path = `${BASE}/${this.state.trigger_id}/rotate-secret${q}`;
        // Checked first: a secret that is refused rotates nothing.
        this.claim(this.secretName());
        const resp = request("POST", path);
        if (typeof resp?.webhook_secret !== "string" || !resp.webhook_secret) {
            throw new Error(`DigitalOcean POST ${path} answered without the new webhook secret`);
        }
        const name = this.secretName();
        try {
            secret.set(name, resp.webhook_secret);
        } catch (e) {
            this.state.webhook_secret_stale = true;
            const why = (e instanceof Error ? e.message : String(e)).split(resp.webhook_secret).join("(hidden)");
            const until = resp.previous_secret_expires_at ? `until ${resp.previous_secret_expires_at}` : "no longer";
            const stale = [this.state.webhook_secret, name].filter((x, i, all): x is string => !!x && all.indexOf(x) === i);
            let removed = true;
            for (const ref of stale) {
                try {
                    removeSecret(ref);
                } catch (_e) {
                    removed = false;
                }
            }
            const next = removed
                ? `the stale one was removed from secret ${stale.join(" and ")}, so the next update (or readiness check) rotates again`
                : `secret ${stale.join(" and ")} still holds the stale one, and couldn't be removed: run rotate-secret once secrets can be written`;
            const err: any = new Error(`Writing the new webhook secret to secret ${name} failed (${why}); ` +
                `the previous one works ${until}; ${next}`);
            err.unsavedRotation = true;
            throw err;
        }
        const old = this.state.webhook_secret;
        this.state.webhook_secret = name;
        this.state.webhook_secret_lost = undefined;
        this.state.webhook_secret_stale = undefined;
        // Nothing fails once the new secret is written: a failure would lose
        // the state that says the entity wrote it.
        if (old && old !== name) {
            try {
                removeSecret(old);
            } catch (e) {
                cli.output(`${(e as Error).message.split("\n")[0]}; remove it by hand`);
            }
        }
        return resp;
    }

    override update(): void {
        if (leaveAdopted(this.state.existing, `trigger ${this.state.name}`, "update")) return;
        if (this.state.create_sent != null && !this.state.trigger_id) {
            this.create();
            if (this.state.create_sent != null || !this.state.trigger_id) return;
        }
        if (!this.state.trigger_id) {
            this.create();
            return;
        }
        const path = `${BASE}/${this.state.trigger_id}`;
        const current = getOrNone(path, "trigger");
        if (!current) {
            cli.output(`Trigger ${this.state.name} is gone (deleted outside Monk); creating it again`);
            const old = this.state.webhook_secret;
            this.clear();
            // The secret is still the entity's: the new trigger's goes there.
            this.state.webhook_secret = old;
            this.create();
            if (old && old !== this.state.webhook_secret) removeSecret(old);
            return;
        }
        this.record(current);
        this.check();
        const d = this.definition;
        if (current.kind && current.kind !== d.kind) {
            throw new Error(`A trigger's kind can't change (it is ${current.kind}); delete the trigger and create it again`);
        }
        if (current.session_mode && current.session_mode !== this.mode()) {
            throw new Error(`A trigger's session_mode can't change (it is ${current.session_mode}); delete the trigger and create it again`);
        }
        const provider = d.webhook_provider || "custom";
        if (d.kind === "webhook" && current.webhook?.provider && current.webhook.provider !== provider) {
            throw new Error(`A trigger's webhook_provider can't change (it is ${current.webhook.provider}); delete the trigger and create it again`);
        }
        const settings = this.settings();
        const sum = digest(this.state, settings.plain, settings.secrets, this.definition.digest_key_secret_ref);
        const patch: any = sum === this.state.settings_digest ? {} : { ...settings.body };
        if (current.status !== this.wantStatus()) patch.status = this.wantStatus();
        if (Object.keys(patch).length === 0) {
            cli.output(`Trigger ${this.state.name} is up to date`);
        } else {
            // The output's address and URL, and the template's secret values, are never returned.
            this.record(patchOnce(path, "trigger", patch, current, ["output", "session_template"], Object.values(settings.secrets)));
            this.state.settings_digest = sum;
            cli.output(`Updated trigger ${this.state.name}`);
        }
        if (this.state.kind === "webhook") {
            try {
                this.ensureSecret();
            } catch (e) {
                // The trigger is updated, and a rotation was sent: failing
                // would lose the state that says the secret is stale.
                if (!(e as any)?.unsavedRotation) throw e;
                this.state.setup_pending = true;
                cli.output((e as Error).message);
                return;
            }
        }
        this.state.setup_pending = undefined;
    }

    /** Resets every state field, existing too: what the next create finds or makes decides it. */
    private clear(): void {
        this.state.trigger_id = undefined;
        this.state.name = undefined;
        this.state.kind = undefined;
        this.state.status = undefined;
        this.state.session_mode = undefined;
        this.state.webhook_url = undefined;
        this.state.webhook_provider = undefined;
        this.state.next_run_at = undefined;
        this.state.webhook_secret = undefined;
        this.state.webhook_secret_lost = undefined;
        this.state.webhook_secret_stale = undefined;
        this.state.setup_pending = undefined;
        this.state.settings_digest = undefined;
        this.state.digest_key = undefined;
        clearPending(this.state);
        this.state.existing = undefined;
    }

    override delete(): void {
        if (leaveAdopted(this.state.existing, `trigger ${this.state.name}`, "delete")) {
            this.clear();
            forgetDigestKey(this.state);
            return;
        }
        // Every trigger a create whose answer was lost made, looked for a
        // while: what isn't found now is left behind.
        let lostDeleted = 0;
        for (const lost of findPending(this.state, this.lookup(), { looks: 9, delayMs: 10000 })) {
            if (lost.trigger_id === this.state.trigger_id) continue;
            deleteIfExists(() => request("DELETE", `${BASE}/${lost.trigger_id}`));
            lostDeleted++;
            cli.output(`Deleted trigger ${lost.name}, which a create whose answer was lost made`);
        }
        clearPending(this.state);
        if (!this.state.trigger_id) {
            if (lostDeleted === 0) cli.output("No trigger to delete");
        } else {
            const gone = !deleteIfExists(() => request("DELETE", `${BASE}/${this.state.trigger_id}`));
            cli.output(gone ? `Trigger ${this.state.name} not found (already deleted)` : `Deleted trigger ${this.state.name}`);
        }
        // The webhook secret is the trigger's, and goes with it.
        removeSecret(this.state.webhook_secret);
        this.clear();
        forgetDigestKey(this.state);
    }

    override checkReadiness(): boolean {
        if (this.state.create_sent != null) {
            // Only looks: a create is sent again only by an update.
            let found: any[];
            try {
                found = findPending(this.state, this.lookup());
            } catch (_e) {
                return false;
            }
            if (found.length === 0) {
                cli.output(`Trigger ${this.definition.name} isn't listed yet; an update creates it again if it never is`);
                return false;
            }
            this.record(found[0]);
            this.state.existing = undefined;
            this.state.settings_digest = this.state.pending_digest;
            clearPending(this.state);
            // Its webhook secret was in the lost answer: no one has it.
            if (this.state.kind === "webhook") this.state.webhook_secret_lost = true;
            this.state.setup_pending = true;
            cli.output(`Found trigger ${this.state.name}, which a create whose answer was lost made`);
        }
        if (!this.state.trigger_id) return false;
        const t = getOrNone(`${BASE}/${this.state.trigger_id}`, "trigger");
        if (!t) {
            cli.output(`Trigger ${this.state.name} is gone`);
            return false;
        }
        this.record(t);
        if (this.state.setup_pending) {
            try {
                this.setup();
                this.state.setup_pending = undefined;
            } catch (e) {
                cli.output(`Finishing the trigger failed for now: ${(e as Error).message.split("\n")[0]}`);
                return false;
            }
        }
        return true;
    }

    private requireTrigger(): string {
        return requireId(this.state.trigger_id, "trigger");
    }

    /** Prints the trigger (DigitalOcean never returns its secret, email, Slack URL or env values). */
    @action()
    get(_args?: Args): void {
        const path = `${BASE}/${this.requireTrigger()}`;
        cli.output(JSON.stringify(field(request("GET", path), "trigger", "GET", path), null, 2));
    }

    /** Lists the trigger's executions (firings), newest first; --status=pending|running|succeeded|failed filters. */
    @action()
    listExecutions(args?: Args): void {
        const q = args?.status ? `?status=${encodeURIComponent(args.status)}` : "";
        const runs = listPages(`${BASE}/${this.requireTrigger()}/executions${q}`, "executions");
        if (runs.length === 0) cli.output("No executions");
        for (const x of runs) {
            const why = x.failure_reason || x.status_message || "";
            cli.output(`${x.execution_id}\t${x.status}\t${x.created_at ?? ""}\t${x.session_id ?? ""}${why ? `\t${why}` : ""}`);
        }
    }

    /** Issues a new webhook secret into the entity's secret; --grace_period_seconds keeps the old one working that long (default 300). */
    @action()
    rotateSecret(args?: Args): void {
        this.requireTrigger();
        if (this.state.existing) throw new Error("The trigger existed before; its webhook secret is its owner's, not the entity's");
        if (this.state.kind !== "webhook") throw new Error("Only a webhook trigger has a secret");
        const grace = args?.grace_period_seconds != null ? Number(args.grace_period_seconds) : undefined;
        if (grace !== undefined && !(Number.isInteger(grace) && grace >= 0)) throw new Error("--grace_period_seconds must be a whole number of seconds");
        const resp = this.rotate(grace);
        const until = resp.previous_secret_expires_at ? `; the old one works until ${resp.previous_secret_expires_at}` : "; the old one no longer works";
        cli.output(`Wrote a new webhook secret to secret ${this.state.webhook_secret}${until}`);
    }
}
