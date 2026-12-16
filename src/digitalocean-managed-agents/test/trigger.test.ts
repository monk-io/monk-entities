// Tests for the trigger entity, run by `monk entity test src/digitalocean-managed-agents`
// against the fake in fake-do-managed-agents.ts.
import { test, expect, Test } from "monk/test";
import { Trigger, TriggerDefinition } from "../trigger.ts";
import { ManagedAgentsState } from "./fake-do-managed-agents.ts";
import { OPENAI, SLACK, MANIFEST, PERMITTED, DIGEST_KEY, fake, posts, secretThere, expectNoSecrets, expectUnset } from "./harness.ts";

// ------------------------------------------------------------ trigger

function webhook(t: Test, extra: Partial<TriggerDefinition> = {}) {
    return t.entity(Trigger, {
        name: "repo-hook", kind: "webhook", webhook_provider: "github",
        session_template: MANIFEST, prompt_template: "Review the latest push.", ...extra,
        "permitted-secrets": PERMITTED,
    } as any);
}

function cron(t: Test, extra: Partial<TriggerDefinition> = {}) {
    return t.entity(Trigger, {
        name: "nightly", kind: "cron", cron_expr: "0 9 * * 1-5", timezone: "America/New_York",
        session_template: MANIFEST, prompt_template: "Check the deploy.", output_mode: "slack",
        slack_webhook_secret_ref: "slack-url", ...extra, "permitted-secrets": PERMITTED,
    } as any);
}

function liveTriggers(s: ManagedAgentsState): any[] {
    return [...s.triggers.values()].filter((x) => !x._deleted);
}

test("a webhook trigger goes through its lifecycle, its secret kept in a secret", (t) => {
    const api = fake(t);
    const w = webhook(t);
    w.create();
    w.waitReady();
    expect(liveTriggers(api.state)).toHaveLength(1);
    const made = liveTriggers(api.state)[0];
    expect(w.state.trigger_id).toBe(made.trigger_id);
    expect(w.state.webhook_url).toBe(made.webhook.webhook_url);
    expect(w.state.webhook_secret).toBe("repo-hook-trigger-webhook-secret");
    expect(w.state.webhook_provider).toBe("github");
    expect(made._template).toContain(JSON.stringify(OPENAI));
    expectNoSecrets(api.state, [...w.output, JSON.stringify(w.state)]);

    w.redefine({ ...w.definition, prompt_template: "Summarize the push.", paused: true });
    w.update();
    expect(made.prompt_template).toBe("Summarize the push.");
    expect(made.status).toBe("paused");
    // The secret is still in its secret: nothing is rotated.
    expect(api.state.bodies.some((b) => b.route.endsWith("rotate-secret"))).toBe(false);

    w.redefine({ ...w.definition });
    w.update();
    expectNoSecrets(api.state, [...w.output, JSON.stringify(w.state)]);
    w.waitDeleted();
    expect(liveTriggers(api.state)).toHaveLength(0);
    expectUnset(w.state.webhook_secret);
});

test("a cron trigger posts to Slack through a URL from a secret", (t) => {
    const api = fake(t);
    const c = cron(t);
    c.create();
    c.waitReady();
    const made = liveTriggers(api.state)[0];
    expect(made._slack).toBe(SLACK);
    expect(made.output).toEqual({ mode: "slack", email_configured: false, slack_configured: true });
    expect(c.state.next_run_at).toBe("2026-12-04T09:00:00Z");
    expectUnset(c.state.webhook_secret);
    c.redefine({ ...c.definition, cron_expr: "0 10 * * *" });
    c.update();
    expect(made.cron.cron_expr).toBe("0 10 * * *");
    expectNoSecrets(api.state, [...c.output, JSON.stringify(c.state)]);
    c.waitDeleted();
    expect(liveTriggers(api.state)).toHaveLength(0);
});

test("a lost webhook trigger create makes one trigger, and a new secret for it", (t) => {
    const api = fake(t);
    api.fault("POST /harness-runtime/triggers", "lost", { times: 1 });
    const w = webhook(t);
    w.create();
    w.waitReady();
    expect(liveTriggers(api.state)).toHaveLength(1);
    expectUnset(w.state.existing);
    // The secret was in the lost answer, so it was rotated with no grace period.
    const rotations = api.state.bodies.filter((b) => b.route.endsWith("rotate-secret"));
    expect(rotations).toHaveLength(1);
    expect(rotations[0].body.grace).toBe("0");
    expect(w.state.webhook_secret).toBe("repo-hook-trigger-webhook-secret");
    expectUnset(w.state.setup_pending);
    expectNoSecrets(api.state, [...w.output, JSON.stringify(w.state)]);
}, { explore: false }); // a lost rotation is rotated again by design (its secret was in the lost answer), which exploring reports as a duplicate

test("a trigger create whose answer and lookups are lost is found by the readiness check, its secret rotated at once", (t) => {
    const api = fake(t);
    api.fault("POST /harness-runtime/triggers", "lost", { times: 1 });
    api.fault("GET /harness-runtime/triggers", 400, { times: 3, after: 1 });
    const w = webhook(t);
    w.create();
    w.waitReady();
    expect(liveTriggers(api.state)).toHaveLength(1);
    expectUnset(w.state.existing);
    expect(w.state.trigger_id).toBe(liveTriggers(api.state)[0].trigger_id);
    const rotations = api.state.bodies.filter((b) => b.route.endsWith("rotate-secret"));
    expect(rotations).toHaveLength(1);
    expect(rotations[0].body.grace).toBe("0");
    expect(w.state.webhook_secret).toBe("repo-hook-trigger-webhook-secret");
}, { explore: false }); // injects its own faults

test("a trigger PATCH that failed midway is sent again unless the trigger shows it applied", (t) => {
    const api = fake(t);
    const w = webhook(t);
    w.create();
    const made = liveTriggers(api.state)[0];
    // Not carried out: the trigger doesn't show it, so it is sent again.
    api.fault("PATCH /harness-runtime/triggers/:id", 500, { times: 1 });
    w.redefine({ ...w.definition, prompt_template: "First." });
    w.update();
    expect(made.prompt_template).toBe("First.");
    // Carried out, its answer lost: the prompt it changed shows, and a PATCH
    // applies whole (the write-only template and output with it), so it
    // isn't sent again.
    api.fault("PATCH /harness-runtime/triggers/:id", "lost", { times: 1 });
    w.redefine({ ...w.definition, prompt_template: "Second." });
    w.update();
    expect(made.prompt_template).toBe("Second.");
    expect(api.state.bodies.filter((b) => b.route.startsWith("PATCH")).length).toBe(2);
    // Not carried out while someone else edited the trigger (its updated_at
    // moved): the prompt doesn't show, so it is sent again.
    api.fault("PATCH /harness-runtime/triggers/:id", 500, {
        times: 1,
        when: () => { made.updated_at = "2099-01-01T00:00:00Z"; return true; },
    });
    w.redefine({ ...w.definition, prompt_template: "Third." });
    w.update();
    expect(made.prompt_template).toBe("Third.");
}, { explore: false }); // injects its own faults

test("a trigger someone else made is refused, and with adopt: true used, not changed, and left in place", (t) => {
    const api = fake(t);
    const first = webhook(t, { webhook_secret_ref: "my-hook-secret" });
    first.create();
    first.waitReady();
    expect(() => webhook(t).create()).toThrow(/trigger repo-hook exists already and was not created by this entity; set adopt: true/);
    const w = webhook(t, { adopt: true });
    w.create();
    expect(w.state.existing).toBe(true);
    expect(w.state.trigger_id).toBe(first.state.trigger_id);
    expectUnset(w.state.webhook_secret);
    w.redefine({ ...w.definition, prompt_template: "Something else." });
    w.update();
    expect(api.state.bodies.some((b) => b.route.startsWith("PATCH"))).toBe(false);
    expect(api.state.bodies.some((b) => b.route.endsWith("rotate-secret"))).toBe(false);
    expect(() => w.do("rotate-secret")).toThrow(/its owner's/);
    w.waitDeleted();
    expect(liveTriggers(api.state)).toHaveLength(1);
});

test("a trigger deleted outside Monk is made again by an update of the same definition", (t) => {
    const api = fake(t);
    const w = webhook(t);
    w.create();
    w.waitReady();
    const old = w.state.trigger_id!;
    api.state.triggers.get(old)._deleted = true;
    w.update();
    w.waitReady();
    expect(liveTriggers(api.state)).toHaveLength(1);
    expect(w.state.trigger_id === old).toBe(false);
    expect(liveTriggers(api.state)[0].prompt_template).toBe("Review the latest push.");
    expect(w.state.webhook_secret).toBe("repo-hook-trigger-webhook-secret");
});

test("changes the API can't make are refused", (t) => {
    fake(t);
    const w = webhook(t);
    w.create();
    w.redefine({ ...w.definition, kind: "cron", webhook_provider: undefined, cron_expr: "0 9 * * *", timezone: "UTC" });
    expect(() => w.update()).toThrow(/kind can't change/);
    w.redefine({ ...w.definition, kind: "webhook", cron_expr: undefined, timezone: undefined, webhook_provider: "gitlab" });
    expect(() => w.update()).toThrow(/webhook_provider can't change/);
    w.redefine({ ...w.definition, webhook_provider: "github", session_mode: "reuse", session_template: undefined, bound_session_id: "a1b2c3d4-e5f6-7890-abcd-ef1234567890" });
    expect(() => w.update()).toThrow(/session_mode can't change/);
}, { explore: false }); // makes the lifecycle test's requests, explored there

test("a webhook secret removed from Monk is replaced on update, the old one kept working for a grace period", (t) => {
    const api = fake(t);
    const w = webhook(t);
    w.create();
    t.secret("repo-hook-trigger-webhook-secret", "");
    w.update();
    const rotations = api.state.bodies.filter((b) => b.route.endsWith("rotate-secret"));
    expect(rotations).toHaveLength(1);
    // DigitalOcean's default grace period, not 0.
    expectUnset(rotations[0].body.grace);
    w.update();
    expect(api.state.bodies.filter((b) => b.route.endsWith("rotate-secret"))).toHaveLength(1);
    expectNoSecrets(api.state, [...w.output, JSON.stringify(w.state)]);
}, { explore: false }); // a lost rotation is rotated again by design; see the lost-create test

test("a renamed webhook secret is moved to its new secret, without a rotation", (t) => {
    const api = fake(t);
    const w = webhook(t);
    w.create();
    w.waitReady();
    w.redefine({ ...w.definition, webhook_secret_ref: "my-hook-secret" });
    w.update();
    expect(w.state.webhook_secret).toBe("my-hook-secret");
    expect(api.state.bodies.some((b) => b.route.endsWith("rotate-secret"))).toBe(false);
    // The value is in the new secret: the next update finds it there.
    w.update();
    expect(api.state.bodies.some((b) => b.route.endsWith("rotate-secret"))).toBe(false);
    // The default name follows the trigger's name; a new name moves it too.
    w.redefine({ ...w.definition, webhook_secret_ref: undefined });
    w.update();
    expect(w.state.webhook_secret).toBe("repo-hook-trigger-webhook-secret");
    expect(api.state.bodies.some((b) => b.route.endsWith("rotate-secret"))).toBe(false);
    expectNoSecrets(api.state, [...w.output, JSON.stringify(w.state)]);
}, { explore: false }); // makes the lifecycle test's requests, explored there

test("a webhook secret that can't be read is not taken as missing, and not rotated", (t) => {
    const api = fake(t);
    const w = webhook(t);
    w.create();
    const { "repo-hook-trigger-webhook-secret": _gone, ...others } = PERMITTED;
    w.redefine({ ...w.definition, "permitted-secrets": others } as any);
    expect(() => w.update()).toThrow(/Reading secret repo-hook-trigger-webhook-secret failed/);
    expect(api.state.bodies.some((b) => b.route.endsWith("rotate-secret"))).toBe(false);
}, { explore: false }); // fails on reading the secret, before any request of its own

test("trigger actions list executions and rotate the secret without printing it", (t) => {
    const api = fake(t);
    const w = webhook(t);
    w.create();
    api.state.executions.get(w.state.trigger_id!)!.push({
        execution_id: "exec-1", trigger_id: w.state.trigger_id, status: "failed", session_id: "s-1", run_id: "",
        failure_reason: "session create failed", created_at: "2026-12-03T10:00:00Z", updated_at: "2026-12-03T10:00:05Z",
        payload: "{\"ref\":\"main\"}", output_text: "transcript", output_truncated: false,
    });
    w.do("list-executions");
    expect(w.output.join("\n")).toContain("exec-1\tfailed");
    expect(w.output.join("\n")).toContain("session create failed");
    w.do("rotate-secret", { grace_period_seconds: "60" });
    expect(w.output.join("\n")).toContain("the old one works until");
    expectNoSecrets(api.state, w.output);
    w.do("get");
    expectNoSecrets(api.state, w.output);
}, { explore: false }); // a lost rotation in the action can't be recovered (the new secret was in the lost answer)

test("an invalid trigger fails before anything is sent", (t) => {
    const api = fake(t);
    expect(() => webhook(t, { cron_expr: "0 9 * * *" }).create()).toThrow(/for cron triggers/);
    expect(() => cron(t, { timezone: undefined }).create()).toThrow(/needs cron_expr and timezone/);
    expect(() => webhook(t, { output_mode: "email" }).create()).toThrow(/needs output_email/);
    expect(() => webhook(t, { session_template: undefined }).create()).toThrow(/needs session_template/);
    expect(api.state.bodies.length).toBe(0);
}, { explore: false }); // fails before any request

// ------------------------------------------------------------ regressions

test("a prompt changed while a lost create is pending is sent once the create is found", (t) => {
    const api = fake(t);
    api.fault("POST /harness-runtime/triggers", "lost", { times: 1 });
    api.fault("GET /harness-runtime/triggers", 400, { times: 3, after: 1 });
    const w = webhook(t);
    w.create();
    expect(w.state.create_sent ?? undefined).toBeDefined();
    w.redefine({ ...w.definition, prompt_template: "Review every push." });
    w.update();
    w.update();
    expect(liveTriggers(api.state)).toHaveLength(1);
    expect(liveTriggers(api.state)[0].prompt_template).toBe("Review every push.");
    // Its secret was in the lost answer: rotated once, at once.
    expect(api.state.bodies.filter((b) => b.route.endsWith("rotate-secret")).map((b) => b.body.grace)).toEqual(["0"]);
    expectNoSecrets(api.state, [...w.output, JSON.stringify(w.state)]);
}, { explore: false }); // injects its own faults

test("a readiness check never sends a trigger create again", (t) => {
    const api = fake(t);
    api.fault("POST /harness-runtime/triggers", "timeout", { times: 2 });
    const w = webhook(t);
    w.create();
    for (let i = 0; i < 4; i++) expect(() => w.checkReadiness()).toThrow();
    expect(t.http.requests().filter((r) => String(r).startsWith("POST https://api.digitalocean.com/v2/harness-runtime/triggers ")).length).toBe(2);
    w.update();
    expect(liveTriggers(api.state)).toHaveLength(1);
    expect(w.state.webhook_secret).toBe("repo-hook-trigger-webhook-secret");
}, { explore: false }); // injects its own fault

test("a webhook secret ref naming a secret the entity didn't write is refused before a trigger is made", (t) => {
    const api = fake(t);
    t.secret("my-hook-secret", "someone-elses-value");
    const w = webhook(t, { webhook_secret_ref: "my-hook-secret" });
    expect(() => w.create()).toThrow(/Secret my-hook-secret already holds a value this trigger didn't write/);
    expect(posts(api.state, "POST /harness-runtime/triggers")).toHaveLength(0);
    expect(liveTriggers(api.state)).toHaveLength(0);
    expect(w.output.join("\n").includes("someone-elses-value")).toBe(false);
}, { explore: false }); // fails before any request of its own

test("a webhook secret ref changed to a secret the entity didn't write is refused, the secret kept where it is", (t) => {
    const api = fake(t);
    const w = webhook(t);
    w.create();
    w.waitReady();
    t.secret("my-hook-secret", "someone-elses-value");
    w.redefine({ ...w.definition, webhook_secret_ref: "my-hook-secret" });
    expect(() => w.update()).toThrow(/Secret my-hook-secret already holds a value this trigger didn't write/);
    expect(w.state.webhook_secret).toBe("repo-hook-trigger-webhook-secret");
    expect(api.state.bodies.some((b) => b.route.endsWith("rotate-secret"))).toBe(false);
    // Pointed back at its own secret, it goes on as before.
    w.redefine({ ...w.definition, webhook_secret_ref: undefined });
    w.update();
    expect(w.state.webhook_secret).toBe("repo-hook-trigger-webhook-secret");
}, { explore: false }); // makes the lifecycle test's requests, explored there

// ------------------------------------------------------------ digest key in a secret

const WITH_DIGEST_KEY = { ...PERMITTED, [DIGEST_KEY]: true };

function cronWithDigestSecret(t: Test) {
    return t.entity(Trigger, {
        name: "nightly", kind: "cron", cron_expr: "0 9 * * 1-5", timezone: "America/New_York",
        session_template: MANIFEST, prompt_template: "Check the deploy.", output_mode: "slack",
        slack_webhook_secret_ref: "slack-url", digest_key_secret_ref: DIGEST_KEY, "permitted-secrets": WITH_DIGEST_KEY,
    } as any);
}

function patches(s: ManagedAgentsState): number {
    return s.bodies.filter((b) => b.route.startsWith("PATCH")).length;
}

test("with digest_key_secret_ref, a trigger's state holds no digest key, a new Slack URL is still sent, and the secret goes on delete", (t) => {
    const api = fake(t);
    const c = cronWithDigestSecret(t);
    c.create();
    c.waitReady();
    const made = liveTriggers(api.state)[0];
    expectUnset(c.state.digest_key);
    expect(c.state.digest_key_secret).toBe(DIGEST_KEY);
    c.update();
    if (!t.exploring) expect(patches(api.state)).toBe(0);
    t.secret("slack-url", SLACK + "-rotated");
    c.update();
    expect(made._slack).toBe(SLACK + "-rotated");
    if (!t.exploring) expect(patches(api.state)).toBe(1);
    expectUnset(c.state.digest_key);
    c.waitDeleted();
    expectUnset(c.state.digest_key_secret);
    expect(secretThere(t, DIGEST_KEY)).toBe(false);
}, { explore: false }); // a lone rotation's lost PATCH is sent again by design (it can't show); the rest is the lifecycle test's

test("a trigger's digest key kept in state moves to digest_key_secret_ref with nothing sent again", (t) => {
    const api = fake(t);
    const c = cron(t);
    c.create();
    expect(c.state.digest_key).toBeDefined();
    const sent = c.state.settings_digest;
    c.redefine({ ...c.definition, digest_key_secret_ref: DIGEST_KEY, "permitted-secrets": WITH_DIGEST_KEY } as any);
    c.update();
    if (!t.exploring) expect(patches(api.state)).toBe(0);
    expect(c.state.settings_digest).toBe(sent);
    expectUnset(c.state.digest_key);
    expect(c.state.digest_key_secret).toBe(DIGEST_KEY);
    expect(secretThere(t, DIGEST_KEY)).toBe(true);
    c.waitDeleted();
    expect(secretThere(t, DIGEST_KEY)).toBe(false);
});

test("a trigger's digest key secret the entity didn't write is used, and left on delete", (t) => {
    const api = fake(t);
    t.secret(DIGEST_KEY, "their-digest-key");
    const c = cronWithDigestSecret(t);
    c.create();
    expectUnset(c.state.digest_key);
    expectUnset(c.state.digest_key_secret);
    c.update();
    if (!t.exploring) expect(patches(api.state)).toBe(0);
    c.waitDeleted();
    expect(liveTriggers(api.state)).toHaveLength(0);
    expect(secretThere(t, DIGEST_KEY)).toBe(true);
});
