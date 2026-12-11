// Tests for the aws-secrets-manager secret, run by
// `monk entity test src/aws-secrets-manager`, against the fake in
// fake-secretsmanager.ts.
import { test, expect, Test } from "monk/test";
import { adoptionContract } from "../../monkec/test/adoption.ts";
import { Secret, SecretDefinition } from "../secret.ts";
import { secretsmanager, currentValue, SECRETS } from "./fake-secretsmanager.ts";

const SECRET: SecretDefinition = {
    region: "us-east-1",
    name: "shop/db-password",
    secret_ref: "shop-db-password",
    secret_description: "shop database password",
    tags: { team: "shop" },
};

function aws(t: Test) {
    t.provider("aws", { Access: "AKIAEXAMPLE", Secret: "secret" });
}

test("a secret is created from the Monk secret, and state holds no value", (t) => {
    aws(t);
    const api = t.use(secretsmanager);
    const s = t.entity(Secret, SECRET);
    s.secret("shop-db-password", "hunter2-hunter2");
    s.create();
    s.waitReady();
    expect(currentValue(api.state, "shop/db-password")).toBe("hunter2-hunter2");
    const live = api.state.secrets.get("shop/db-password");
    expect(live?.Tags.team).toBe("shop");
    expect(live?.Tags["monk.io/owner"]).toContain("secret");
    expect(live?.Description).toBe("shop database password");
    expect(s.state.arn).toBe(live?.ARN);
    expect(s.state.name).toBe("shop/db-password");
    expect(s.state.version_id).toBe(live?.current);
    expect(JSON.stringify(s.state)).not.toContain("hunter2");
    expect((s.state.value_hash ?? "").length).toBe(64);
});

test("a changed Monk secret is written as a new version; an unchanged one is not", (t) => {
    aws(t);
    const api = t.use(secretsmanager);
    const s = t.entity(Secret, SECRET);
    s.secret("shop-db-password", "first-value");
    s.create();
    const first = s.state.version_id;

    s.update();
    if (!t.exploring) expect(api.state.changes).toEqual(["CreateSecret shop/db-password"]);
    expect(s.state.version_id).toBe(first);

    s.secret("shop-db-password", "second-value");
    s.update();
    expect(currentValue(api.state, "shop/db-password")).toBe("second-value");
    expect(s.state.version_id).not.toBe(first);
    expect(s.state.version_id).toBe(api.state.secrets.get("shop/db-password")?.current);
});

test("description and tags follow the definition", (t) => {
    aws(t);
    const api = t.use(secretsmanager);
    const s = t.entity(Secret, SECRET);
    s.secret("shop-db-password", "v");
    s.create();
    s.redefine({ ...SECRET, secret_description: "new words", tags: { env: "prod" } });
    s.update();
    const live = api.state.secrets.get("shop/db-password");
    expect(live?.Description).toBe("new words");
    expect(live?.Tags.env).toBe("prod");
    expect(live?.Tags.team).toBe(undefined);
    expect(live?.Tags["monk.io/owner"]).toContain("secret");
});

test("a missing Monk secret fails clearly, or is generated when asked", (t) => {
    aws(t);
    const api = t.use(secretsmanager);
    const s = t.entity(Secret, SECRET);
    expect(() => s.create()).toThrow(/Monk secret shop-db-password is not set/);
    expect(api.state.secrets.size).toBe(0);

    const g = t.entity(Secret, { ...SECRET, generate_if_missing: true, generated_length: 24 });
    g.create();
    expect((currentValue(api.state, "shop/db-password") ?? "").length).toBe(24);
    // The generated value is kept in the Monk secret, so an update writes nothing new.
    g.update();
    expect(api.state.changes).toEqual(["CreateSecret shop/db-password"]);
}, { explore: false });

test("a secret that exists is refused unless adopted, and an adopted one is left as it is", (t) => {
    aws(t);
    const api = t.use(secretsmanager);
    const other = t.entity(Secret, { ...SECRET, secret_ref: "other" });
    other.secret("other", "theirs");
    other.create();

    const s = t.entity(Secret, SECRET);
    s.secret("shop-db-password", "ours");
    expect(() => s.create()).toThrow(/set adopt: true/);

    const before = api.state.changes.length;
    const a = t.entity(Secret, { ...SECRET, adopt: true, secret_description: "mine now?" });
    a.secret("shop-db-password", "ours");
    a.create();
    expect(a.state.existing).toBe(true);
    // Its value, description and tags are its owner's.
    expect(currentValue(api.state, "shop/db-password")).toBe("theirs");
    a.update();
    expect(currentValue(api.state, "shop/db-password")).toBe("theirs");
    expect(api.state.secrets.get("shop/db-password")?.Description).toBe("shop database password");
    a.do("costs");
    expect(JSON.parse(a.output[a.output.length - 1]).costs.month.amount).toBe("0.00");
    a.waitDeleted();
    expect(api.state.changes.length).toBe(before);
    expect(api.state.secrets.get("shop/db-password")?.DeletedDate).toBe(undefined);
}, { explore: false });

test("delete schedules the secret for deletion, and creating it again restores it", (t) => {
    aws(t);
    const api = t.use(secretsmanager);
    const s = t.entity(Secret, { ...SECRET, recovery_window_in_days: 7 });
    s.secret("shop-db-password", "v1");
    s.create();
    s.waitDeleted();
    expect(api.state.secrets.get("shop/db-password")?.DeletedDate).toBe(1);
    if (!t.exploring) expect(api.state.changes).toContain("DeleteSecret shop/db-password in 7 days");
    // Deleting again is done already.
    s.delete();

    // Run again (the same entity, so the secret carries its owner tag).
    s.secret("shop-db-password", "v2");
    s.create();
    expect(s.state.existing).toBe(false);
    expect(api.state.secrets.get("shop/db-password")?.DeletedDate).toBe(undefined);
    expect(currentValue(api.state, "shop/db-password")).toBe("v2");
});

test("force_delete deletes the secret at once", (t) => {
    aws(t);
    const api = t.use(secretsmanager);
    const s = t.entity(Secret, { ...SECRET, force_delete: true });
    s.secret("shop-db-password", "v1");
    s.create();
    s.waitDeleted();
    expect(api.state.secrets.size).toBe(0);
});

test("a secret whose create answer was lost is not created twice", (t) => {
    aws(t);
    const api = t.use(secretsmanager);
    api.fault("POST /", "lost", { times: 1, when: (req) => (req.headers["X-Amz-Target"] ?? "").indexOf("CreateSecret") >= 0 });
    const s = t.entity(Secret, SECRET);
    s.secret("shop-db-password", "v1");
    s.create();
    expect(api.state.secrets.size).toBe(1);
    expect(s.state.existing).toBe(false);
    s.waitDeleted();
    expect(api.state.secrets.get("shop/db-password")?.DeletedDate).toBe(1);
}, { explore: false });

test("costs report the monthly secret price", (t) => {
    aws(t);
    t.use(secretsmanager);
    const s = t.entity(Secret, { ...SECRET, estimated_monthly_api_calls: 100000 });
    s.secret("shop-db-password", "v1");
    s.do("costs");
    expect(JSON.parse(s.output.join("")).costs.month.amount).toBe("0.00");
    s.create();
    s.do("costs");
    expect(JSON.parse(s.output.join(""))).toEqual({ type: "aws-secrets-manager-secret", costs: { month: { amount: "0.90", currency: "USD" } } });
    s.do("get-cost-estimate");
    expect(s.output.join("\n")).toContain("$0.90 per month");
    if (!t.exploring) expect(t.http.requests().every((r) => r.indexOf(SECRETS) >= 0)).toBe(true);
}, { explore: false });

// The adoption rule (doc/resilience.md): someone else's secret is refused
// without adopt: true, used as it is with it (its value never written), and
// a secret whose create answer was lost is this entity's.
let contractApi: any;
adoptionContract("a Secrets Manager secret", {
    entity: Secret,
    definition: { ...SECRET, generate_if_missing: true },
    setup: (t) => { aws(t); contractApi = t.use(secretsmanager); },
    foreign: (_t) => {
        contractApi.state.secrets.set("shop/db-password", {
            ARN: `arn:aws:secretsmanager:us-east-1:123456789012:secret:shop/db-password-AbCdEf`, Name: "shop/db-password",
            Tags: { owner: "someone-else" }, versions: new Map([["v-theirs", "theirs"]]), current: "v-theirs",
        });
    },
    exists: (_t) => contractApi.state.secrets.has("shop/db-password") && !contractApi.state.secrets.get("shop/db-password").DeletedDate,
    writes: (_t) => contractApi.state.changes.length,
    loseCreate: (_t) => contractApi.fault("POST /", "lost", { times: 1, when: (req: any) => (req.headers["X-Amz-Target"] ?? "").indexOf("CreateSecret") >= 0 }),
});
