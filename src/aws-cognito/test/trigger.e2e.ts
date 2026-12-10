// End-to-end: a user pool with a PreSignUp Lambda trigger, run by Monk from
// e2e/trigger.yaml with entities of the aws-iam and aws-lambda packages: the
// function's role, the function, and the permission that lets Cognito invoke
// it. Creating users shows Cognito calls the function.
//
// The harness loads only the packages aws-cognito's code imports, so aws-iam
// and aws-lambda must be loaded on the cluster first:
//
//   monk load dist/aws-iam/MANIFEST dist/aws-lambda/MANIFEST
//   monk entity test --e2e src/aws-cognito
import { e2e, expect } from "monk/e2e";
import { UserPool } from "../user-pool.ts";

e2e("a PreSignUp trigger function is invoked by the user pool", (c) => {
    c.load("e2e/trigger.yaml");
    c.run("aws-cognito-trigger-e2e/stack", { wait: false });
    c.waitReady("aws-cognito-trigger-e2e/stack", { timeout: 900 });

    const pool = c.entity(UserPool, "aws-cognito-trigger-e2e/user-pool");
    expect(pool.ready).toBe(true);
    expect(pool.state.user_pool_name).toBe(`monk-entities-test-trigger-${c.id}`);
    c.do("aws-cognito-trigger-e2e/user-pool", "get-pool-info");

    // The function lets this user through...
    c.do("aws-cognito-trigger-e2e/user-pool", "create-user", {
        username: "allowed@example.com",
        message_action: "SUPPRESS",
        user_attributes: '{"email":"allowed@example.com"}',
    });
    // ...and refuses this one: Cognito ran it.
    expect(() => c.do("aws-cognito-trigger-e2e/user-pool", "create-user", {
        username: "blocked@example.com",
        message_action: "SUPPRESS",
        user_attributes: '{"email":"blocked@example.com"}',
    })).toThrow("monk-e2e-blocked");
    c.do("aws-cognito-trigger-e2e/user-pool", "list-users");
});
