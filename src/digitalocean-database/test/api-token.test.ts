// Tests for digitalocean-database/api-token, against a fake POST /v2/tokens
// (the endpoint isn't in DigitalOcean's public API, and answers the live
// tests' token with 403, so it is never run live).
import { test, expect, json, Test } from "monk/test";
import { ApiToken } from "../api-token.ts";

const TOKENS = "https://api.digitalocean.com/v2/tokens";
const TOKEN = "dop_v1_fake-token-value";

function tokens(t: Test) {
    t.provider("digitalocean", { token: "test-token" });
    t.http.handle(`POST ${TOKENS}`, () => json(201, { id: 42, token: TOKEN }));
}

test("delete removes the token's secret", (t) => {
    tokens(t);
    const a = t.entity(ApiToken, { name: "ci-token" });
    a.create();
    expect(a.state.secret_written).toBe(true);
    a.checkReadiness(); // throws when not ready: the secret is there
    a.delete();
    // Tests can't read secrets: the entity says it removed it (removeSecret
    // throws when the store fails to).
    expect(a.output.join("\n")).toContain("Removed secret do-api-token");
    expect(a.output.join("\n")).toContain("revoke it in the control panel");
    expect(a.state.secret_written ?? undefined).toBe(undefined);
    expect(a.state.id ?? undefined).toBe(undefined);
}, { explore: false }); // one request, and a fault fails the create, by design

test("a create whose answer is lost fails, naming the token to revoke", (t) => {
    tokens(t);
    t.http.handle(`POST ${TOKENS}`, () => json(500, { id: "server_error", message: "oops" }));
    const a = t.entity(ApiToken, { name: "ci-token" });
    expect(() => a.create()).toThrow();
    expect(a.output.join("\n")).toContain("token named ci-token may have been made");
    expect(a.state.id ?? undefined).toBe(undefined);
}, { explore: false }); // injects its own failure

test("delete leaves the secret when another instance has written its token there since", (t) => {
    t.provider("digitalocean", { token: "test-token" });
    let n = 0;
    t.http.handle(`POST ${TOKENS}`, () => { n++; return json(201, { id: n, token: `${TOKEN}-${n}` }); });
    const shared = { "permitted-secrets": { "do-api-token": true } };
    const a = t.entity(ApiToken, { name: "token-a", ...shared } as any);
    const b = t.entity(ApiToken, { name: "token-b", ...shared } as any);
    a.create();
    b.create();
    expect(a.state.secret_sha256).not.toContain(TOKEN);
    a.delete();
    expect(a.output.join("\n")).toContain("holds another token now");
    expect(a.output.join("\n")).not.toContain("Removed secret");
    b.checkReadiness(); // b's token is still in the secret
    b.delete();
    expect(b.output.join("\n")).toContain("Removed secret do-api-token");
}, { explore: false }); // one request each, and a fault fails the create, by design
