// A function made from a blob, a permission on it and one-off invocations
// of it against the real Lambda API, replayed from test/recordings/ on plain
// runs.
//
// The function needs an execution role, which the test can't make (IAM is
// another package). Record it again with a role that Lambda may assume:
//   aws iam create-role --role-name monk-entities-test-lambda-role \
//     --assume-role-policy-document '{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":{"Service":"lambda.amazonaws.com"},"Action":"sts:AssumeRole"}]}'
//   sleep 15   # IAM propagation
//   set -a; . <file with AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY>; set +a
//   LAMBDA_ROLE_ARN=arn:aws:iam::<account>:role/monk-entities-test-lambda-role \
//     monk entity test --record --run recorded src/aws-lambda
//   aws iam delete-role --role-name monk-entities-test-lambda-role
// then replace the account ID in test/recordings/ with 123456789012, and the
// presigned code URLs (Location) GetFunction answers with.
import { test, expect, Test } from "monk/test";
import { LambdaFunction } from "../function.ts";
import { Permission } from "../permission.ts";
import { Invocation } from "../invocation.ts";

const API = "https://lambda.us-east-1.amazonaws.com";
const NAME = "monk-entities-test-fn";
const BLOB = "monk-entities-test-fn-code";

/** The function's code, as a stack would ship it in a blob. */
function handler(greeting: string): Record<string, string> {
    return {
        "index.js": `exports.handler = async (event) => {
    if (event && event.fail) throw new Error("asked to fail");
    return { ok: true, greeting: "${greeting}", got: event };
};
`,
        "package.json": '{"name":"monk-entities-test-fn","private":true}\n',
    };
}

function live(t: Test) {
    t.recorded(API);
    t.provider("aws", {
        Access: t.env("AWS_ACCESS_KEY_ID", "AKIAEXAMPLE", { secret: true }),
        Secret: t.env("AWS_SECRET_ACCESS_KEY", "secret", { secret: true }),
    });
}

/**
 * Recordings keep only a few response headers (Content-Type, Location, ...),
 * not the X-Amz-Function-Error and X-Amz-Executed-Version an invoke answers
 * with. On replays this puts them back as Lambda sent them: the handler
 * fails when the event has fail set.
 */
function invokeHeaders(t: Test): void {
    if (t.live) return;
    t.http.use(`POST ${API}/2015-03-31/functions/:fn/invocations`, (req, next) => {
        const resp = next();
        if (resp.fault || resp.status !== 200) return resp;
        const headers: Record<string, string> = { ...(resp.headers ?? {}), "X-Amz-Executed-Version": "$LATEST" };
        if (/"fail"\s*:\s*true/.test(req.body)) headers["X-Amz-Function-Error"] = "Unhandled";
        return { ...resp, headers };
    });
}

/**
 * A replay hands recorded answers out in order, not what Lambda holds: when
 * exploration fails the permission's first policy lookup and the step runs
 * again, the replay answers with the policy as it was after the statement
 * was added, and the statement would look like someone else's. On replays
 * this shows only the statements this run has added.
 */
function addedStatements(t: Test): void {
    if (t.live) return;
    const added = new Set<string>();
    t.http.use(`POST ${API}/2015-03-31/functions/:fn/policy`, (req, next) => {
        const resp = next();
        if (!(resp.status >= 400)) added.add(JSON.parse(req.body || "{}").StatementId);
        return resp;
    });
    t.http.use(`GET ${API}/2015-03-31/functions/:fn/policy`, (_req, next) => {
        const resp = next();
        if (resp.fault || resp.status !== 200) return resp;
        const body = JSON.parse(resp.body ?? "{}");
        const policy = JSON.parse(body.Policy ?? "{}");
        policy.Statement = (policy.Statement ?? []).filter((s: any) => added.has(s.Sid));
        if (policy.Statement.length === 0) {
            return { ...resp, status: 404, body: JSON.stringify({ Type: "User", Message: "The resource you requested does not exist." }), headers: { ...(resp.headers ?? {}), "x-amzn-ErrorType": "ResourceNotFoundException" } };
        }
        return { ...resp, body: JSON.stringify({ ...body, Policy: JSON.stringify(policy) }) };
    });
}

// What an invoke returned, and whether a statement was there before, are
// asserted only on the normal run: a replay hands the recorded answers out in
// order, so when exploration fails an invoke (never sent again) or a lookup
// and the step runs again, the replay answers it with the next recorded one.

/** Invocations made so far, from the requests list. */
function invocations(t: Test): number {
    return t.http.requests().filter((r) => r.startsWith(`POST ${API}/2015-03-31/functions/${NAME}/invocations`)).length;
}

test("recorded: a function is created, updated, invoked, given a permission, invoked once per change, and deleted", (t) => {
    live(t);
    invokeHeaders(t);
    addedStatements(t);
    const role = t.env("LAMBDA_ROLE_ARN", "arn:aws:iam::123456789012:role/monk-entities-test-lambda-role");
    const fnDef = {
        region: "us-east-1",
        function_name: NAME,
        blob_name: BLOB,
        runtime: "nodejs20.x",
        role,
        handler: "index.handler",
        timeout: 10,
        memory_size: 128,
        tags: { purpose: "monk-entities-test" },
    };
    t.blob(BLOB, handler("hello from monk-entities-test"));
    const f = t.entity(LambdaFunction, fnDef);
    f.create();
    expect(f.state.existing).toBe(false);
    f.waitReady(60);
    expect(f.state.function_arn).toContain(`:function:${NAME}`);
    const firstCode = f.state.code_sha256;

    // A configuration change alone keeps the code.
    f.redefine({ ...fnDef, memory_size: 256, environment: { variables: { GREETING: "hi" } } });
    f.update();
    f.waitReady(60);
    expect(f.state.memory_size).toBe(256);
    expect(f.state.code_sha256).toBe(firstCode);
    if (!t.exploring) {
        expect(t.http.requests().filter((r) => r.startsWith(`PUT ${API}/2015-03-31/functions/${NAME}/code`)).length).toBe(0);
    }

    f.do("invoke", { payload: '{"from":"invoke-action"}' });
    if (!t.exploring) expect(f.output.join("\n")).toContain("hello from monk-entities-test");
    if (!t.exploring) expect(f.output.join("\n")).toContain("invoke-action");

    // New code in the blob is uploaded by the next update.
    t.blob(BLOB, handler("hello again from monk-entities-test"));
    f.update();
    f.waitReady(60);
    if (!t.exploring) expect(f.state.code_sha256).not.toBe(firstCode);
    f.do("invoke", { payload: '{"from":"new-code"}' });
    if (!t.exploring) expect(f.output.join("\n")).toContain("hello again from monk-entities-test");

    // A permission for Cognito triggers.
    const pool = `arn:aws:cognito-idp:us-east-1:${f.state.function_arn!.split(":")[4]}:userpool/us-east-1_MonkTest`;
    const p = t.entity(Permission, {
        region: "us-east-1",
        function_name: NAME,
        statement_id: "monk-entities-test-cognito",
        principal: "cognito-idp.amazonaws.com",
        source_arn: pool,
    });
    p.create();
    p.waitReady(10);
    if (!t.exploring) expect(p.state.existing).toBe(false);
    const statement = JSON.parse(p.state.statement!);
    expect(statement.Principal.Service).toBe("cognito-idp.amazonaws.com");
    expect(statement.Condition.ArnLike["AWS:SourceArn"]).toBe(pool);

    // A one-off invocation runs once, again only when its input changes.
    const inv = t.entity(Invocation, { region: "us-east-1", function_name: NAME, payload: '{"step":1}' });
    inv.create();
    inv.waitReady(5);
    expect(inv.state.status_code).toBe(200);
    if (!t.exploring) expect(inv.state.function_error ?? undefined).toBe(undefined);
    if (!t.exploring) expect(JSON.parse(inv.state.response_payload!).got).toEqual({ step: 1 });
    const before = invocations(t);
    inv.update();
    if (!t.exploring) expect(invocations(t)).toBe(before);
    inv.redefine({ region: "us-east-1", function_name: NAME, payload: '{"step":2}' });
    inv.update();
    if (!t.exploring) expect(invocations(t)).toBe(before + 1);
    if (!t.exploring) expect(JSON.parse(inv.state.response_payload!).got).toEqual({ step: 2 });

    // A function error is reported, and fails the invocation unless told not to.
    const failing = t.entity(Invocation, { region: "us-east-1", function_name: NAME, payload: '{"fail":true}', fail_on_error: false });
    failing.create();
    if (!t.exploring) expect(failing.state.function_error).toBe("Unhandled");
    if (!t.exploring) expect(failing.state.response_payload).toContain("asked to fail");

    p.waitDeleted();
    inv.waitDeleted();
    failing.waitDeleted();
    f.waitDeleted();
});
