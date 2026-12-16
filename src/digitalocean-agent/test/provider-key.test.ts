// Tests for the provider-key entity, run by
// `monk entity test src/digitalocean-agent`, against the fake in
// fake-do-evaluations.ts.
import { test, expect, Test } from "monk/test";
import { ProviderKey, ProviderKeyDefinition } from "../provider-key.ts";
import { evaluations, addKey, GOOD_KEYS, EvalState } from "./fake-do-evaluations.ts";
import { adoptionContract } from "../../monkec/test/adoption.ts";

const PERMITTED = { "openai-key": true, "anthropic-key": true };

function fake(t: Test) {
    t.provider("digitalocean", { token: "test-token" });
    t.secret("openai-key", GOOD_KEYS[0]);
    t.secret("anthropic-key", GOOD_KEYS[2]);
    return t.use(evaluations);
}

function key(t: Test, extra: Partial<ProviderKeyDefinition> = {}) {
    return t.entity(ProviderKey, {
        provider: "openai", name: "team-openai", api_key_secret_ref: "openai-key", ...extra,
        "permitted-secrets": PERMITTED,
    } as any);
}

function keys(s: EvalState, provider: "openai" | "anthropic" = "openai"): any[] {
    return [...s.keys[provider].values()];
}

/** No provider key the test used appears in texts. */
function expectNoSecrets(texts: string[]) {
    for (const k of GOOD_KEYS) {
        for (const text of texts) expect(text.includes(k)).toBe(false);
    }
}

function puts(t: Test): number {
    return t.http.requests().filter((r) => /^PUT \S*\/gen-ai\/openai\/keys\//.test(r)).length;
}

test("a provider key goes through its lifecycle, renamed and rotated in place", (t) => {
    const api = fake(t);
    const k = key(t);
    k.create();
    k.waitReady();
    expect(keys(api.state)).toHaveLength(1);
    const made = keys(api.state)[0];
    expect(made._apiKey).toBe(GOOD_KEYS[0]);
    expect(k.state.id).toBe(made.uuid);
    expect(k.state.existing ?? undefined).toBe(undefined);
    expect(k.state.sent_digest).toBeDefined();
    expectNoSecrets([...k.output, JSON.stringify(k.state)]);

    // The same key and name: nothing is sent.
    k.update();
    if (!t.exploring) expect(puts(t)).toBe(0);
    expect(k.output.join("\n")).toContain("up to date");

    // A new key in the secret, and a new name: one PUT carries both.
    t.secret("openai-key", GOOD_KEYS[1]);
    k.redefine({ ...k.definition, name: "team-openai-2" });
    k.update();
    expect(made._apiKey).toBe(GOOD_KEYS[1]);
    expect(made.name).toBe("team-openai-2");
    expect(k.state.id).toBe(made.uuid);
    expectNoSecrets([...k.output, JSON.stringify(k.state)]);

    k.do("get");
    expect(k.output.join("\n")).toContain("team-openai-2");
    k.do("agents");
    expect(k.output.join("\n")).toContain("No agents use the key");

    k.waitDeleted();
    expect(keys(api.state)).toHaveLength(0);
    expect(k.state.id ?? undefined).toBe(undefined);
});

test("an Anthropic key is made at the Anthropic keys", (t) => {
    const api = fake(t);
    const k = key(t, { provider: "anthropic", name: "team-anthropic", api_key_secret_ref: "anthropic-key" });
    k.create();
    expect(keys(api.state, "anthropic")).toHaveLength(1);
    expect(keys(api.state, "openai")).toHaveLength(0);
    k.waitDeleted();
    expect(keys(api.state, "anthropic")).toHaveLength(0);
}, { explore: false }); // the lifecycle test explores the same code on the OpenAI keys

let contractApi: { state: EvalState };

adoptionContract("a provider key", {
    entity: ProviderKey,
    definition: { provider: "openai", name: "team-openai", api_key_secret_ref: "openai-key", "permitted-secrets": PERMITTED } as any,
    setup: (t) => { contractApi = fake(t); },
    foreign: (_t) => { addKey(contractApi.state, "openai", "team-openai"); },
    exists: (_t) => keys(contractApi.state).some((k) => k.name === "team-openai"),
    writes: (t) => t.http.requests().filter((r) => !r.startsWith("GET ")).length,
    loseCreate: (_t) => (contractApi as any).fault("POST /gen-ai/openai/keys", "lost", { times: 1 }),
});

test("an adopted key is used, never changed, and left in place", (t) => {
    const api = fake(t);
    const theirs = addKey(api.state, "openai", "team-openai");
    const k = key(t, { adopt: true });
    k.create();
    expect(k.state.existing).toBe(true);
    expect(k.state.id).toBe(theirs.uuid);
    t.secret("openai-key", GOOD_KEYS[1]);
    k.update();
    expect(theirs._apiKey).toBe(GOOD_KEYS[0]);
    expect(k.output.join("\n")).toContain("was adopted");
    k.delete();
    expect(api.state.keys.openai.has(theirs.uuid)).toBe(true);
    expect(k.output.join("\n")).toContain("the openai key team-openai was adopted");
});

test("a key's provider can't change", (t) => {
    fake(t);
    const k = key(t);
    k.create();
    k.redefine({ ...k.definition, provider: "anthropic", api_key_secret_ref: "anthropic-key" });
    expect(() => k.update()).toThrow(/provider can't change \(it is openai\)/);
}, { explore: false }); // checks an error message, which faults change

test("a key DigitalOcean refuses fails the create clearly, without printing the key", (t) => {
    const api = fake(t);
    t.secret("openai-key", "sk-monk-qa-not-a-real-key");
    let failure = "";
    try {
        key(t).create();
    } catch (e) {
        failure = String(e);
    }
    expect(failure).toContain("invalid openai api key");
    expect(failure.includes("sk-monk-qa-not-a-real-key")).toBe(false);
    expect(keys(api.state)).toHaveLength(0);
}, { explore: false }); // checks an error message, which faults change

test("a key without its secret fails before anything is sent, naming only the secret", (t) => {
    const api = fake(t);
    expect(() => key(t, { api_key_secret_ref: "missing-key", "permitted-secrets": { "missing-key": true } } as any).create())
        .toThrow(/Secret missing-key \(the openai API key\) is missing or empty/);
    expect(keys(api.state)).toHaveLength(0);
    expect(t.http.requests().filter((r) => r.startsWith("POST"))).toHaveLength(0);
}, { explore: false }); // checks an error message, which faults change

test("a key deleted outside Monk counts as deleted, and an update makes it again", (t) => {
    const api = fake(t);
    const k = key(t);
    k.create();
    api.state.keys.openai.clear();
    k.update();
    expect(keys(api.state)).toHaveLength(1);
    expect(k.state.id).toBe(keys(api.state)[0].uuid);
    api.state.keys.openai.clear();
    k.delete();
    expect(k.output.join("\n")).toContain("not found (already deleted)");
});

test("a create whose response is lost makes the key once", (t) => {
    const api = fake(t);
    api.fault("POST /gen-ai/openai/keys", "lost", { times: 1 });
    const k = key(t);
    k.create();
    k.waitReady();
    expect(keys(api.state)).toHaveLength(1);
    expect(k.state.id).toBe(keys(api.state)[0].uuid);
    expect(k.state.existing ?? undefined).toBe(undefined);
    expect(k.state.sent_digest).toBeDefined();
});

test("a key agents use isn't deleted from under them", (t) => {
    const api = fake(t);
    const k = key(t);
    k.create();
    api.state.keyAgents.set(k.state.id!, [{ uuid: "agent-1", name: "support-bot" }]);
    expect(() => k.delete()).toThrow(/used by agents \(support-bot\)/);
    expect(keys(api.state)).toHaveLength(1);
    k.do("agents");
    expect(k.output.join("\n")).toContain("support-bot");
    api.state.keyAgents.clear();
    k.waitDeleted();
    expect(keys(api.state)).toHaveLength(0);
}, { explore: false }); // checks an error message, which faults change

// ------------------------------------------------------------ digest key in a secret

const DIGEST_KEY = "openai-key-digest-key";

function keyWithDigestSecret(t: Test, extra: Partial<ProviderKeyDefinition> = {}) {
    return t.entity(ProviderKey, {
        provider: "openai", name: "team-openai", api_key_secret_ref: "openai-key", digest_key_secret_ref: DIGEST_KEY, ...extra,
        "permitted-secrets": { ...PERMITTED, [DIGEST_KEY]: true },
    } as any);
}

/**
 * Whether secret name has a value, as an entity sees it: a key whose API
 * key is in it fails as missing only when it hasn't one.
 */
function secretThere(t: Test, name: string): boolean {
    const probe = t.entity(ProviderKey, {
        provider: "openai", name: "probe", api_key_secret_ref: name, "permitted-secrets": { [name]: true },
    } as any);
    try {
        probe.create();
    } catch (e) {
        return !/is missing or empty/.test(String(e));
    }
    return true;
}

test("with digest_key_secret_ref, state holds no digest key, a new API key is still sent, and the secret goes on delete", (t) => {
    const api = fake(t);
    const k = keyWithDigestSecret(t);
    k.create();
    k.waitReady();
    const made = keys(api.state)[0];
    expect(k.state.digest_key ?? undefined).toBe(undefined);
    expect(k.state.digest_key_secret).toBe(DIGEST_KEY);
    expect(k.state.sent_digest).toBeDefined();
    expect(secretThere(t, DIGEST_KEY)).toBe(true);

    k.update();
    if (!t.exploring) expect(puts(t)).toBe(0);
    t.secret("openai-key", GOOD_KEYS[1]);
    k.update();
    expect(made._apiKey).toBe(GOOD_KEYS[1]);
    if (!t.exploring) expect(puts(t)).toBe(1);
    expect(k.state.digest_key ?? undefined).toBe(undefined);
    expectNoSecrets([...k.output, JSON.stringify(k.state)]);

    k.waitDeleted();
    expect(keys(api.state).filter((x) => x.name === "team-openai")).toHaveLength(0);
    expect(secretThere(t, DIGEST_KEY)).toBe(false);
    expect(k.state.digest_key_secret ?? undefined).toBe(undefined);
});

test("a digest key kept in state moves to digest_key_secret_ref, and back, with nothing sent again", (t) => {
    const api = fake(t);
    // Made without the ref: the key is in state, as before the field.
    const k = key(t);
    k.create();
    const made = keys(api.state)[0];
    expect(k.state.digest_key).toBeDefined();
    const sent = k.state.sent_digest;

    k.redefine({ ...k.definition, digest_key_secret_ref: DIGEST_KEY, "permitted-secrets": { ...PERMITTED, [DIGEST_KEY]: true } } as any);
    k.update();
    // The same key, now in the secret: the same digest, so the API key isn't sent again.
    if (!t.exploring) expect(puts(t)).toBe(0);
    expect(k.state.sent_digest).toBe(sent);
    expect(k.state.digest_key ?? undefined).toBe(undefined);
    expect(k.state.digest_key_secret).toBe(DIGEST_KEY);
    expect(secretThere(t, DIGEST_KEY)).toBe(true);

    t.secret("openai-key", GOOD_KEYS[1]);
    k.update();
    expect(made._apiKey).toBe(GOOD_KEYS[1]);
    const rotated = k.state.sent_digest;

    // Without the ref again, the key goes back to state and the secret is removed.
    k.redefine({ ...k.definition, digest_key_secret_ref: undefined, "permitted-secrets": { ...PERMITTED, [DIGEST_KEY]: true } } as any);
    k.update();
    expect(k.state.sent_digest).toBe(rotated);
    expect(k.state.digest_key).toBeDefined();
    expect(k.state.digest_key_secret ?? undefined).toBe(undefined);
    expect(secretThere(t, DIGEST_KEY)).toBe(false);
    if (!t.exploring) expect(puts(t)).toBe(1);
});

test("a digest key secret the entity didn't write is used as the key, never written over, and left on delete", (t) => {
    const api = fake(t);
    t.secret(DIGEST_KEY, "their-digest-key");
    const k = keyWithDigestSecret(t);
    k.create();
    const made = keys(api.state)[0];
    expect(k.state.digest_key ?? undefined).toBe(undefined);
    expect(k.state.digest_key_secret ?? undefined).toBe(undefined);
    k.update();
    if (!t.exploring) expect(puts(t)).toBe(0);
    // The digest is made with the secret's key: another key there changes it.
    t.secret(DIGEST_KEY, "another-digest-key");
    k.update();
    if (!t.exploring) expect(puts(t)).toBe(1);
    expect(made._apiKey).toBe(GOOD_KEYS[0]);
    k.waitDeleted();
    expect(keys(api.state).filter((x) => x.name === "team-openai")).toHaveLength(0);
    expect(secretThere(t, DIGEST_KEY)).toBe(true);
});

test("a digest key secret not in permitted-secrets fails clearly, naming the field", (t) => {
    const api = fake(t);
    const k = key(t, { digest_key_secret_ref: "not-permitted" });
    expect(() => k.create()).toThrow(/Reading secret not-permitted failed.*digest_key_secret_ref must be listed in permitted-secrets/);
    expect(keys(api.state)).toHaveLength(0);
}, { explore: false }); // checks an error message, which faults change
