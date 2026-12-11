// Tests for aws-cognito/user-group and the user pool's password actions,
// against the fake Cognito API in fake-cognito.ts.
import { test, expect, Test } from "monk/test";
import { UserPool } from "../user-pool.ts";
import { UserGroup } from "../user-group.ts";
import { cognito } from "./fake-cognito.ts";

function aws(t: Test) {
    t.provider("aws", { Access: "AKIAEXAMPLE", Secret: "secret" });
}

/** A ready user pool with a confirmed user, alice, whose password is in her-password. */
function poolWithUser(t: Test) {
    const p = t.entity(UserPool, { region: "us-east-1", pool_name: "shop-users" });
    p.create();
    p.waitReady();
    p.secret("alice-password", "Correct-Horse-1");
    p.do("create-user", { username: "alice", message_action: "SUPPRESS", password_secret: "alice-password" });
    return p;
}

function group(t: Test, poolId: string, extra: Record<string, unknown> = {}) {
    return t.entity(UserGroup, { region: "us-east-1", user_pool_id: poolId, group_name: "admin", group_description: "Administrators", ...extra });
}

test("a user created with a password from a secret is confirmed with it", (t) => {
    aws(t);
    const api = t.use(cognito);
    const p = poolWithUser(t);
    const alice = api.state.users.get(`${p.state.user_pool_id}/alice`);
    expect(alice.UserStatus).toBe("CONFIRMED");
    expect(alice.Password).toBe("Correct-Horse-1");
    expect(p.output.join("\n")).not.toContain("Correct-Horse-1");

    p.secret("new-password", "Battery-Staple-2");
    p.do("set-user-password", { username: "alice", password_secret: "new-password" });
    expect(api.state.users.get(`${p.state.user_pool_id}/alice`).Password).toBe("Battery-Staple-2");
});

test("creating a user who exists sets the password only if they never signed in", (t) => {
    aws(t);
    const api = t.use(cognito);
    const p = t.entity(UserPool, { region: "us-east-1", pool_name: "shop-users" });
    p.create();
    p.waitReady();
    p.secret("pw", "Correct-Horse-1");
    p.do("create-user", { username: "bob", message_action: "SUPPRESS" });
    p.do("create-user", { username: "bob", message_action: "SUPPRESS", password_secret: "pw" });
    const bob = api.state.users.get(`${p.state.user_pool_id}/bob`);
    expect(bob.UserStatus).toBe("CONFIRMED");
    expect(bob.Password).toBe("Correct-Horse-1");

    p.secret("other", "Different-Pass-9");
    p.do("create-user", { username: "bob", message_action: "SUPPRESS", password_secret: "other" });
    expect(api.state.users.get(`${p.state.user_pool_id}/bob`).Password).toBe("Correct-Horse-1");
    expect(p.output.join("\n")).toContain("left as it is");
});

test("a user whose password secret is missing is not created", (t) => {
    aws(t);
    const api = t.use(cognito);
    const p = t.entity(UserPool, { region: "us-east-1", pool_name: "shop-users" });
    p.create();
    p.waitReady();
    expect(() => p.do("create-user", { username: "bob", password_secret: "no-such-secret" })).toThrow(/no-such-secret/);
    expect(api.state.users.size).toBe(0);
});

test("a group is created, updated, gets members and is deleted", (t) => {
    aws(t);
    const api = t.use(cognito);
    const p = poolWithUser(t);
    const g = group(t, p.state.user_pool_id!, { precedence: 1 });
    g.create();
    g.waitReady();
    expect(g.state.group_name).toBe("admin");
    expect(g.state.precedence).toBe(1);
    expect(g.state.existing).toBe(false);

    g.redefine({ ...g.definition, precedence: 5 });
    g.update();
    expect(g.state.precedence).toBe(5);
    expect(api.state.groups.get(`${p.state.user_pool_id}/admin`).Precedence).toBe(5);

    g.do("add-user", { username: "alice" });
    g.do("add-user", { username: "alice" });
    expect(api.state.users.get(`${p.state.user_pool_id}/alice`).Groups).toEqual(["admin"]);
    g.do("list-users");
    expect(g.output.join("\n")).toContain("alice");
    g.do("remove-user", { username: "alice" });
    expect(api.state.users.get(`${p.state.user_pool_id}/alice`).Groups).toEqual([]);

    g.waitDeleted();
    expect(api.state.groups.size).toBe(0);
});

test("a group someone else made is refused, and with adopt: true left as it is and not deleted", (t) => {
    aws(t);
    const api = t.use(cognito);
    const p = poolWithUser(t);
    const theirs = group(t, p.state.user_pool_id!, { precedence: 1 });
    theirs.create();
    const refused = group(t, p.state.user_pool_id!, { precedence: 9 });
    expect(() => refused.create()).toThrow(/adopt: true/);
    const ours = group(t, p.state.user_pool_id!, { precedence: 9, adopt: true });
    ours.create();
    ours.waitReady();
    expect(ours.state.existing).toBe(true);
    ours.update();
    expect(api.state.groups.get(`${p.state.user_pool_id}/admin`).Precedence).toBe(1);
    ours.waitDeleted();
    expect(api.state.groups.size).toBe(1);
});

test("a group whose create response is lost is found and is its own", (t) => {
    aws(t);
    const api = t.use(cognito);
    const p = poolWithUser(t);
    t.fault(`POST https://cognito-idp.us-east-1.amazonaws.com/`, "lost", { times: 1, when: (req) => (req.headers["X-Amz-Target"] ?? req.headers["x-amz-target"] ?? "").endsWith(".CreateGroup") });
    const g = group(t, p.state.user_pool_id!);
    g.create();
    expect(g.state.existing).toBe(false);
    g.waitDeleted();
    expect(api.state.groups.size).toBe(0);
});

test("a precedence that is not a whole number is refused before Cognito is called", (t) => {
    aws(t);
    t.use(cognito);
    const p = poolWithUser(t);
    const g = group(t, p.state.user_pool_id!, { precedence: -1 });
    expect(() => g.create()).toThrow(/precedence/);
});
