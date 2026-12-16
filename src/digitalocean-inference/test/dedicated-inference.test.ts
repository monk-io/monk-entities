// Tests for digitalocean-inference/dedicated-inference, run by
// `monk entity test src/digitalocean-inference`, against the fake
// Dedicated Inference API in fake-do-inference.ts.
import { test, expect, Test } from "monk/test";
import { adoptionContract } from "../../monkec/test/adoption.ts";
import { DedicatedInference, DedicatedInferenceDefinition } from "../dedicated-inference.ts";
import { inference, addInstance, InferenceState } from "./fake-do-inference.ts";

const MODEL = {
    model_slug: "mistralai/Mistral-7B-Instruct-v0.3",
    accelerators: [{ accelerator_slug: "gpu-mi300x1-192gb" }],
};

function fake(t: Test) {
    t.provider("digitalocean", { token: "test-token" });
    return t.use(inference);
}

function di(t: Test, extra: Partial<DedicatedInferenceDefinition> = {}) {
    return t.entity(DedicatedInference, {
        name: "chat-models",
        region: "atl1",
        model_deployments: [MODEL],
        ...extra,
        "permitted-secrets": {
            "chat-models-dedicated-inference-token": true,
            "my-di-token": true,
            "hf-token": true,
        },
    } as any);
}

function live(s: InferenceState): any[] {
    return [...s.instances.values()].filter((i) => !s.deleting.has(i.id));
}

/** Every token value the fake handed out. */
function values(s: InferenceState): string[] {
    return [...s.tokens.values()].flat().map((x) => x.value);
}

function expectNoTokens(s: InferenceState, texts: string[]) {
    for (const v of values(s)) for (const text of texts) expect(text.includes(v)).toBe(false);
}

test("a Dedicated Inference goes through its lifecycle", (t) => {
    const api = fake(t);
    const d = di(t);
    d.create();
    expect(live(api.state)).toHaveLength(1);
    const made = live(api.state)[0];
    expect(made.spec.vpc.uuid).toBe("vpc-atl1-default");
    expect(made.spec.enable_public_endpoint).toBe(true);
    expect(made.spec.model_deployments[0].accelerators[0]).toEqual({ accelerator_slug: "gpu-mi300x1-192gb", scale: 1, type: "prefill_decode" });
    expect(made.spec.model_deployments[0].model_provider).toBe("hugging_face");
    expect(d.state.existing ?? undefined).toBe(undefined);
    expect(d.state.token_secret).toBe("chat-models-dedicated-inference-token");
    // The token create returned is the one kept; no other is made.
    expect(api.state.tokens.get(made.id)).toHaveLength(1);
    expect(d.state.token_id).toBe(api.state.tokens.get(made.id)![0].id);
    expectNoTokens(api.state, [...d.output, JSON.stringify(d.state)]);

    d.waitReady();
    expect(d.state.status).toBe("active");
    expect(d.state.public_endpoint).toContain("public-dedicated-inference");

    d.redefine({ ...d.definition, model_deployments: [{ ...MODEL, accelerators: [{ accelerator_slug: "gpu-mi300x1-192gb", scale: 2 }] }] });
    d.update();
    const patch = api.state.bodies.filter((b) => b.route.startsWith("PATCH")).pop()!.body;
    // The deployment keeps its ID, so it is changed and not made anew.
    expect(patch.spec.model_deployments[0].model_id).toBe(made.spec.model_deployments[0].model_id);
    expect(made.spec.model_deployments[0].accelerators[0].scale).toBe(2);
    expect(api.state.tokens.get(made.id)).toHaveLength(1);

    d.waitDeleted();
    expect(api.state.instances.size).toBe(0);
});

test("a VPC and a private endpoint are taken as defined", (t) => {
    const api = fake(t);
    const d = di(t, { vpc_uuid: "vpc-atl1-other", enable_public_endpoint: false });
    d.create();
    d.waitReady();
    expect(live(api.state)[0].spec.vpc.uuid).toBe("vpc-atl1-other");
    expect(!d.state.public_endpoint).toBe(true);
    expect(d.state.private_endpoint).toContain("private-dedicated-inference");
}, { explore: false }); // makes the lifecycle test's requests, explored there

test("a region without a default VPC fails clearly", (t) => {
    const api = fake(t);
    const d = di(t, { region: "nyc2" });
    expect(() => d.create()).toThrow(/no default VPC in nyc2; set vpc_uuid/);
    expect(live(api.state)).toHaveLength(0);
}, { explore: false }); // fails before any create

test("a definition without models or GPUs fails before any create", (t) => {
    const api = fake(t);
    expect(() => di(t, { model_deployments: [] }).create()).toThrow(/at least one model/);
    expect(() => di(t, { name: "b", model_deployments: [{ model_slug: "x/y", accelerators: [] }] }).create()).toThrow(/at least one accelerator/);
    expect(api.state.bodies).toHaveLength(0);
}, { explore: false }); // fails before any request

test("a Hugging Face token is passed from its secret", (t) => {
    const api = fake(t);
    t.secret("hf-token", "hf_test_value");
    const d = di(t, { hugging_face_token_secret_ref: "hf-token" });
    d.create();
    expect(api.state.bodies[0].body.access_tokens).toEqual({ hugging_face_token: "hf_test_value" });
    expect(d.output.join("\n").includes("hf_test_value")).toBe(false);
}, { explore: false }); // makes the lifecycle test's requests, explored there

test("an update's API error that quotes the Hugging Face token hides it", (t) => {
    const api = fake(t);
    t.secret("hf-token", "hf_test_value");
    const d = di(t, { hugging_face_token_secret_ref: "hf-token" });
    d.create();
    d.redefine({ ...d.definition, model_deployments: [{ ...MODEL, accelerators: [{ accelerator_slug: "gpu-mi300x1-192gb", scale: 2 }] }] });
    api.fault("PATCH /dedicated-inferences/:id", 422, { body: { id: "unprocessable_entity", message: "bad token hf_test_value" } });
    let failure = "";
    try { d.update(); } catch (e) { failure = String(e); }
    expect(failure).toContain("(hidden)");
    expect([failure, ...d.output].join("\n").includes("hf_test_value")).toBe(false);
}, { explore: false }); // expects the API's 422

test("a lost create makes the instance once, and a token for it", (t) => {
    const api = fake(t);
    api.fault("POST /dedicated-inferences", "lost", { times: 1 });
    const d = di(t);
    d.create();
    expect(live(api.state)).toHaveLength(1);
    expect(d.state.existing ?? undefined).toBe(undefined);
    // A token that can't be made at create is made by the readiness check.
    d.waitReady();
    // The token create returned was lost with it, so the entity made one.
    const tokens = api.state.tokens.get(d.state.id!)!;
    expect(tokens.map((x) => x.name)).toEqual(["default", `monk-chat-models-${d.state.token_marker}`]);
    expect(d.state.token_id).toBe(tokens[1].id);
});

test("one someone else made is refused without adopt: true, and nothing is made", (t) => {
    const api = fake(t);
    const other = addInstance(api.state, {
        version: 1, name: "chat-models", region: "atl1", vpc: { uuid: "vpc-atl1-default" },
        enable_public_endpoint: true, model_deployments: [MODEL],
    });
    const d = di(t);
    expect(() => d.create()).toThrow(/adopt: true/);
    expect(d.state.id ?? undefined).toBe(undefined);
    expect(live(api.state).map((x) => x.id)).toEqual([other.id]);
    expect(t.http.requests().some((r) => !r.startsWith("GET"))).toBe(false);
}, { explore: false }); // makes no writes; the lookup is explored in the adopt: true test

test("one that existed before is used with adopt: true, never changed (no token is made on it), and left in place on delete", (t) => {
    const api = fake(t);
    const other = addInstance(api.state, {
        version: 1, name: "chat-models", region: "atl1", vpc: { uuid: "vpc-atl1-default" },
        enable_public_endpoint: true, model_deployments: [MODEL],
    });
    const d = di(t, { adopt: true });
    d.create();
    expect(d.state.id).toBe(other.id);
    expect(d.state.existing).toBe(true);
    d.waitReady();
    d.update();
    // Create, the readiness check and update send nothing that changes it.
    expect(t.http.requests().some((r) => !r.startsWith("GET"))).toBe(false);
    expect(d.state.token_id ?? undefined).toBe(undefined);
    expect(d.state.token_secret ?? undefined).toBe(undefined);
    expect(() => d.do("rotate-token")).toThrow(/keeps no token/);
    expect(() => d.do("create-token", { name: "extra", secret: "extra-token" })).toThrow(/is adopted.*create-token is refused/);
    expect(() => d.do("revoke-token", { token_id: "any" })).toThrow(/is adopted.*revoke-token is refused/);
    expect(t.http.requests().some((r) => !r.startsWith("GET"))).toBe(false);
    d.redefine({ ...d.definition, model_deployments: [{ ...MODEL, model_slug: "meta/llama-3.1-8b-instruct" }] });
    d.update();
    d.delete();
    // Neither redeployed nor deleted: nothing was sent that changes it.
    expect(t.http.requests().some((r) => !r.startsWith("GET"))).toBe(false);
    expect(live(api.state).map((x) => x.id)).toEqual([other.id]);
    expect(d.output.join("\n")).toContain("Monk doesn't delete it");
});

test("not ready until active; an error fails the check clearly", (t) => {
    const api = fake(t);
    const d = di(t);
    d.create();
    expect(() => d.checkReadiness()).toThrow();
    expect(d.output.join("\n")).toContain("provisioning");
    live(api.state)[0].status = "error";
    expect(() => d.checkReadiness()).toThrow(/failed: status error/);
}, { explore: false }); // injects an error status and expects the check to throw on it

test("no token is kept when create_token is false", (t) => {
    const api = fake(t);
    const d = di(t, { create_token: false });
    d.create();
    expect(d.state.token_id).toBe(undefined);
    expect(d.state.token_secret).toBe(undefined);
    expect(api.state.tokens.get(d.state.id!)!.map((x) => x.name)).toEqual(["default"]);
}, { explore: false }); // the lifecycle test explores the same requests

test("the token goes to the secret named by token_secret_ref", (t) => {
    fake(t);
    const d = di(t, { token_secret_ref: "my-di-token" });
    d.create();
    expect(d.state.token_secret).toBe("my-di-token");
}, { explore: false }); // makes the lifecycle test's requests, explored there

test("rotate-token replaces the entity's token", (t) => {
    const api = fake(t);
    const d = di(t);
    d.create();
    const old = d.state.token_id;
    d.do("rotate-token");
    const tokens = api.state.tokens.get(d.state.id!)!;
    expect(tokens.some((x) => x.id === old)).toBe(false);
    expect(tokens.map((x) => x.id)).toContain(d.state.token_id);
    expectNoTokens(api.state, d.output);
}, { explore: false }); // a lost token create in the action can't be recovered (its value was in the lost answer)

test("the token actions never print a token", (t) => {
    const api = fake(t);
    const d = di(t);
    d.create();
    d.do("create-token", { name: "ci", secret: "my-di-token" });
    expectNoTokens(api.state, d.output);
    d.do("list-tokens");
    expect(d.output.join("\n")).toContain("ci");
    expect(d.output.join("\n")).toContain("(the entity's)");
    expectNoTokens(api.state, d.output);
    const ci = api.state.tokens.get(d.state.id!)!.find((x) => x.name === "ci")!;
    d.do("revoke-token", { token_id: ci.id });
    expect(api.state.tokens.get(d.state.id!)!.some((x) => x.name === "ci")).toBe(false);
}, { explore: false }); // a lost token create in the action can't be recovered (its value was in the lost answer)

test("token actions refuse what would break the entity, or lack arguments", (t) => {
    fake(t);
    const d = di(t);
    d.create();
    expect(() => d.do("revoke-token", { token_id: d.state.token_id! })).toThrow(/rotate-token/);
    expect(() => d.do("create-token", { name: "x" })).toThrow(/Usage/);
    expect(() => d.do("revoke-token")).toThrow(/Usage/);
}, { explore: false }); // makes the lifecycle test's requests, explored there

test("sizes lists GPU sizes and prices", (t) => {
    fake(t);
    const d = di(t);
    d.do("sizes");
    expect(d.output.join("\n")).toContain("gpu-mi300x1-192gb");
}, { explore: false }); // one GET of a read-only action; a fault fails it, by design

test("deleting one that is already gone succeeds", (t) => {
    const api = fake(t);
    const d = di(t);
    d.create();
    api.state.instances.delete(d.state.id!);
    d.delete();
    expect(d.output.join("\n")).toContain("already deleted");
}, { explore: false }); // makes the lifecycle test's requests, explored there

test("delete waits until it is gone", (t) => {
    const api = fake(t);
    const d = di(t);
    d.create();
    d.delete();
    expect(() => d.checkDeleted()).toThrow();
    expect(d.output.join("\n")).toContain("deleting");
    d.checkDeleted();
    expect(api.state.instances.size).toBe(0);
}, { explore: false }); // expects checkDeleted to throw once, which a retried fault changes

test("a token that can't be made at create is made by the readiness check, and nothing is adopted", (t) => {
    const api = fake(t);
    api.fault("POST /dedicated-inferences", "lost", { times: 1 });
    api.fault("POST /dedicated-inferences/:id/tokens", 500, { times: 1 });
    const d = di(t);
    d.create();
    expect(d.state.existing ?? undefined).toBe(undefined);
    expect(d.state.token_pending).toBe(true);
    d.waitReady();
    expect(d.state.token_pending ?? undefined).toBe(undefined);
    expect(api.state.tokens.get(d.state.id!)!.some((x) => x.name === `monk-chat-models-${d.state.token_marker}`)).toBe(true);
    d.waitDeleted();
    expect(api.state.instances.size).toBe(0);
}, { explore: false }); // injects its own create and token faults; a second fault on top is the lifecycle test's

test("a lost create the listings miss for a while is the entity's own, not adopted, and deleted with it", (t) => {
    const api = fake(t);
    api.fault("POST /dedicated-inferences", "lost", { times: 1 });
    // The first listing (the look for one that existed) answers; the looks
    // after the lost create fail.
    api.fault("GET /dedicated-inferences", 500, { times: 30, after: 1 });
    const d = di(t);
    d.create(); // doesn't throw: a throwing step keeps no state
    expect(d.state.id).toBe(undefined);
    expect(d.state.create_sent ?? undefined).toBeDefined();
    d.waitReady();
    expect(live(api.state)).toHaveLength(1);
    expect(d.state.id).toBe(live(api.state)[0].id);
    expect(d.state.existing ?? undefined).toBe(undefined);
    d.waitDeleted();
    expect(api.state.instances.size).toBe(0);
    expect(d.state.existing ?? undefined).toBe(undefined);
    expect(d.state.token_marker ?? undefined).toBe(undefined);
}, { explore: false }); // the test makes its own faults

test("checks that aren't ready mint no token; the one that is mints one", (t) => {
    const api = fake(t);
    api.state.readyReads = 6;
    // The token create answered with is lost, and making one at create fails.
    api.fault("POST /dedicated-inferences", "lost", { times: 1 });
    api.fault("POST /dedicated-inferences/:id/tokens", 500, { times: 1 });
    const d = di(t);
    d.create();
    expect(d.state.token_pending).toBe(true);
    d.waitReady();
    const own = api.state.tokens.get(d.state.id!)!.filter((x) => x.name === `monk-chat-models-${d.state.token_marker}`);
    expect(own).toHaveLength(1);
    // One failed at create, one made by the check that is ready.
    expect(t.http.requests().filter((r) => /^POST \S*\/dedicated-inferences\/[^/ ]+\/tokens /.test(r))).toHaveLength(2);
    expect(t.http.requests().some((r) => r.startsWith("DELETE"))).toBe(false);
}, { explore: false }); // counts token creates, which faults change

test("a Hugging Face token secret that is missing fails clearly, naming the secret", (t) => {
    const api = fake(t);
    const d = di(t, { hugging_face_token_secret_ref: "hf-token" });
    expect(() => d.create()).toThrow(/Secret hf-token \(hugging_face_token_secret_ref\) is missing or empty/);
    expect(api.state.instances.size).toBe(0);
}, { explore: false }); // fails before any change

test("changing the region is refused", (t) => {
    fake(t);
    const d = di(t);
    d.create();
    d.redefine({ ...d.definition, region: "tor1" });
    expect(() => d.update()).toThrow(/region can't change/);
}, { explore: false }); // makes the lifecycle test's requests, explored there

test("an instance using another's Dedicated Inference changes nothing, and leaves the owner's token", (t) => {
    const api = fake(t);
    const a = di(t);
    a.create();
    const b = di(t);
    // Without adopt: true the other instance's is refused.
    expect(() => b.create()).toThrow(/adopt: true/);
    b.redefine({ ...b.definition, adopt: true });
    b.create();
    expect(b.state.existing).toBe(true);
    b.redefine({ ...b.definition, model_deployments: [{ ...MODEL, model_slug: "meta/llama-3.1-8b-instruct" }] });
    b.update();
    expect(api.state.bodies.some((x: any) => x.route === "PATCH /dedicated-inferences/:id")).toBe(false);
    expect(b.output.join("\n")).toContain("Monk doesn't update it");
    const tokens = api.state.tokens.get(a.state.id!)!;
    // Only the owner's token (the one its create answered with): the adopter made none.
    expect(tokens.map((x) => x.id)).toEqual([a.state.token_id]);
    expect(b.state.token_id ?? undefined).toBe(undefined);
    b.waitDeleted();
    expect(api.state.tokens.get(a.state.id!)!.some((x) => x.id === a.state.token_id)).toBe(true);
}, { explore: false }); // the adoption test explores the same requests

test("the list shows no names, so instances are read to find one; another's isn't taken", (t) => {
    const api = fake(t);
    const other = addInstance(api.state, {
        version: 1, name: "someone-else", region: "atl1", vpc: { uuid: "vpc-atl1-default" },
        enable_public_endpoint: true, model_deployments: [MODEL],
    });
    const d = di(t);
    d.create();
    expect(d.state.existing ?? undefined).toBe(undefined);
    expect(d.state.id).not.toBe(other.id);
    expect(live(api.state)).toHaveLength(2);
    expect(d.state.name).toBe("chat-models");
});

test("endpoints are URLs, also when DigitalOcean answers with a bare host", (t) => {
    const api = fake(t);
    const d = di(t);
    d.create();
    d.waitReady();
    expect(d.state.public_endpoint!.startsWith("https://")).toBe(true);
    live(api.state)[0].endpoints = { public_endpoint_fqdn: "abc-public-dedicated-inference.do-infra.ai" };
    d.checkReadiness();
    expect(d.state.public_endpoint).toBe("https://abc-public-dedicated-inference.do-infra.ai");
    expect(!d.state.private_endpoint).toBe(true);
}, { explore: false }); // edits the fake's answer mid-test; the lifecycle test explores the same requests

test("a delete sent again while the instance is being deleted waits for it", (t) => {
    const api = fake(t);
    const d = di(t);
    d.create();
    d.waitReady();
    d.delete();
    // DigitalOcean refuses a second delete while the first one goes on.
    d.delete();
    expect(d.output.join("\n")).toContain("Deleting Dedicated Inference chat-models");
    d.waitDeleted();
    expect([...api.state.instances.keys()].filter((id) => !api.state.deleting.has(id))).toHaveLength(0);
});

test("a delete tried again deletes what lost creates made, also one whose delete a try before started", (t) => {
    const api = fake(t);
    // A create whose answer is lost, and looks that fail after it: the
    // create is left pending.
    let failLists = true;
    api.fault("POST /dedicated-inferences", "lost", { times: 1 });
    api.fault("GET /dedicated-inferences", 500, { after: 1, times: 1000, when: () => failLists });
    const d = di(t);
    d.create();
    expect(d.state.create_sent ?? undefined).toBeDefined();
    failLists = false;
    // A create sent again made a second one, by the same name.
    const second = addInstance(api.state, {
        version: 1, name: "chat-models", region: "atl1", vpc: { uuid: "vpc-atl1-default" },
        enable_public_endpoint: true, model_deployments: [MODEL],
    });
    second.created_at = new Date().toISOString();
    // DigitalOcean lists one being deleted; deleting the second fails, so
    // the delete is tried again, and sends the first one's delete again.
    api.state.listDeleting = true;
    let failSecond = true;
    api.fault("DELETE /dedicated-inferences/:id", 500, { times: 1000, when: (req) => failSecond && req.params.id === second.id });
    expect(() => d.delete()).toThrow();
    expect(api.state.deleting.size).toBe(1);
    // Being deleted takes a while: reads keep finding it as deleting.
    const [first] = [...api.state.deleting.keys()];
    api.state.deleting.set(first, 100);
    failSecond = false;
    d.delete(); // the first one's delete is refused with 403: it is going already
    expect(live(api.state)).toHaveLength(0);
    expect(api.state.deleting.has(second.id)).toBe(true);
}, { explore: false }); // pins down its own faults

test("an update that changes nothing sends no PATCH, as DigitalOcean answers the spec (name on the instance, vpc_config)", (t) => {
    const api = fake(t);
    const d = di(t);
    d.create();
    d.waitReady();
    // The default, now said: nothing changes, so nothing is redeployed.
    d.redefine({ ...d.definition, enable_public_endpoint: true });
    d.update();
    expect(api.state.bodies.filter((b) => b.route === "PATCH /dedicated-inferences/:id")).toHaveLength(0);
});

let contractApi: any;
adoptionContract("a Dedicated Inference", {
    entity: DedicatedInference,
    definition: { name: "chat-models", region: "atl1", model_deployments: [MODEL] } as DedicatedInferenceDefinition,
    setup: (t) => {
        contractApi = fake(t);
    },
    foreign: (_t) => {
        addInstance(contractApi.state, {
            version: 1, name: "chat-models", region: "atl1", vpc: { uuid: "vpc-atl1-default" },
            enable_public_endpoint: true, model_deployments: [MODEL],
        });
    },
    exists: (_t) => live(contractApi.state).some((i) => (i.name ?? i.spec?.name) === "chat-models"),
    writes: (t) => t.http.requests().filter((r) => !r.startsWith("GET")).length,
    loseCreate: (_t) => contractApi.fault("POST /dedicated-inferences", "lost", { times: 1 }),
});
