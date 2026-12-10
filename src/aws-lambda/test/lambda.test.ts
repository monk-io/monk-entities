// Tests for the aws-lambda permission and invocation entities and the
// function's invoke action, run by `monk entity test src/aws-lambda`,
// against the fake Lambda API in fake-lambda.ts.
import { test, expect, Test } from "monk/test";
import { Permission } from "../permission.ts";
import { Invocation } from "../invocation.ts";
import { LambdaFunction } from "../function.ts";
import { lambda } from "./fake-lambda.ts";

const POOL = "arn:aws:cognito-idp:us-east-1:123456789012:userpool/us-east-1_AbCdEf123";

const COGNITO = {
    region: "us-east-1",
    function_name: "pre-signup",
    statement_id: "allow-cognito",
    principal: "cognito-idp.amazonaws.com",
    source_arn: POOL,
};

function aws(t: Test) {
    t.provider("aws", { Access: "AKIAEXAMPLE", Secret: "secret" });
}

// ==================== permission ====================

test("a permission is added, found ready, and removed on delete", (t) => {
    aws(t);
    const api = t.use(lambda);
    const p = t.entity(Permission, COGNITO);
    p.create();
    p.waitReady();

    const list = api.state.policies.get("pre-signup")!;
    expect(list.length).toBe(1);
    expect(list[0].Sid).toBe("allow-cognito");
    expect(list[0].Action).toBe("lambda:InvokeFunction");
    expect(list[0].Principal).toEqual({ Service: "cognito-idp.amazonaws.com" });
    expect(list[0].Condition.ArnLike["AWS:SourceArn"]).toBe(POOL);
    expect(p.state.existing).toBe(false);
    expect(JSON.parse(p.state.statement!).Sid).toBe("allow-cognito");

    p.waitDeleted();
    expect(api.state.policies.get("pre-signup")!.length).toBe(0);
});

test("changing a permission replaces its statement", (t) => {
    aws(t);
    const api = t.use(lambda);
    const p = t.entity(Permission, COGNITO);
    p.create();
    p.redefine({ ...COGNITO, source_account: "123456789012" });
    p.update();
    let list = api.state.policies.get("pre-signup")!;
    expect(list.length).toBe(1);
    expect(list[0].Condition.StringEquals["AWS:SourceAccount"]).toBe("123456789012");

    p.redefine({ ...COGNITO, statement_id: "allow-cognito-2", source_account: "123456789012" });
    p.update();
    list = api.state.policies.get("pre-signup")!;
    expect(list.map((s: any) => s.Sid)).toEqual(["allow-cognito-2"]);
    expect(p.state.statement_id).toBe("allow-cognito-2");
});

test("an update that changes nothing leaves the statement alone", (t) => {
    aws(t);
    const api = t.use(lambda);
    const p = t.entity(Permission, COGNITO);
    p.create();
    const before = api.state.policies.get("pre-signup")![0];
    p.update();
    expect(api.state.policies.get("pre-signup")![0]).toBe(before);
}, { explore: false });

test("a statement that already exists is adopted and left in place", (t) => {
    aws(t);
    const api = t.use(lambda);
    const first = t.entity(Permission, COGNITO);
    first.create();
    const second = t.entity(Permission, COGNITO);
    second.create();
    expect(second.state.existing).toBe(true);
    second.waitDeleted();
    expect(api.state.policies.get("pre-signup")!.length).toBe(1);
}, { explore: false });

test("a permission whose function is gone counts as deleted", (t) => {
    aws(t);
    const api = t.use(lambda);
    const p = t.entity(Permission, { ...COGNITO, qualifier: "live" });
    p.create();
    expect(api.state.policies.get("pre-signup:live")!.length).toBe(1);
    api.state.functions.delete("pre-signup");
    p.waitDeleted();
}, { explore: false });

test("a permission on a missing function fails", (t) => {
    aws(t);
    t.use(lambda);
    const p = t.entity(Permission, { ...COGNITO, function_name: "nope" });
    expect(() => p.create()).toThrow(/Function not found/);
}, { explore: false });

// ==================== invocation ====================

const MIGRATE = {
    region: "us-east-1",
    function_name: "migrate",
    payload: '{"steps": 3}',
};

test("an invocation runs the function once and keeps the result", (t) => {
    aws(t);
    const api = t.use(lambda);
    const inv = t.entity(Invocation, MIGRATE);
    inv.create();
    inv.waitReady();
    expect(api.state.invocations.length).toBe(1);
    expect(api.state.invocations[0].event).toEqual({ steps: 3 });
    expect(inv.state.status_code).toBe(200);
    expect(inv.state.function_error ?? undefined).toBe(undefined);
    expect(JSON.parse(inv.state.response_payload!)).toEqual({ migrated: true, steps: 3 });
    expect(inv.state.executed_version).toBe("$LATEST");

    // Nothing changed: no second run.
    inv.update();
    expect(api.state.invocations.length).toBe(1);

    // A new payload or trigger runs it again.
    inv.redefine({ ...MIGRATE, payload: '{"steps": 4}' });
    inv.update();
    expect(api.state.invocations.length).toBe(2);
    inv.redefine({ ...MIGRATE, payload: '{"steps": 4}', trigger: "code-v2" });
    inv.update();
    expect(api.state.invocations.length).toBe(3);

    inv.waitDeleted();
    expect(api.state.invocations.length).toBe(3);
}, { explore: false });

test("an invocation's create can be retried", (t) => {
    aws(t);
    t.use(lambda);
    const inv = t.entity(Invocation, MIGRATE);
    inv.create();
    inv.waitReady();
    expect(inv.state.status_code).toBe(200);
});

test("a function that fails fails the invocation, unless told not to", (t) => {
    aws(t);
    const api = t.use(lambda);
    const inv = t.entity(Invocation, { region: "us-east-1", function_name: "broken" });
    expect(() => inv.create()).toThrow(/failed \(Unhandled\)/);

    const lenient = t.entity(Invocation, { region: "us-east-1", function_name: "broken", fail_on_error: false });
    lenient.create();
    lenient.waitReady();
    expect(lenient.state.function_error).toBe("Unhandled");
    expect(lenient.state.response_payload).toContain("boom");
    expect(api.state.invocations.length).toBe(2);
}, { explore: false });

test("a function still being created is waited for", (t) => {
    aws(t);
    const api = t.use(lambda);
    api.state.pending.set("migrate", 2);
    const inv = t.entity(Invocation, MIGRATE);
    inv.create();
    expect(api.state.invocations.length).toBe(1);
}, { explore: false });

test("an Event invocation is only queued", (t) => {
    aws(t);
    const api = t.use(lambda);
    const inv = t.entity(Invocation, { ...MIGRATE, invocation_type: "Event", qualifier: "live" });
    inv.create();
    expect(inv.state.status_code).toBe(202);
    expect(api.state.invocations[0].type).toBe("Event");
    expect(api.state.invocations[0].qualifier).toBe("live");
}, { explore: false });

test("a payload that is not JSON is refused before invoking", (t) => {
    aws(t);
    const api = t.use(lambda);
    const inv = t.entity(Invocation, { ...MIGRATE, payload: "{steps: 3" });
    expect(() => inv.create()).toThrow(/payload is not valid JSON/);
    expect(api.state.invocations.length).toBe(0);
}, { explore: false });

// ==================== function invoke action ====================

test("the function's invoke action sends the payload as the event and reports errors", (t) => {
    aws(t);
    const api = t.use(lambda);
    const f = t.entity(LambdaFunction, {
        region: "us-east-1",
        function_name: "migrate",
        role: "arn:aws:iam::123456789012:role/lambda",
        runtime: "nodejs20.x",
        handler: "index.handler",
        blob_name: "code",
    });
    f.create();
    expect(f.state.existing).toBe(true);
    f.do("invoke", { payload: '{"steps": 7}' });
    expect(api.state.invocations[0].event).toEqual({ steps: 7 });
    expect(f.output.join("\n")).toContain('"steps": 7');

    const b = t.entity(LambdaFunction, {
        region: "us-east-1",
        function_name: "broken",
        role: "arn:aws:iam::123456789012:role/lambda",
        runtime: "nodejs20.x",
        handler: "index.handler",
        blob_name: "code",
    });
    b.create();
    expect(() => b.do("invoke")).toThrow(/Unhandled/);
}, { explore: false });
