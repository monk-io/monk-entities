// End-to-end: an HTTP API run by Monk from e2e/http-api.yaml, in front of a
// function (aws-lambda) with its role (aws-iam): a public route, a route
// that needs a JWT, and CORS; a container calls the API over HTTPS.
//
// The JWT authorizer trusts https://accounts.google.com, so the protected
// route is only checked to refuse a request without a token; a request
// with a valid token is a test for the aws-cognito package.
//
// The harness loads only this package, and can't store blobs, so the
// cluster needs the aws-iam and aws-lambda packages and the function's code
// first:
//
//   monk entity build -o /tmp/build src/aws-iam src/aws-lambda
//   monk load /tmp/build/aws-iam/MANIFEST && monk load /tmp/build/aws-lambda/MANIFEST
//   monk blobs store --name monk-entities-test-apigw-hello src/aws-api-gateway/test/hello-code
//   monk entity test --e2e src/aws-api-gateway
import { e2e, expect } from "monk/e2e";
import { APIGateway } from "../api-gateway.ts";

e2e("an HTTP API serves a public route, guards a JWT route and answers CORS preflights", (c) => {
    c.load("e2e/http-api.yaml");
    // Run without waiting, so what it made is deleted even if it fails.
    c.run("aws-api-gateway-e2e/stack", { wait: false });
    c.waitReady("aws-api-gateway-e2e/stack", { timeout: 900 });

    const api = c.entity(APIGateway, "aws-api-gateway-e2e/api");
    expect(api.ready).toBe(true);
    expect(api.state.existing ?? false).toBe(false);
    expect(api.state.api_endpoint).toMatch(/^https:\/\/[a-z0-9]+\.execute-api\.us-east-1\.amazonaws\.com$/);
    expect(api.state.authorizers?.map((a) => a.name)).toEqual(["google"]);
    expect(api.state.cors_managed).toBe(true);
    expect(api.state.lambda_permissions?.length).toBe(1);

    c.waitLogs("aws-api-gateway-e2e/probe", "probe public=200 protected=401 cors=https://app.example.com", { timeout: 300 });
});
