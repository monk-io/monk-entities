// The aws-iam entities against real IAM, replayed from test/recordings/ on
// plain runs. Record again with:
//   set -a; . <file with AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY>; set +a
//   monk entity test --record --run recorded src/aws-iam
// then replace the account ID and the role, user and access key IDs in
// test/recordings/ with placeholders (the repository is public).
import { test, expect, Test } from "monk/test";
import { IAMPolicy } from "../policy.ts";
import { IAMRole } from "../role.ts";
import { IAMUser } from "../user.ts";

const IAM = "https://iam.amazonaws.com";
const STS = "https://sts.amazonaws.com";

function live(t: Test) {
    t.recorded(IAM);
    t.recorded(STS);
    t.provider("aws", {
        Access: t.env("AWS_ACCESS_KEY_ID", "AKIAEXAMPLE", { secret: true }),
        Secret: t.env("AWS_SECRET_ACCESS_KEY", "secret", { secret: true }),
    });
}

const DOC = (actions: string[]) => ({
    Version: "2012-10-17",
    Statement: [{ Effect: "Allow", Action: actions, Resource: ["arn:aws:s3:::monk-entities-test-iam/*"] }],
});

test("recorded: a policy, a role and a user with an access key go through their lifecycle", (t) => {
    live(t);
    const p = t.entity(IAMPolicy, {
        policy_name: "monk-entities-test-iam-policy",
        path: "/monk-entities-test/",
        policy_description: "monk-entities recorded test",
        policy_document: DOC(["s3:GetObject"]),
        tags: { purpose: "monk-entities-test" },
    });
    p.create();
    p.waitReady(30);
    const arn = p.state.policy_arn!;
    expect(arn).toContain(":policy/monk-entities-test/monk-entities-test-iam-policy");
    expect(p.state.existing ?? false).toBe(false);

    p.redefine({ ...p.definition, policy_document: DOC(["s3:GetObject", "s3:ListBucket"]) });
    p.update();
    if (!t.exploring) expect(p.state.default_version_id).toBe("v2");

    const r = t.entity(IAMRole, {
        role_name: "monk-entities-test-iam-role",
        role_description: "monk-entities recorded test",
        assume_role_policy_document: {
            Version: "2012-10-17",
            Statement: [{ Effect: "Allow", Principal: { Service: "lambda.amazonaws.com" }, Action: "sts:AssumeRole" }],
        },
        attached_policies: [arn],
        tags: { purpose: "monk-entities-test" },
    });
    r.create();
    r.waitReady(30);
    expect(r.state.role_arn).toContain(":role/monk-entities-test-iam-role");
    expect(r.state.existing ?? false).toBe(false);

    r.redefine({ ...r.definition, role_description: "monk-entities recorded test, updated", max_session_duration: 7200 });
    r.update();
    r.do("get-info");
    expect(r.output.join("\n")).toContain("updated");

    const u = t.entity(IAMUser, {
        user_name: "monk-entities-test-iam-user",
        create_access_keys: true,
        attached_policy_arns: [arn],
        tags: { purpose: "monk-entities-test" },
    });
    u.create();
    const created = u.output.join("\n");
    u.waitReady(30);
    expect(u.state.user_arn).toContain(":user/monk-entities-test-iam-user");
    expect(u.state.access_key_id ?? "").toContain("AKIA");
    expect(created).toContain("monk-entities-test-iam-user-secret-access-key");
    const first = u.state.access_key_id;
    u.do("regenerate-access-keys");
    if (!t.exploring) expect(u.state.access_key_id).not.toBe(first);
    u.do("list-access-keys");

    u.delete();
    r.delete();
    p.delete();
});

const LIFECYCLE = "recorded: a policy, a role and a user with an access key go through their lifecycle";

/** Answers the first count calls of action with NoSuchEntity, as IAM does for what it shows nowhere yet. */
function notVisibleYet(t: Test, action: string, count: number) {
    let left = count;
    t.http.use(`POST ${IAM}/`, (req, next) => {
        if (left > 0 && req.body.indexOf(`Action=${action}&`) === 0) {
            left--;
            return { status: 404, headers: {}, body: "<ErrorResponse><Error><Type>Sender</Type><Code>NoSuchEntity</Code><Message>not found</Message></Error></ErrorResponse>" };
        }
        return next();
    });
}

test("recorded: a role just made is not ready while IAM does not show it, and a new policy is attached once IAM sees it", (t) => {
    t.recorded(IAM, { from: LIFECYCLE });
    t.recorded(STS, { from: LIFECYCLE });
    t.provider("aws", { Access: "AKIAEXAMPLE", Secret: "secret" });
    const p = t.entity(IAMPolicy, {
        policy_name: "monk-entities-test-iam-policy",
        path: "/monk-entities-test/",
        policy_description: "monk-entities recorded test",
        policy_document: DOC(["s3:GetObject"]),
        tags: { purpose: "monk-entities-test" },
    });
    p.create();
    notVisibleYet(t, "AttachRolePolicy", 2);
    const r = t.entity(IAMRole, {
        role_name: "monk-entities-test-iam-role",
        role_description: "monk-entities recorded test",
        assume_role_policy_document: {
            Version: "2012-10-17",
            Statement: [{ Effect: "Allow", Principal: { Service: "lambda.amazonaws.com" }, Action: "sts:AssumeRole" }],
        },
        attached_policies: [p.state.policy_arn!],
        tags: { purpose: "monk-entities-test" },
    });
    r.create();
    expect(r.state.role_arn ?? "").toContain(":role/monk-entities-test-iam-role");
    notVisibleYet(t, "GetRole", 1);
    if (!t.exploring) expect(() => r.checkReadiness()).toThrow(/not ready/);
    r.waitReady();
});
