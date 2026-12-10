// A secret's lifecycle against the real Secrets Manager, replayed from
// test/recordings/ on plain runs. Record it again with:
//   set -a; . <file with AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY>; set +a
//   monk entity test --record --run recorded src/aws-secrets-manager
import { test, expect, Test } from "monk/test";
import { Secret } from "../secret.ts";

const API = "https://secretsmanager.us-east-1.amazonaws.com";

function live(t: Test) {
    t.recorded(API);
    t.provider("aws", {
        Access: t.env("AWS_ACCESS_KEY_ID", "AKIAEXAMPLE", { secret: true }),
        Secret: t.env("AWS_SECRET_ACCESS_KEY", "secret", { secret: true }),
    });
}

test("recorded: a secret is created, gets a new version, and is deleted", (t) => {
    live(t);
    const s = t.entity(Secret, {
        region: "us-east-1",
        name: "monk-entities-test/recorded-secret",
        secret_ref: "recorded-secret",
        secret_description: "monk-entities recorded test",
        tags: { purpose: "monk-entities-test" },
        force_delete: true,
    });
    s.secret("recorded-secret", "first-value-0123456789");
    s.create();
    s.waitReady();
    expect(s.state.arn).toContain(":secret:monk-entities-test/recorded-secret");
    const first = s.state.version_id;

    s.secret("recorded-secret", "second-value-0123456789");
    s.update();
    // A replayed recording holds no state: when exploration loses an answer
    // and the step runs again, the replay can hand back the same version.
    if (!t.exploring) expect(s.state.version_id).not.toBe(first);
    expect(JSON.stringify(s.state)).not.toContain("value-0123456789");

    s.delete();
});
