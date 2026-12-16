// Recorded tests for digitalocean-agent, run by
// `monk entity test src/digitalocean-agent`.
//
// "a workspace and an agent go through their lifecycle on DigitalOcean" is
// a recording of a live run: it makes a workspace and an agent in it with an
// API key, waits for the agent to be deployed, changes its instruction and
// its endpoint's visibility, makes, regenerates and deletes API keys, and
// deletes both. To record it again:
//
//   DIGITALOCEAN_TOKEN=... DO_TEST_NAME=monk-qa-<something> \
//     monk entity test --record --run 'on DigitalOcean' src/digitalocean-agent
//
// "a knowledge base and its database go through their lifecycle on
// DigitalOcean" makes a knowledge base that crawls example.com, with the
// OpenSearch database DigitalOcean makes for it, and deletes both; it takes
// 10-20 minutes and bills the database by the hour while it runs.
//
// "a provider key DigitalOcean can't verify fails the create clearly on
// DigitalOcean" sends a fake OpenAI and Anthropic key; DigitalOcean checks
// keys with the provider, refuses both with 400, and makes nothing. A live
// provider key lifecycle needs a real key (see provider-key.test.ts):
//
//   DIGITALOCEAN_TOKEN=... DO_TEST_NAME=monk-qa-<something> \
//     monk entity test --record --run "can't verify" src/digitalocean-agent
//
// "an evaluation test case runs against an agent on DigitalOcean" makes a
// workspace, an agent in it, and a test case with a 2-row dataset (uploaded
// to the presigned Spaces URL), runs one evaluation against the agent (it
// bills a few hundred inference tokens), reads its results, changes the test
// case, and deletes the dataset, the agent and the workspace. DigitalOcean's
// API can't delete the test case: each recording leaves one named
// <DO_TEST_NAME>-eval behind, with no workspace once the test deletes its
// workspace, so the control panel doesn't show it (only DigitalOcean support
// can remove it). Record it again only when needed.
//
//   DIGITALOCEAN_TOKEN=... DO_TEST_NAME=monk-qa-<something> \
//     DO_EVAL_UPLOAD_HOST=gen-ai-evaluations-nyc3-<first 39 characters of the team id>.nyc3.digitaloceanspaces.com \
//     monk entity test --record --run "runs against an agent" src/digitalocean-agent
//
// In that recording the e-mails, user ids and the team id (also in the
// upload host) are replaced by hand, and so are the presigned URL's
// credential and signature.
//
// Neither the token nor the agent's API key is written to the recording;
// the created_by_email fields and the team id are replaced in it by hand,
// the model catalog is cut down to the model used, and a long run of
// readiness checks is cut down to its first and last two.
import { test, expect, Test } from "monk/test";
import { Agent } from "../agent.ts";
import { Workspace } from "../workspace.ts";
import { KnowledgeBase } from "../knowledge-base.ts";
import { ProviderKey } from "../provider-key.ts";
import { EvaluationTestCase } from "../evaluation-test-case.ts";

const API = "https://api.digitalocean.com/v2";
const RECORDED = "a workspace and an agent go through their lifecycle on DigitalOcean";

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

test(RECORDED, (t) => {
    digitalocean(t);
    const name = t.env("DO_TEST_NAME", "monk-qa-agent");
    const w = t.entity(Workspace, { name: `${name}-ws`, workspace_description: "monk entity test" });
    w.create();
    expect(w.state.existing ?? undefined).toBe(undefined);
    w.waitReady();

    const a = t.entity(Agent, {
        name,
        instruction: "Answer in one short sentence.",
        model_id: "OpenAI GPT-oss-120b",
        region: "tor1",
        workspace_uuid: w.state.id,
        create_api_key: true,
        api_key_secret_ref: `${name}-key`,
        "permitted-secrets": { [`${name}-key`]: true, [`${name}-extra`]: true },
    } as any);
    a.create();
    waitLong(a, 30); // deploying an agent takes a few minutes
    a.do("get");
    a.do("models");
    a.do("list-api-keys");
    a.redefine({ ...a.definition, instruction: "Answer in one word." });
    a.update();
    // The endpoint is made public, then private again, through
    // deployment_visibility: the readiness check after an update sets it.
    a.redefine({ ...a.definition, visibility: "public" });
    a.update();
    waitLong(a, 30);
    expect(a.state.visibility).toBe("public");
    a.redefine({ ...a.definition, visibility: "private" });
    a.update();
    waitLong(a, 30);
    expect(a.state.visibility).toBe("private");
    // The key actions: a second key, a new secret for the entity's own, and deleting the second.
    a.do("create-api-key", { name: `${name}-extra`, secret: `${name}-extra` });
    const extra = /\(([0-9a-f-]{36})\)/.exec(a.output.join("\n"))![1];
    a.do("regenerate-api-key");
    a.do("delete-api-key", { api_key_uuid: extra });
    expect(a.output.join("\n")).toContain(`Deleted API key ${extra}`);
    w.do("agents");
    expect(w.output.join("\n")).toContain(name);

    a.waitDeleted();
    w.waitDeleted();
    expect(a.state.id ?? undefined).toBe(undefined);
    expect(w.state.id ?? undefined).toBe(undefined);
}, { explore: false }); // a replay answers every look the way it was recorded, so it can't show what a lost request did; faults are explored on the fake APIs in agent.test.ts

const KB = "a knowledge base and its database go through their lifecycle on DigitalOcean";

test(KB, (t) => {
    digitalocean(t);
    const name = t.env("DO_TEST_NAME", "monk-qa-agent");
    const k = t.entity(KnowledgeBase, {
        name: `${name}-kb`,
        region: "tor1",
        embedding_model: "gte-large-en-v1.5",
        data_sources: [{ web_url: "https://example.com/", crawling_option: "scoped" }],
        tags: ["monk-qa"],
    });
    k.create();
    expect(k.state.database_created).toBe(true);
    waitLong(k, 40); // the knowledge base's OpenSearch database takes minutes
    k.do("data-sources");
    k.redefine({ ...k.definition, tags: ["monk-qa", "changed"] });
    k.update();
    k.do("get");
    // Deleting it deletes the database it made.
    k.waitDeleted();
    expect(k.state.id ?? undefined).toBe(undefined);
}, { explore: false }); // a replay answers every look the way it was recorded, so it can't show what a lost request did; faults are explored on the fake API in knowledge-base.test.ts

const FAKE_KEY = "a provider key DigitalOcean can't verify fails the create clearly on DigitalOcean";

// DigitalOcean checks a provider key with the provider before it keeps it,
// so a live lifecycle (create, rename, rotate, delete) needs a real OpenAI
// or Anthropic key; the fake API covers it in provider-key.test.ts. This
// records what DigitalOcean answers a key the provider doesn't take.
test(FAKE_KEY, (t) => {
    digitalocean(t);
    const name = t.env("DO_TEST_NAME", "monk-qa-agent");
    for (const provider of ["openai", "anthropic"] as const) {
        const k = t.entity(ProviderKey, {
            provider,
            name: `${name}-${provider}`,
            api_key_secret_ref: `${name}-${provider}-key`,
            "permitted-secrets": { [`${name}-${provider}-key`]: true },
        } as any);
        k.secret(`${name}-${provider}-key`, "sk-monk-qa-not-a-real-key");
        let failure = "";
        try {
            k.create();
        } catch (e) {
            failure = String(e);
        }
        expect(failure).toMatch(provider === "openai" ? /400 bad_request: invalid openai api key/ : /400 bad_request: invalid anthropic key/);
        expect(failure.includes("sk-monk-qa-not-a-real-key")).toBe(false);
        expect(k.state.id ?? undefined).toBe(undefined);
    }
}, { explore: false }); // a replay answers every look the way it was recorded, so it can't show what a lost request did; faults are explored on the fake API in provider-key.test.ts

const EVAL = "an evaluation test case runs against an agent on DigitalOcean";

test(EVAL, (t) => {
    digitalocean(t);
    // The dataset file is put at a presigned URL on this Spaces host, named
    // after the team (the team id is zeroed in the recording).
    t.recorded(`https://${t.env("DO_EVAL_UPLOAD_HOST", "gen-ai-evaluations-nyc3-000000000000000000000000000000000000000.nyc3.digitaloceanspaces.com")}`);
    const name = t.env("DO_TEST_NAME", "monk-qa-agent");
    const w = t.entity(Workspace, { name: `${name}-eval-ws`, workspace_description: "monk entity test" });
    w.create();
    w.waitReady();
    const a = t.entity(Agent, {
        name: `${name}-eval`,
        instruction: "Answer in one short sentence.",
        model_id: "OpenAI GPT-oss-120b",
        region: "tor1",
        workspace_uuid: w.state.id,
        create_api_key: false,
    });
    a.create();
    waitLong(a, 30); // deploying an agent takes a few minutes

    const c = t.entity(EvaluationTestCase, {
        name: `${name}-eval`,
        test_case_description: "monk entity test",
        workspace_uuid: w.state.id!,
        metrics: ["Correctness (general hallucinations)"],
        star_metric: "Ground truth faithfulness",
        success_threshold_pct: 50,
        rows: [
            { query: "What is 2+2?", expected_response: "4" },
            { query: "What color is the sky on a clear day?", expected_response: "Blue" },
        ],
    });
    c.create();
    c.waitReady();
    expect(c.state.dataset_made).toBe(true);
    c.do("metrics");
    expect(c.output.join("\n")).toContain("Ground truth faithfulness");
    c.do("get");
    c.do("run", { agent_uuids: a.state.id!, run_name: `${name}-eval-run` });
    const run = /Started evaluation run (\S+)/.exec(c.output.join("\n"))![1];
    // Live, the entity's waits don't wait: asked again while the run isn't done.
    for (let i = 0; i < 60; i++) {
        c.do("results", { run, wait: "600" });
        if (!/Not finished/.test(c.output.join("\n"))) break;
    }
    expect(c.output.join("\n")).toMatch(/: successful|: partially_successful/);
    c.do("runs");
    expect(c.output.join("\n")).toContain(run);
    // A new description and threshold are sent in place.
    c.redefine({ ...c.definition, test_case_description: "monk entity test, changed", success_threshold_pct: 60 });
    c.update();
    expect(c.output.join("\n")).toContain("Updated evaluation test case");

    // The dataset is deleted; the test case can't be, and is left (named in the output).
    c.delete();
    expect(c.output.join("\n")).toContain("DigitalOcean's API can't delete evaluation test cases");
    a.waitDeleted();
    w.waitDeleted();
}, { explore: false }); // a replay answers every look the way it was recorded, so it can't show what a lost request did; faults are explored on the fake API in evaluation-test-case.test.ts
