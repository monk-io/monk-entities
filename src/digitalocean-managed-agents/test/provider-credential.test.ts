// Tests for the provider credential entity, run by `monk entity test src/digitalocean-managed-agents`
// against the fake in fake-do-managed-agents.ts.
import { test, expect, Test } from "monk/test";
import { ProviderCredential, ProviderCredentialDefinition } from "../provider-credential.ts";
import { addCredential, ManagedAgentsState } from "./fake-do-managed-agents.ts";
import { OAUTH_SECRET, PROVIDER_KEY, PROVIDER_KEY_2, PERMITTED, fake, routes, expectNoSecrets, expectUnset } from "./gateway.ts";
import { DIGEST_KEY, secretThere } from "./harness.ts";

// ------------------------------------------------------------ provider-credential

function credential(t: Test, extra: Partial<ProviderCredentialDefinition> = {}) {
    return t.entity(ProviderCredential, {
        provider: "exa", display_name: "Production key", kind: "api_key", api_key_secret_ref: "exa-key", ...extra,
        "permitted-secrets": PERMITTED,
    } as any);
}

function liveCreds(s: ManagedAgentsState): any[] {
    return [...s.credentials.values()].filter((c) => c.status !== "PROVIDER_CREDENTIAL_STATUS_DELETED");
}

test("a provider credential goes through its lifecycle, a new key rotated in place", (t) => {
    const api = fake(t);
    const c = credential(t);
    c.create();
    c.waitReady();
    expect(liveCreds(api.state)).toHaveLength(1);
    const made = liveCreds(api.state)[0];
    expect(made._apiKey).toBe(PROVIDER_KEY);
    expect(c.state.id).toBe(made.id);
    expectUnset(c.state.existing);
    expectNoSecrets([...c.output, JSON.stringify(c.state)]);

    t.secret("exa-key", PROVIDER_KEY_2);
    c.redefine({ ...c.definition, display_name: "Prod key" });
    c.update();
    expect(made._apiKey).toBe(PROVIDER_KEY_2);
    expect(made.display_name).toBe("Prod key");
    expect(c.state.id).toBe(made.id);

    c.redefine({ ...c.definition });
    c.update();
    expect(routes(api.state, "PATCH").length).toBe(1);
    expectNoSecrets([...c.output, JSON.stringify(c.state)]);

    c.waitDeleted();
    expect(liveCreds(api.state)).toHaveLength(0);
    expectUnset(c.state.id);
});

test("an OAuth client credential refuses changes the API can't make", (t) => {
    const api = fake(t);
    const c = credential(t, { kind: "oauth_client", api_key_secret_ref: undefined, client_id: "client-1", client_secret_ref: "oauth-secret" });
    c.create();
    expect(liveCreds(api.state)[0]._clientSecret).toBe(OAUTH_SECRET);
    c.redefine({ ...c.definition, client_id: "client-2" });
    expect(() => c.update()).toThrow(/client_id can't change/);
    c.redefine({ ...c.definition, client_id: "client-1", redirect_url: "https://app.example.com/cb" });
    expect(() => c.update()).toThrow(/redirect_url can't change/);
    c.redefine({ ...c.definition, redirect_url: undefined, kind: "api_key", client_id: undefined, client_secret_ref: undefined, api_key_secret_ref: "exa-key" });
    expect(() => c.update()).toThrow(/kind can't change/);
    c.redefine({ ...c.definition, kind: "oauth_client", client_id: "client-1", client_secret_ref: "oauth-secret", api_key_secret_ref: undefined, provider: "github" });
    expect(() => c.update()).toThrow(/provider can't change/);
    expectNoSecrets(c.output);
}, { explore: false }); // makes the lifecycle test's requests, explored there

test("a provider credential someone else made is refused, and with adopt: true used, not changed, and left in place", (t) => {
    const api = fake(t);
    const other = addCredential(api.state, "exa", "PRODUCTION KEY", "2026-01-01T00:00:00Z");
    expect(() => credential(t).create()).toThrow(/exists already and was not created by this entity; set adopt: true/);
    const c = credential(t, { adopt: true });
    c.create();
    expect(c.state.id).toBe(other.id);
    expect(c.state.existing).toBe(true);
    t.secret("exa-key", PROVIDER_KEY_2);
    c.redefine({ ...c.definition });
    c.update();
    expect(routes(api.state, "PATCH").length).toBe(0);
    expect(other._apiKey).toBe("someone-elses-key");
    c.waitDeleted();
    expect(liveCreds(api.state).map((x) => x.id)).toEqual([other.id]);
});

test("a lost provider credential create makes one credential", (t) => {
    const api = fake(t);
    api.fault("POST /action-gateway/provider-credentials", "lost", { times: 1 });
    const c = credential(t);
    c.create();
    c.waitReady();
    expect(liveCreds(api.state)).toHaveLength(1);
    expectUnset(c.state.existing);
});

test("a provider credential deleted outside Monk is made again by an update of the same definition", (t) => {
    const api = fake(t);
    const c = credential(t);
    c.create();
    c.waitReady();
    const old = c.state.id!;
    api.state.credentials.get(old).status = "PROVIDER_CREDENTIAL_STATUS_DELETED";
    c.update();
    c.waitReady();
    expect(liveCreds(api.state)).toHaveLength(1);
    expect(c.state.id === old).toBe(false);
    expect(liveCreds(api.state)[0]._apiKey).toBe(PROVIDER_KEY);
});

test("a changed key alone is rotated in place, the definition the same", (t) => {
    const api = fake(t);
    const c = credential(t);
    c.create();
    const made = liveCreds(api.state)[0];
    t.secret("exa-key", PROVIDER_KEY_2);
    c.update();
    expect(made._apiKey).toBe(PROVIDER_KEY_2);
    expect(c.state.id).toBe(made.id);
    c.update();
    expect(routes(api.state, "PATCH").length).toBe(1);
    expectNoSecrets([...c.output, JSON.stringify(c.state)]);
}, { explore: false }); // makes the lifecycle test's requests, explored there

test("a lost key rotation is sent again: the credential can't show it was applied", (t) => {
    const api = fake(t);
    const c = credential(t);
    c.create();
    const made = liveCreds(api.state)[0];
    api.fault("PATCH /action-gateway/provider-credentials/:id", 500, { times: 1 });
    t.secret("exa-key", PROVIDER_KEY_2);
    c.update();
    expect(made._apiKey).toBe(PROVIDER_KEY_2);
    // A PATCH that wasn't carried out while someone else edited the
    // credential (its updated_at moved): not taken as applied.
    api.fault("PATCH /action-gateway/provider-credentials/:id", 500, {
        times: 1,
        when: () => { made.updated_at = "2099-01-01T00:00:00Z"; return true; },
    });
    c.redefine({ ...c.definition, display_name: "Renamed key" });
    c.update();
    expect(made.display_name).toBe("Renamed key");
    expectNoSecrets([...c.output, JSON.stringify(c.state)]);
}, { explore: false }); // injects its own faults

test("a disabled credential fails the readiness check", (t) => {
    const api = fake(t);
    const c = credential(t);
    c.create();
    liveCreds(api.state)[0].status = "PROVIDER_CREDENTIAL_STATUS_DISABLED";
    expect(() => c.checkReadiness()).toThrow(/is disabled/);
}, { explore: false }); // expects the readiness check to throw

test("a credential create whose answer and lookups are lost is found by the readiness check, as its own", (t) => {
    const api = fake(t);
    api.fault("POST /action-gateway/provider-credentials", "lost", { times: 1 });
    api.fault("GET /action-gateway/provider-credentials", 400, { times: 3, after: 1 });
    const c = credential(t);
    c.create();
    c.waitReady();
    expect(liveCreds(api.state)).toHaveLength(1);
    expectUnset(c.state.existing);
    c.waitDeleted();
    expect(liveCreds(api.state)).toHaveLength(0);
}, { explore: false }); // injects its own faults

test("a credential without its secret fails before anything is sent, naming only the secret", (t) => {
    const api = fake(t);
    let failure = "";
    try { credential(t, { api_key_secret_ref: "missing-ref" }).create(); } catch (e) { failure = String(e); }
    expect(failure).toContain("Secret missing-ref");
    expect(() => credential(t, { kind: "none" }).create()).toThrow(/takes no credentials/);
    expect(api.state.bodies.length).toBe(0);
}, { explore: false }); // fails before any request

// ------------------------------------------------------------ regressions

test("removing base_url clears it", (t) => {
    const api = fake(t);
    const c = credential(t, { base_url: "https://api.example.com" });
    c.create();
    const { base_url: _b, ...rest } = c.definition as any;
    c.redefine(rest);
    c.update();
    expect(liveCreds(api.state)[0].base_url).toBe("");
    c.update();
    expect(c.output.join("\n")).toContain("up to date");
}, { explore: false }); // makes the lifecycle test's requests, explored there

test("credential_parameters can't be removed, and can't go with base_url", (t) => {
    const api = fake(t);
    const c = credential(t, { credential_parameters: { subdomain: "acme" } });
    c.create();
    const { credential_parameters: _p, ...rest } = c.definition as any;
    c.redefine(rest);
    expect(() => c.update()).toThrow(/credential_parameters can't be removed/);
    c.redefine({ ...rest, credential_parameters: { subdomain: "acme" }, base_url: "https://acme.example.com" } as any);
    expect(() => c.update()).toThrow(/base_url or credential_parameters, not both/);
    expect(routes(api.state, "PATCH")).toHaveLength(0);
}, { explore: false }); // fails before any request of its own

test("a key rotated while a lost create is pending is sent once the create is found", (t) => {
    const api = fake(t);
    api.fault("POST /action-gateway/provider-credentials", "lost", { times: 1 });
    api.fault("GET /action-gateway/provider-credentials", 400, { times: 3, after: 1 });
    const c = credential(t);
    c.create();
    expect(c.state.create_sent ?? undefined).toBeDefined();
    t.secret("exa-key", PROVIDER_KEY_2);
    c.update();
    c.update();
    expect(liveCreds(api.state)).toHaveLength(1);
    expect(liveCreds(api.state)[0]._apiKey).toBe(PROVIDER_KEY_2);
    expectNoSecrets([...c.output, JSON.stringify(c.state)]);
}, { explore: false }); // injects its own faults

// ------------------------------------------------------------ digest key in a secret

function credentialWithDigestSecret(t: Test, extra: Partial<ProviderCredentialDefinition> = {}) {
    return t.entity(ProviderCredential, {
        provider: "exa", display_name: "Production key", kind: "api_key", api_key_secret_ref: "exa-key",
        digest_key_secret_ref: DIGEST_KEY, ...extra, "permitted-secrets": { ...PERMITTED, [DIGEST_KEY]: true },
    } as any);
}

test("with digest_key_secret_ref, state holds no digest key, a new key is still sent, and the secret goes on delete", (t) => {
    const api = fake(t);
    const c = credentialWithDigestSecret(t);
    c.create();
    c.waitReady();
    const made = liveCreds(api.state)[0];
    expectUnset(c.state.digest_key);
    expect(c.state.digest_key_secret).toBe(DIGEST_KEY);
    expect(secretThere(t, DIGEST_KEY)).toBe(true);
    c.update();
    if (!t.exploring) expect(routes(api.state, "PATCH").length).toBe(0);
    t.secret("exa-key", PROVIDER_KEY_2);
    c.update();
    expect(made._apiKey).toBe(PROVIDER_KEY_2);
    if (!t.exploring) expect(routes(api.state, "PATCH").length).toBe(1);
    expectUnset(c.state.digest_key);
    expectNoSecrets([...c.output, JSON.stringify(c.state)]);
    c.waitDeleted();
    expectUnset(c.state.digest_key_secret);
    expect(secretThere(t, DIGEST_KEY)).toBe(false);
}, { explore: false }); // a lone rotation's lost PATCH is sent again by design (it can't show); the rest is the lifecycle test's

test("a digest key kept in state moves to digest_key_secret_ref with nothing sent again", (t) => {
    const api = fake(t);
    const c = credential(t);
    c.create();
    expect(c.state.digest_key).toBeDefined();
    const sent = c.state.sent_digest;
    c.redefine({ ...c.definition, digest_key_secret_ref: DIGEST_KEY, "permitted-secrets": { ...PERMITTED, [DIGEST_KEY]: true } } as any);
    c.update();
    if (!t.exploring) expect(routes(api.state, "PATCH").length).toBe(0);
    expect(c.state.sent_digest).toBe(sent);
    expectUnset(c.state.digest_key);
    expect(c.state.digest_key_secret).toBe(DIGEST_KEY);
    expect(secretThere(t, DIGEST_KEY)).toBe(true);
    c.waitDeleted();
    expect(secretThere(t, DIGEST_KEY)).toBe(false);
});

test("a digest key secret the entity didn't write is used as the key, and left on delete", (t) => {
    const api = fake(t);
    t.secret(DIGEST_KEY, "their-digest-key");
    const c = credentialWithDigestSecret(t);
    c.create();
    expectUnset(c.state.digest_key);
    expectUnset(c.state.digest_key_secret);
    c.update();
    if (!t.exploring) expect(routes(api.state, "PATCH").length).toBe(0);
    c.waitDeleted();
    expect(secretThere(t, DIGEST_KEY)).toBe(true);
});
