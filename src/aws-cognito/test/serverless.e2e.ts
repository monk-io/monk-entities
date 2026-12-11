// End-to-end: a serverless customers API run by Monk from e2e/serverless.yaml,
// with Cognito for sign-in and an admin group, an HTTP API with a JWT
// authorizer and CORS, two Lambda functions running the same TypeScript
// handler (serverless/handler.ts; one zip, one container image), and
// DynamoDB tables for the customers and for idempotency keys.
//
// The probe signs in as an admin, a user who isn't one and an M2M client,
// and checks against both functions that:
//   - a request without a token is refused by the API (401)
//   - a user who isn't an admin is refused by the handler (403)
//   - an admin creates a customer (201), and the same Idempotency-Key
//     sent again gets the same answer without making a second customer
//   - the M2M client, with the customers/write scope, creates one (201)
//   - a bad body is a 400 that carries the correlation ID
//   - CORS preflights allow the Idempotency-Key header
//
// The harness loads only aws-cognito; aws-iam, aws-lambda, aws-api-gateway,
// aws-dynamo-db and aws-ecr come from the catalog. It can't store blobs or
// push images, so first build the handler, store the zip function's code
// and push the container function's image. push-image.sh needs only monk
// and podman (or docker): Monk makes the ECR repository (registry.yaml) and
// its docker-login action gives the registry password. Delete the
// repository after with serverless/push-image.sh --delete:
//
//   sh src/aws-cognito/test/serverless/build.sh
//   monk blobs store --name monk-entities-test-customers-api src/aws-cognito/test/serverless/dist
//   export CUSTOMERS_IMAGE_URI=$(sh src/aws-cognito/test/serverless/push-image.sh)
//   monk entity test --e2e --run serverless src/aws-cognito
import { e2e, expect } from "monk/e2e";
import { UserGroup } from "../user-group.ts";

e2e("a serverless API lets admins and the M2M client create customers, once per idempotency key", (c) => {
    // Passwords for the two users, only in Monk secrets.
    const adminSecret = `monk-entities-test-sls-admin-${c.id}`;
    const userSecret = `monk-entities-test-sls-user-${c.id}`;
    c.secret(adminSecret, `Adm1n-${c.id}-${Math.random().toString(36).slice(2, 10)}`);
    c.secret(userSecret, `Us3r-${c.id}-${Math.random().toString(36).slice(2, 10)}`);

    c.load("e2e/serverless.yaml", {
        vars: {
            image_uri: c.env("CUSTOMERS_IMAGE_URI"),
            admin_password_secret: adminSecret,
            user_password_secret: userSecret,
        },
    });
    // Run without waiting, so what it made is deleted even if it fails.
    c.run("aws-cognito-serverless-e2e/stack", { wait: false });
    c.waitReady("aws-cognito-serverless-e2e/admins", { timeout: 600 });

    const admins = c.entity(UserGroup, "aws-cognito-serverless-e2e/admins");
    expect(admins.state.group_name).toBe("admin");
    expect(admins.state.existing).toBe(false);

    c.do("aws-cognito-serverless-e2e/user-pool", "create-user", {
        username: "admin-user",
        message_action: "SUPPRESS",
        password_secret: adminSecret,
    });
    c.do("aws-cognito-serverless-e2e/user-pool", "create-user", {
        username: "plain-user",
        message_action: "SUPPRESS",
        password_secret: userSecret,
    });
    c.do("aws-cognito-serverless-e2e/admins", "add-user", { username: "admin-user" });

    c.waitReady("aws-cognito-serverless-e2e/stack", { timeout: 1200 });

    const want = (flavor: string) =>
        `probe ${flavor} ran=${flavor} no-token=401 user=403 admin=201 replay=same added=1 m2m=201 invalid=400 correlation=yes cors=1`;
    c.waitLogs("aws-cognito-serverless-e2e/probe", want("zip"), { timeout: 900 });
    c.waitLogs("aws-cognito-serverless-e2e/probe", want("container"), { timeout: 300 });

    c.do("aws-cognito-serverless-e2e/admins", "list-users");
});
