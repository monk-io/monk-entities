// End-to-end: a secret run by Monk from e2e/secret.yaml, with a value Monk
// generates, against the cluster's AWS credentials.
//
//   monk entity test --e2e src/aws-secrets-manager
import { e2e, expect } from "monk/e2e";
import { Secret } from "../secret.ts";

e2e("a secret is created from a generated Monk secret", (c) => {
    c.load("e2e/secret.yaml");
    c.run("aws-secrets-manager-e2e/secret");
    const s = c.entity(Secret, "aws-secrets-manager-e2e/secret");
    expect(s.ready).toBe(true);
    expect(s.state.arn).toContain(`:secret:monk-entities-test/e2e-${c.id}`);
    expect(s.state.existing ?? false).toBe(false);
    c.do("aws-secrets-manager-e2e/secret", "get-info");
});
