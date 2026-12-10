// End-to-end: secrets run by Monk from e2e/*.yaml against the cluster's AWS
// credentials: one with a value Monk generates, and one fed from a Monk
// secret that then changes, with an app wired to it.
//
//   monk entity test --e2e src/aws-secrets-manager
//
// The secrets are force-deleted (no recovery window) when the tests end.
import { e2e, expect } from "monk/e2e";
import { Secret } from "../secret.ts";

e2e("a secret is created from a generated Monk secret", (c) => {
    // Set empty, for the entity to generate a value into; set here, it is
    // removed when the test ends.
    c.secret(`aws-secrets-manager-e2e-${c.id}-generated`, "");
    c.load("e2e/secret.yaml");
    c.run("aws-secrets-manager-e2e/secret");
    const s = c.entity(Secret, "aws-secrets-manager-e2e/secret");
    expect(s.ready).toBe(true);
    expect(s.state.arn).toContain(`:secret:monk-entities-test/e2e-${c.id}`);
    expect(s.state.existing ?? false).toBe(false);
    c.do("aws-secrets-manager-e2e/secret", "get-info");
});

e2e("a secret follows its Monk secret, and serves an app", (c) => {
    const SECRET = "aws-secrets-manager-app-e2e/secret";
    const ref = `aws-secrets-manager-e2e-${c.id}`;
    c.secret(ref, `first-${c.id}`);
    c.load("e2e/secret-app.yaml", { vars: { ref } });
    c.run("aws-secrets-manager-app-e2e/stack");
    c.waitReady("aws-secrets-manager-app-e2e/stack", { timeout: 300 });

    const name = `monk-entities-test/e2e-app-${c.id}`;
    const first = c.entity(Secret, SECRET);
    expect(first.ready).toBe(true);
    expect(first.state.name).toBe(name);
    expect(first.state.arn).toContain(`:secret:${name}`);
    expect(first.state.version_id ?? "").not.toBe("");
    // Only a salted hash of the value is kept.
    expect(JSON.stringify(first.state)).not.toContain(`first-${c.id}`);

    c.waitLogs("aws-secrets-manager-app-e2e/app", `secret-arn=${first.state.arn} secret-name=${name}`, { timeout: 300 });

    // The value changes: an update writes a new version. (It changes by
    // pointing secret_ref at another Monk secret: setting the same one again
    // with c.secret makes the test's cleanup remove it twice, and fail.)
    const ref2 = `${ref}-2`;
    c.secret(ref2, `second-${c.id}`);
    c.load("e2e/secret-app.yaml", { vars: { ref: ref2 } });
    c.update("aws-secrets-manager-app-e2e/stack");
    const second = c.entity(Secret, SECRET);
    expect(second.state.arn).toBe(first.state.arn);
    expect(second.state.version_id ?? "").not.toBe("");
    expect(second.state.version_id).not.toBe(first.state.version_id);
    expect(second.state.value_hash).not.toBe(first.state.value_hash);

    // Unchanged: another update writes nothing.
    c.update("aws-secrets-manager-app-e2e/stack");
    expect(c.entity(Secret, SECRET).state.version_id).toBe(second.state.version_id);

    c.do(SECRET, "get-info");
    c.do(SECRET, "get-cost-estimate");
    c.do(SECRET, "costs");
});
