// What the Harness Runtime entities' tests share (environment-config,
// trigger, template): the fake, secrets, and expectations.
import { expect, Test } from "monk/test";
import { EnvironmentConfig, EnvironmentConfigDefinition } from "../environment-config.ts";
import { ProviderCredential } from "../provider-credential.ts";
import { managedAgents, ManagedAgentsState } from "./fake-do-managed-agents.ts";

/** Expects a state field (or any value) to be unset: undefined, or null as a state that dropped it reads. */
export function expectUnset(v: unknown) {
    expect(v ?? undefined).toBe(undefined);
}

export const OPENAI = "sk-test-openai-value-123";
export const SLACK = "https://hooks.slack.com/services/T000/B000/fake-slack-token";

export const MANIFEST = `apiVersion: agents.digitalocean.com/v1alpha1
kind: Agent
spec:
  runtime:
    adapter: opencode
  secrets:
    - name: OPENAI_API_KEY
      source: tenantSecret
      value: \${secret:openai-key}
`;

export const PERMITTED = {
    "openai-key": true,
    "slack-url": true,
    "repo-hook-trigger-webhook-secret": true,
    "my-hook-secret": true,
    "missing-key": true,
};

export function fake(t: Test) {
    t.provider("digitalocean", { token: "test-token" });
    t.secret("openai-key", OPENAI);
    t.secret("slack-url", SLACK);
    return t.use(managedAgents);
}

export function config(t: Test, extra: Partial<EnvironmentConfigDefinition> = {}) {
    return t.entity(EnvironmentConfig, { name: "support-agent", manifest_yaml: MANIFEST, ...extra, "permitted-secrets": PERMITTED } as any);
}

export function active(s: ManagedAgentsState): any[] {
    return [...s.configs.values()].filter((c) => !c.deleted).map((c) => c.config);
}

export function posts(s: ManagedAgentsState, route: string): any[] {
    return s.bodies.filter((b) => b.route === route).map((b) => b.body);
}

/** Every secret value the fake knows of. */
export function secretsOf(s: ManagedAgentsState): string[] {
    const out = [OPENAI, SLACK];
    for (const t of s.triggers.values()) if (t._secret) out.push(t._secret);
    return out;
}

export function expectNoSecrets(s: ManagedAgentsState, texts: string[]) {
    for (const v of secretsOf(s)) for (const text of texts) expect(text.includes(v)).toBe(false);
}

/** The secret tests name in digest_key_secret_ref. */
export const DIGEST_KEY = "digest-key";

/**
 * Whether secret name has a value, as an entity sees it: a credential
 * whose key is in it fails as missing only when it hasn't one.
 */
export function secretThere(t: Test, name: string): boolean {
    const probe = t.entity(ProviderCredential, {
        provider: "exa", display_name: "probe", kind: "api_key", api_key_secret_ref: name, "permitted-secrets": { [name]: true },
    } as any);
    try {
        probe.create();
    } catch (e) {
        return !/is missing or empty/.test(String(e));
    }
    return true;
}
