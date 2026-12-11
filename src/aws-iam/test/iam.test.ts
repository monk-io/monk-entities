// Tests for the aws-iam entities, run by `monk entity test src/aws-iam`,
// against the fake IAM API in fake-iam.ts.
import { test, expect, Test } from "monk/test";
import { adoptionContract } from "../../monkec/test/adoption.ts";
import { IAMRole, IAMRoleDefinition } from "../role.ts";
import { IAMPolicy, IAMPolicyDefinition } from "../policy.ts";
import { IAMUser, IAMUserDefinition } from "../user.ts";
import { iam, sts, IAMState, FakeRole, FakeUser, FakePolicy, ACCOUNT } from "./fake-iam.ts";

const TRUST = {
    Version: "2012-10-17",
    Statement: [{ Effect: "Allow", Principal: { Service: "lambda.amazonaws.com" }, Action: "sts:AssumeRole" }],
};

const ROLE: IAMRoleDefinition = {
    region: "us-east-1",
    role_name: "shop-lambda",
    assume_role_policy_document: TRUST,
    role_description: "shop functions",
    tags: { team: "shop" },
    attached_policies: ["arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole"],
};

const POLICY: IAMPolicyDefinition = {
    region: "us-east-1",
    policy_name: "shop-read",
    path: "/shop/",
    policy_description: "read the shop bucket",
    policy_document: {
        Version: "2012-10-17",
        Statement: [{ Effect: "Allow", Action: ["s3:GetObject"], Resource: ["arn:aws:s3:::shop/*"] }],
    },
    tags: { team: "shop" },
};
const POLICY_ARN = `arn:aws:iam::${ACCOUNT}:policy/shop/shop-read`;

const USER: IAMUserDefinition = {
    region: "us-east-1",
    user_name: "shop-ci",
    create_access_keys: true,
    attached_policy_arns: ["arn:aws:iam::aws:policy/ReadOnlyAccess"],
    tags: { team: "shop" },
};

function aws(t: Test) {
    t.provider("aws", { Access: "AKIAEXAMPLE", Secret: "secret" });
    t.use(sts);
}

/** A role someone else made, before any entity. */
function foreignRole(s: IAMState): FakeRole {
    const r: FakeRole = {
        name: "shop-lambda", arn: `arn:aws:iam::${ACCOUNT}:role/shop-lambda`, id: "AROAOTHER", path: "/", maxSession: 3600,
        trust: JSON.stringify(TRUST), tags: { owner: "someone" }, attached: ["arn:aws:iam::aws:policy/Theirs"], inline: new Map([["theirs", "{}"]]), hiddenFor: 0,
    };
    s.roles.set(r.name, r);
    return r;
}

function foreignUser(s: IAMState): FakeUser {
    const u: FakeUser = {
        name: "shop-ci", arn: `arn:aws:iam::${ACCOUNT}:user/shop-ci`, id: "AIDAOTHER", path: "/", tags: {},
        attached: ["arn:aws:iam::aws:policy/Theirs"], inline: new Map(), keys: [{ id: "AKIATHEIRS", secret: "x", status: "Active", created: "2025-01-01T00:00:00Z" }],
        groups: [], loginProfile: true, hiddenFor: 0,
    };
    s.users.set(u.name, u);
    return u;
}

// ---- roles

test("a role is created with its trust policy, tags and policies, and deleted with them", (t) => {
    aws(t);
    const api = t.use(iam);
    const r = t.entity(IAMRole, ROLE);
    r.create();
    r.waitReady();
    const live = api.state.roles.get("shop-lambda")!;
    expect(r.state.role_arn).toBe(live.arn);
    expect(r.state.role_id).toBe(live.id);
    expect(r.state.existing).toBe(false);
    expect(JSON.parse(live.trust)).toEqual(TRUST);
    expect(live.description).toBe("shop functions");
    expect(live.tags.team).toBe("shop");
    expect(live.tags["monk.io/owner"]).toContain("iam-role");
    expect(live.attached).toEqual(ROLE.attached_policies);

    r.do("get-info");
    expect(r.output.join("\n")).toContain("AWSLambdaBasicExecutionRole");

    live.inline.set("added-by-hand", "{}");
    r.delete();
    expect(api.state.roles.size).toBe(0);
});

test("a role follows its definition on update", (t) => {
    aws(t);
    const api = t.use(iam);
    const r = t.entity(IAMRole, ROLE);
    r.create();
    const trust = { ...TRUST, Statement: [{ ...TRUST.Statement[0], Principal: { Service: ["lambda.amazonaws.com", "edgelambda.amazonaws.com"] } }] };
    r.redefine({
        ...ROLE,
        assume_role_policy_document: JSON.stringify(trust),
        role_description: "shop and edge functions",
        max_session_duration: 7200,
        tags: { env: "prod" },
        attached_policies: ["arn:aws:iam::aws:policy/ReadOnlyAccess"],
    });
    r.update();
    const live = api.state.roles.get("shop-lambda")!;
    expect(JSON.parse(live.trust)).toEqual(trust);
    expect(live.description).toBe("shop and edge functions");
    expect(live.maxSession).toBe(7200);
    expect(live.tags.env).toBe("prod");
    expect("team" in live.tags).toBe(false);
    expect(live.tags["monk.io/owner"]).toContain("iam-role");
    expect(live.attached).toEqual(["arn:aws:iam::aws:policy/ReadOnlyAccess"]);

    // Nothing changed: nothing is written.
    const before = api.state.changes.length;
    r.update();
    if (!t.exploring) expect(api.state.changes.length).toBe(before);
});

test("a role that existed before is used, not changed, and left in place, with adopt: true", (t) => {
    aws(t);
    const api = t.use(iam);
    const theirs = foreignRole(api.state);
    const r = t.entity(IAMRole, { ...ROLE, adopt: true });
    r.create();
    expect(r.state.existing).toBe(true);
    expect(r.state.role_arn).toBe(theirs.arn);
    r.waitReady();
    // Its policies are its owner's business.
    expect(theirs.attached).toEqual(["arn:aws:iam::aws:policy/Theirs"]);

    r.redefine({ ...ROLE, role_description: "mine now?", adopt: true });
    r.update();
    expect(theirs.description).toBe(undefined);

    r.delete();
    expect(api.state.roles.get("shop-lambda")).toBe(theirs);
    expect(theirs.inline.size).toBe(1);
    expect(api.state.changes).toEqual([]);
});

test("a role made by an earlier run of the same entity is its own", (t) => {
    aws(t);
    const api = t.use(iam);
    // The create's answer is lost, then a later call of the step fails.
    t.fault("POST https://iam.amazonaws.com/", "lost", { times: 1, when: (req) => req.body.indexOf("Action=CreateRole&") === 0 });
    t.fault("POST https://iam.amazonaws.com/", 400, { times: 1, when: (req) => req.body.indexOf("Action=AttachRolePolicy&") === 0 });
    const r = t.entity(IAMRole, ROLE);
    expect(() => r.create()).toThrow();
    r.create();
    expect(r.state.existing).toBe(false);
    expect(api.state.roles.get("shop-lambda")!.attached).toEqual(ROLE.attached_policies);
    expect(api.state.changes.filter((c) => c.startsWith("CreateRole"))).toEqual(["CreateRole shop-lambda"]);
}, { explore: false });

test("a role trusting a condition key with a slash keeps the key whole", (t) => {
    aws(t);
    const api = t.use(iam);
    // Monk hands a key like aws:PrincipalTag/team over as nested maps.
    const trust = {
        Version: "2012-10-17",
        Statement: [{
            Effect: "Allow",
            Principal: { AWS: `arn:aws:iam::${ACCOUNT}:root` },
            Action: "sts:AssumeRole",
            Condition: { StringEquals: { "aws:PrincipalTag": { team: "shop" } } },
        }],
    };
    const r = t.entity(IAMRole, { ...ROLE, assume_role_policy_document: trust, attached_policies: [] as string[] });
    r.create();
    const doc = JSON.parse(api.state.roles.get("shop-lambda")!.trust);
    expect(doc.Statement[0].Condition.StringEquals).toEqual({ "aws:PrincipalTag/team": "shop" });
});

test("a role is not ready while IAM does not show it yet, and attaching waits for a new policy", (t) => {
    aws(t);
    const api = t.use(iam);
    api.state.lag = 3;
    const p = t.entity(IAMPolicy, POLICY);
    p.create();
    const r = t.entity(IAMRole, { ...ROLE, attached_policies: [p.state.policy_arn!] });
    r.create();
    expect(api.state.roles.get("shop-lambda")!.attached).toEqual([POLICY_ARN]);
    api.state.lag = 0;
    api.state.roles.get("shop-lambda")!.hiddenFor = 2;
    if (!t.exploring) expect(() => r.checkReadiness()).toThrow();
    r.waitReady();
});

test("a role still in use is not deleted until it is let go", (t) => {
    aws(t);
    const api = t.use(iam);
    const r = t.entity(IAMRole, ROLE);
    r.create();
    t.http.use("POST https://iam.amazonaws.com/", (req, next) =>
        req.body.indexOf("Action=DeleteRole&") === 0
            ? { status: 409, headers: {}, body: "<ErrorResponse><Error><Code>DeleteConflict</Code><Message>Cannot delete entity, must remove roles from instance profile first.</Message></Error></ErrorResponse>" }
            : next());
    expect(() => r.delete()).toThrow(/still in use/);
    expect(api.state.roles.size).toBe(1);
}, { explore: false });

test("deleting a role deleted elsewhere succeeds", (t) => {
    aws(t);
    const api = t.use(iam);
    const r = t.entity(IAMRole, ROLE);
    r.create();
    api.state.roles.clear();
    r.delete();
    expect(r.output.join("\n")).toContain("already deleted");
});

test("an IAM error carries its code and message", (t) => {
    aws(t);
    t.use(iam);
    const r = t.entity(IAMRole, { ...ROLE, assume_role_policy_document: "{not json", attached_policies: [] as string[] });
    expect(() => r.create()).toThrow(/MalformedPolicyDocument: This policy contains invalid Json/);
}, { explore: false });

// ---- policies

test("a policy is created, versioned on change, and deleted with its versions and attachments", (t) => {
    aws(t);
    const api = t.use(iam);
    const p = t.entity(IAMPolicy, POLICY);
    p.create();
    p.waitReady();
    expect(p.state.policy_arn).toBe(POLICY_ARN);
    expect(p.state.default_version_id).toBe("v1");
    expect(p.state.existing).toBe(false);
    const live = api.state.policies.get(POLICY_ARN)!;
    expect(live.tags["monk.io/owner"]).toContain("iam-policy");
    expect(live.description).toBe("read the shop bucket");

    for (let i = 0; i < 6; i++) {
        p.redefine({ ...POLICY, policy_document: { ...POLICY.policy_document, Statement: [{ Effect: "Allow", Action: [`s3:Get${i}`], Resource: ["*"] }] } });
        p.update();
    }
    // IAM keeps five versions; the oldest made way.
    expect(live.versions.length).toBe(5);
    const def = live.versions.find((v) => v.isDefault)!;
    expect(JSON.parse(def.doc).Statement[0].Action).toEqual(["s3:Get5"]);
    expect(p.state.default_version_id).toBe(def.id);

    p.do("get-info");
    expect(p.output.join("\n")).toContain("s3:Get5");

    const r = t.entity(IAMRole, { ...ROLE, attached_policies: [POLICY_ARN] });
    r.create();
    p.delete();
    expect(api.state.policies.size).toBe(0);
    expect(api.state.roles.get("shop-lambda")!.attached).toEqual([]);
});

test("an unchanged policy document makes no new version", (t) => {
    aws(t);
    const api = t.use(iam);
    const p = t.entity(IAMPolicy, POLICY);
    p.create();
    // The same document, as a JSON string with its keys in another order.
    p.redefine({ ...POLICY, policy_document: '{"Statement":[{"Resource":["arn:aws:s3:::shop/*"],"Action":["s3:GetObject"],"Effect":"Allow"}],"Version":"2012-10-17"}' });
    p.update();
    expect(api.state.policies.get(POLICY_ARN)!.versions.length).toBe(1);
});

test("a policy that existed before is used, not changed, and left in place, with adopt: true", (t) => {
    aws(t);
    const api = t.use(iam);
    const other = t.entity(IAMPolicy, POLICY);
    other.create();
    api.state.policies.get(POLICY_ARN)!.tags["monk.io/owner"] = "someone/else";
    api.state.changes = [];

    const p = t.entity(IAMPolicy, { ...POLICY, adopt: true, policy_document: { Version: "2012-10-17", Statement: [{ Effect: "Deny", Action: "*", Resource: "*" }] } });
    p.create();
    expect(p.state.existing).toBe(true);
    expect(p.state.policy_arn).toBe(POLICY_ARN);
    p.update();
    p.delete();
    expect(api.state.policies.get(POLICY_ARN)!.versions.length).toBe(1);
    expect(api.state.changes).toEqual([]);
});

// ---- users

test("a user gets its policies and an access key kept only in Monk secrets, and is deleted with them", (t) => {
    aws(t);
    const api = t.use(iam);
    const u = t.entity(IAMUser, USER);
    u.create();
    const created = u.output.join("\n");
    u.waitReady();
    const live = api.state.users.get("shop-ci")!;
    expect(u.state.user_arn).toBe(live.arn);
    expect(u.state.existing).toBe(false);
    expect(live.tags["monk.io/owner"]).toContain("iam-user");
    expect(live.attached).toEqual(USER.attached_policy_arns);
    expect(live.keys.length).toBe(1);
    expect(u.state.access_key_id).toBe(live.keys[0].id);
    // The secret access key is in neither state nor output.
    const secretKey = live.keys[0].secret;
    expect(JSON.stringify(u.state)).not.toContain(secretKey);
    expect(created).not.toContain(secretKey);
    expect(created).toContain("shop-ci-secret-access-key");

    // The key is in the Monk secrets, so an update makes no other.
    u.update();
    expect(live.keys.length).toBe(1);

    for (const a of ["get-user-info", "list-access-keys", "get-credentials"]) {
        u.do(a);
        expect(u.output.join("\n")).not.toContain(secretKey);
    }

    live.loginProfile = true;
    live.groups.push("devs");
    live.inline.set("extra", "{}");
    u.delete();
    expect(api.state.users.size).toBe(0);
    expect(u.state.access_key_id ?? undefined).toBe(undefined);
});

test("a user that existed before gets no policies or keys and is left in place, with adopt: true", (t) => {
    aws(t);
    const api = t.use(iam);
    const theirs = foreignUser(api.state);
    const u = t.entity(IAMUser, { ...USER, adopt: true });
    u.create();
    u.waitReady();
    expect(u.state.existing).toBe(true);
    expect(u.state.access_key_id ?? undefined).toBe(undefined);
    expect(theirs.attached).toEqual(["arn:aws:iam::aws:policy/Theirs"]);
    expect(theirs.keys.map((k) => k.id)).toEqual(["AKIATHEIRS"]);
    expect(() => u.do("create-access-keys")).toThrow(/adopt: true/);

    u.update();
    u.delete();
    expect(api.state.users.get("shop-ci")).toBe(theirs);
    expect(theirs.attached).toEqual(["arn:aws:iam::aws:policy/Theirs"]);
    expect(theirs.keys.length).toBe(1);
    expect(api.state.changes).toEqual([]);
});

test("a user's policies and key follow the definition", (t) => {
    aws(t);
    const api = t.use(iam);
    const u = t.entity(IAMUser, USER);
    u.create();
    const live = api.state.users.get("shop-ci")!;
    // Attached by someone else: not this entity's to detach.
    live.attached.push("arn:aws:iam::aws:policy/ByHand");
    u.redefine({ ...USER, attached_policy_arns: ["arn:aws:iam::aws:policy/AmazonS3ReadOnlyAccess"], create_access_keys: false, tags: { env: "ci" } });
    u.update();
    expect(live.attached).toEqual(["arn:aws:iam::aws:policy/ByHand", "arn:aws:iam::aws:policy/AmazonS3ReadOnlyAccess"]);
    expect(live.keys.length).toBe(0);
    expect(u.state.access_key_id ?? undefined).toBe(undefined);
    expect(live.tags).toEqual({ env: "ci", "monk.io/owner": live.tags["monk.io/owner"] });

    u.redefine({ ...USER, create_access_keys: true });
    u.update();
    expect(live.keys.length).toBe(1);
});

test("regenerating a key replaces it, and a key left by a lost answer is cleared away", (t) => {
    aws(t);
    const api = t.use(iam);
    const u = t.entity(IAMUser, USER);
    u.create();
    const live = api.state.users.get("shop-ci")!;
    const first = u.state.access_key_id;
    u.do("regenerate-access-keys");
    expect(live.keys.length).toBe(1);
    expect(u.state.access_key_id).not.toBe(first);
    expect(live.keys[0].id).toBe(u.state.access_key_id!);

    // A key whose answer never came: its secret is unknown, so it goes.
    live.keys.push({ id: "AKIALOST", secret: "unknown", status: "Active", created: "2026-01-01T00:00:00Z" });
    const second = u.state.access_key_id;
    u.do("regenerate-access-keys");
    expect(live.keys.map((k) => k.id)).toEqual([u.state.access_key_id!]);
    expect(u.state.access_key_id).not.toBe(second);
});

test("a lost CreateAccessKey answer is not sent again in the same step", (t) => {
    aws(t);
    const api = t.use(iam);
    t.fault("POST https://iam.amazonaws.com/", "lost", { times: 1, when: (req) => req.body.indexOf("Action=CreateAccessKey&") === 0 });
    const u = t.entity(IAMUser, USER);
    expect(() => u.create()).toThrow();
    expect(api.state.users.get("shop-ci")!.keys.length).toBe(1);
    // The next run finds its own user, clears the key it cannot know, and makes another.
    u.create();
    const live = api.state.users.get("shop-ci")!;
    expect(u.state.existing).toBe(false);
    expect(live.keys.map((k) => k.id)).toEqual([u.state.access_key_id!]);
}, { explore: false });

// ---- the adoption rule (doc/resilience.md): someone else's role, policy or
// user is refused without adopt: true, used as it is with it, and one whose
// create answer was lost is this entity's.

/** A policy someone else made, before any entity. */
function foreignPolicy(s: IAMState): FakePolicy {
    const p: FakePolicy = {
        name: "shop-read", arn: POLICY_ARN, id: "ANPAOTHER", path: "/shop/", tags: { owner: "someone" },
        versions: [{ id: "v1", doc: '{"Version":"2012-10-17","Statement":[]}', isDefault: true, created: "2025-01-01T00:00:00Z" }], nextVersion: 2, hiddenFor: 0,
    };
    s.policies.set(p.arn, p);
    return p;
}

const lose = (t: Test, action: string) =>
    t.fault("POST https://iam.amazonaws.com/", "lost", { times: 1, when: (req) => req.body.indexOf(`Action=${action}&`) === 0 });

let contractApi: any;
adoptionContract("an IAM role", {
    entity: IAMRole,
    definition: ROLE,
    setup: (t) => { aws(t); contractApi = t.use(iam); },
    foreign: (_t) => { foreignRole(contractApi.state); },
    exists: (_t) => contractApi.state.roles.has("shop-lambda"),
    writes: (_t) => contractApi.state.changes.length,
    loseCreate: (t) => lose(t, "CreateRole"),
});

adoptionContract("an IAM policy", {
    entity: IAMPolicy,
    definition: POLICY,
    setup: (t) => { aws(t); contractApi = t.use(iam); },
    foreign: (_t) => { foreignPolicy(contractApi.state); },
    exists: (_t) => contractApi.state.policies.has(POLICY_ARN),
    writes: (_t) => contractApi.state.changes.length,
    loseCreate: (t) => lose(t, "CreatePolicy"),
});

adoptionContract("an IAM user", {
    entity: IAMUser,
    definition: USER,
    setup: (t) => { aws(t); contractApi = t.use(iam); },
    foreign: (_t) => { foreignUser(contractApi.state); },
    exists: (_t) => contractApi.state.users.has("shop-ci"),
    writes: (_t) => contractApi.state.changes.length,
    loseCreate: (t) => lose(t, "CreateUser"),
});
