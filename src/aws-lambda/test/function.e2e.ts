// End-to-end: a Node.js function run by Monk from e2e/function.yaml, with an
// IAM role from the aws-iam package, its code from a Monk blob, a permission
// and an invocation; then its code is updated to another blob and it is
// invoked again.
//
// The harness can't store blobs, so the two code versions are stored on the
// cluster first:
//
//   monk blobs store --name monk-entities-test-lambda-v1 src/aws-lambda/test/e2e/code-v1
//   monk blobs store --name monk-entities-test-lambda-v2 src/aws-lambda/test/e2e/code-v2
//   monk entity test --e2e src/aws-lambda
import { e2e, expect } from "monk/e2e";
import { LambdaFunction } from "../function.ts";
import { Permission } from "../permission.ts";
import { Invocation } from "../invocation.ts";

const V1 = "monk-entities-test-lambda-v1";
const V2 = "monk-entities-test-lambda-v2";

e2e("a function deployed from a blob is invoked, and updated to new code", (c) => {
    c.load("e2e/function.yaml", { vars: { code_blob: V1 } });
    // Run without waiting, so what it made is deleted even if it fails.
    c.run("aws-lambda-e2e/stack", { wait: false });
    c.waitReady("aws-lambda-e2e/stack", { timeout: 600 });

    const fn = c.entity(LambdaFunction, "aws-lambda-e2e/function");
    expect(fn.ready).toBe(true);
    expect(fn.state.function_name).toBe(`monk-entities-test-lambda-${c.id}`);
    expect(fn.state.runtime).toBe("nodejs20.x");
    expect(fn.state.role).toContain(`:role/monk-entities-test-lambda-${c.id}`);
    const sha1 = fn.state.code_sha256;

    const perm = c.entity(Permission, "aws-lambda-e2e/permission");
    expect(perm.ready).toBe(true);
    expect(perm.state.statement).toContain("s3.amazonaws.com");

    const inv = c.entity(Invocation, "aws-lambda-e2e/invocation");
    expect(inv.state.status_code).toBe(200);
    expect(inv.state.response_payload).toContain('"version":"v1"');
    expect(inv.state.response_payload).toContain("hello invocation");

    // What an action prints doesn't come back to the test; invoke fails if
    // the function does.
    c.do("aws-lambda-e2e/function", "invoke", { payload: '{"name":"e2e"}' });

    // New code: the function uploads it, and the invocation runs again
    // because the code's hash changed.
    c.load("e2e/function.yaml", { vars: { code_blob: V2 } });
    c.update("aws-lambda-e2e/stack");

    const fn2 = c.entity(LambdaFunction, "aws-lambda-e2e/function");
    expect(fn2.state.code_sha256).not.toBe(sha1);
    const inv2 = c.entity(Invocation, "aws-lambda-e2e/invocation");
    expect(inv2.state.response_payload).toContain('"version":"v2"');

    c.do("aws-lambda-e2e/function", "invoke", { payload: '{"name":"again"}' });
});
