// Recorded tests for digitalocean-inference, run by
// `monk entity test src/digitalocean-inference`.
//
// "a dedicated inference goes through its lifecycle on DigitalOcean" is a
// recording of a live run: it serves Mistral 7B on one GPU,
// waits for the endpoint, makes, rotates and revokes access tokens, and
// deletes it.
// It takes 10-30 minutes and bills the GPU by the hour (about $3/hour for
// gpu-mi325x1-256gb in tor1). To record it again:
//
//   DIGITALOCEAN_TOKEN=... DO_TEST_NAME=monk-qa-<something> \
//     monk entity test --record --run 'on DigitalOcean' src/digitalocean-inference
//
// Neither the DigitalOcean token nor an endpoint token is written to the
// recording; a long run of readiness checks is cut down to its first and
// last two by hand (deletion checks too), to keep the recording small.
import { test, expect, Test } from "monk/test";
import { DedicatedInference } from "../dedicated-inference.ts";
import { ModelRouter } from "../model-router.ts";

const API = "https://api.digitalocean.com/v2";
const RECORDED = "a dedicated inference goes through its lifecycle on DigitalOcean";

/** Points t at DigitalOcean, or at the recording of from. */
function digitalocean(t: Test, from?: string) {
    t.recorded(API, from ? { from } : undefined);
    t.provider("digitalocean", { token: t.env("DIGITALOCEAN_TOKEN", "test-token", { secret: true }) });
}

/**
 * Waits for a resource that takes minutes to be ready: live, waitReady
 * checks without waiting the entity's period between checks, so it is run
 * again, up to rounds times, while the answer is "not ready".
 */
function waitLong(o: { waitReady(attempts?: number): void }, rounds: number) {
    for (let i = 1; ; i++) {
        try {
            o.waitReady(90);
            return;
        } catch (e) {
            if (i >= rounds || !/not ready/.test(String(e))) throw e;
        }
    }
}

/** Like waitLong, for deleting: a GPU takes minutes to be released. */
function waitLongDeleted(o: { waitDeleted(attempts?: number): void }, rounds: number) {
    for (let i = 1; ; i++) {
        try {
            o.waitDeleted(90);
            return;
        } catch (e) {
            if (i >= rounds || !/not deleted yet/.test(String(e))) throw e;
        }
    }
}

test(RECORDED, (t) => {
    digitalocean(t);
    const name = t.env("DO_TEST_NAME", "monk-qa-di");
    const d = t.entity(DedicatedInference, {
        name,
        region: "tor1",
        model_deployments: [{
            model_slug: t.env("DO_TEST_MODEL", "mistralai/Mistral-7B-Instruct-v0.3"),
            accelerators: [{ accelerator_slug: "gpu-mi325x1-256gb" }],
        }],
        token_secret_ref: `${name}-token`,
        "permitted-secrets": { [`${name}-token`]: true, [`${name}-extra`]: true },
    } as any);
    d.create();
    expect(d.state.existing ?? undefined).toBe(undefined);
    waitLong(d, 400); // a GPU and the model's weights take a while
    d.do("get");
    d.do("list-tokens");
    // The token actions: a second token, a new value for the entity's own,
    // and revoking the second.
    d.do("create-token", { name: `${name}-extra`, secret: `${name}-extra` });
    const extra = /Created token (\S+) /.exec(d.output.join("\n"))![1];
    d.do("rotate-token");
    d.do("revoke-token", { token_id: extra });
    d.do("list-tokens");
    expect(d.output.join("\n")).not.toContain(extra);
    waitLongDeleted(d, 400);
    expect(d.state.id ?? undefined).toBe(undefined);
}, { explore: false }); // a replay answers every look the way it was recorded, so it can't show what a lost request did; faults are explored on the fake API in dedicated-inference.test.ts

// "a model router goes through its lifecycle on DigitalOcean" is a recording
// of a live run: it makes a router from the general preset, renames it and
// replaces its configuration with one policy, shows it and the presets, and
// deletes it. A router costs nothing until it is called. To record it again:
//
//   DIGITALOCEAN_TOKEN=... DO_TEST_ROUTER=monk-qa-router-<unixtime> \
//     monk entity test --record --run 'model router goes' src/digitalocean-inference
//
// The token is not written to the recording. The recorder replaced the
// presets' display_name with redacted-N; they were put back by hand
// (General, Writing, Software Engineering, Knowledge Base & Document
// Intelligence).
const ROUTER = "a model router goes through its lifecycle on DigitalOcean";

test(ROUTER, (t) => {
    digitalocean(t);
    const name = t.env("DO_TEST_ROUTER", "monk-qa-router");
    const r = t.entity(ModelRouter, { name, router_description: "monk qa router", preset: "general" });
    r.create();
    expect(r.state.existing ?? undefined).toBe(undefined);
    r.waitReady(10);
    r.do("get");
    expect(r.output.join("\n")).toContain("summarization");
    r.redefine({
        name: `${name}-b`,
        router_description: "monk qa router, renamed",
        fallback_models: ["openai-gpt-5.4-mini"],
        policies: [{ task_slug: "summarization", models: ["openai-gpt-5.4-mini"], prefer: "cheapest" }],
    });
    r.update();
    expect(r.state.name).toBe(`${name}-b`);
    r.do("get");
    expect(r.output.join("\n")).toContain("task summarization (prefer cheapest): openai-gpt-5.4-mini");
    r.do("presets");
    expect(r.output.join("\n")).toContain("general");
    r.waitDeleted(10);
    expect(r.state.id ?? undefined).toBe(undefined);
}, { explore: false }); // a replay answers every look the way it was recorded, so it can't show what a lost request did; faults are explored on the fake API in model-router.test.ts
