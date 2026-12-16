// Tests for digitalocean-database/database, against the fake databases API
// in fake-do-databases.ts. The live end-to-end tests are the YAML ones next
// to this file.
import { test, expect, Test } from "monk/test";
import { adoptionContract } from "../../monkec/test/adoption.ts";
import { Database, DatabaseDefinition } from "../database.ts";
import { databases, addCluster, DbState } from "./fake-do-databases.ts";

function fake(t: Test) {
    t.provider("digitalocean", { token: "test-token" });
    return t.use(databases);
}

function db(t: Test, extra: Partial<DatabaseDefinition> = {}) {
    return t.entity(Database, {
        name: "shop-db",
        engine: "pg",
        num_nodes: 1,
        region: "fra1",
        size: "db-s-1vcpu-1gb",
        ...extra,
        "permitted-secrets": { "shop-db-password": true, "shop-db-uri": true },
    } as any);
}

function passwords(s: DbState): string[] {
    return [...s.clusters.values()].map((c) => c.connection.password);
}

test("a cluster's password goes to secrets, and not to state or output", (t) => {
    const api = fake(t);
    const d = db(t, { password_secret_ref: "shop-db-password", uri_secret_ref: "shop-db-uri" });
    d.create();
    d.waitReady();
    expect(d.state.password_secret).toBe("shop-db-password");
    expect(d.state.uri_secret).toBe("shop-db-uri");
    expect(d.state.connection_host).toContain("shop-db");
    const text = d.output.join("\n") + JSON.stringify(d.state);
    for (const p of passwords(api.state)) expect(text.includes(p)).toBe(false);
    d.delete();
    expect(api.state.clusters.size).toBe(0);
});

test("without the secret refs the password stays in state, as before", (t) => {
    const api = fake(t);
    const d = db(t);
    d.create();
    expect(d.state.connection_password).toBe(passwords(api.state)[0]);
    expect(d.state.password_secret ?? undefined).toBe(undefined);
}, { explore: false }); // same requests as the secrets lifecycle test

test("setting a secret ref later moves the password out of state", (t) => {
    const api = fake(t);
    const d = db(t);
    d.create();
    d.waitReady();
    d.redefine({ ...d.definition, password_secret_ref: "shop-db-password" });
    d.checkReadiness();
    expect(d.state.connection_password ?? undefined).toBe(undefined);
    expect(d.state.connection_uri ?? undefined).toBe(undefined);
    expect(d.state.password_secret).toBe("shop-db-password");
    expect(api.state.clusters.size).toBe(1);
}, { explore: false }); // checks where the password goes; same requests as the secrets lifecycle test

test("a cluster someone else made is refused without adopt: true", (t) => {
    const api = fake(t);
    addCluster(api.state, { name: "shop-db", engine: "pg", num_nodes: 1, region: "fra1", size: "db-s-1vcpu-1gb" }, "online");
    const d = db(t);
    expect(() => d.create()).toThrow(/adopt: true/);
    expect(d.state.id ?? undefined).toBe(undefined);
    expect(t.http.requests().filter((r) => !r.startsWith("GET"))).toHaveLength(0);
}, { explore: false }); // makes no writes; its read is explored in the secrets lifecycle test

test("an adopted cluster is left in place, never resized, and costs nothing", (t) => {
    const api = fake(t);
    addCluster(api.state, { name: "shop-db", engine: "pg", num_nodes: 1, region: "fra1", size: "db-s-1vcpu-1gb" }, "online");
    const d = db(t, { adopt: true });
    d.create();
    expect(d.state.existing).toBe(true);
    d.redefine({ ...d.definition, size: "db-s-2vcpu-4gb", num_nodes: 2 });
    d.update();
    expect(d.output.join("\n")).toContain("was adopted (adopt: true); Monk doesn't update it");
    d.do("costs");
    expect(JSON.parse(d.output[d.output.length - 1]).costs.month.amount).toBe("0.00");
    expect(t.http.requests().filter((r) => !r.startsWith("GET"))).toHaveLength(0);
    expect([...api.state.clusters.values()][0].size).toBe("db-s-1vcpu-1gb");
    d.delete();
    expect(api.state.clusters.size).toBe(1);
}, { explore: false }); // adoption makes no writes; its reads are explored in the secrets lifecycle test

test("an update without state creates the cluster", (t) => {
    const api = fake(t);
    const d = db(t);
    d.update();
    expect(api.state.clusters.size).toBe(1);
}, { explore: false }); // same requests as the create in the secrets lifecycle test

test("a cluster whose create response is lost is this entity's, and deleted with it", (t) => {
    const api = fake(t);
    api.fault("POST /databases", "lost", { times: 1 });
    const d = db(t);
    d.create();
    expect(api.state.clusters.size).toBe(1);
    expect(d.state.existing ?? undefined).toBe(undefined);
    d.delete();
    expect(api.state.clusters.size).toBe(0);
});

test("the private URI keeps no password when the secrets are used", (t) => {
    const api = fake(t);
    const d = db(t, { password_secret_ref: "shop-db-password" });
    d.create();
    d.waitReady();
    expect(d.state.private_connection_uri).toContain("doadmin@private-");
    for (const p of passwords(api.state)) expect(JSON.stringify(d.state).includes(p)).toBe(false);
}, { explore: false }); // checks state only; same requests as the secrets lifecycle test

test("a failed lookup before create fails it, and never claims a cluster by the same name", (t) => {
    const api = fake(t);
    const theirs = addCluster(api.state, { name: "shop-db", engine: "pg", num_nodes: 1, region: "fra1", size: "db-s-1vcpu-1gb" }, "online");
    api.fault("GET /databases", 503, { times: 10 }); // more than request retries
    const d = db(t);
    expect(() => d.create()).toThrow();
    expect(d.state.id ?? undefined).toBe(undefined);
    expect(api.state.clusters.has(theirs.id)).toBe(true);
}, { explore: false }); // already injects a fault, and expects the create to fail

test("moving to secrets keeps the password from state when DigitalOcean sends none", (t) => {
    const api = fake(t);
    const d = db(t);
    d.create();
    d.waitReady();
    const password = d.state.connection_password;
    expect(!!password).toBe(true);
    api.state.hidePassword = true;
    d.redefine({ ...d.definition, password_secret_ref: "shop-db-password" });
    d.checkReadiness();
    expect(d.state.connection_password ?? undefined).toBe(undefined);
    expect(d.state.password_secret).toBe("shop-db-password");
    // The secret was written from state (tests can't read secrets; the
    // entity would have thrown if it had nothing to write).
}, { explore: false }); // checks where the password goes; same requests as the secrets lifecycle test

test("a cluster deleted outside fails readiness clearly", (t) => {
    const api = fake(t);
    const d = db(t);
    d.create();
    api.state.clusters.clear();
    expect(() => d.checkReadiness()).toThrow(/not found/);
}, { explore: false }); // checks a 404 answer; faults would only replace it

test("a create refused by DigitalOcean fails, and doesn't look for the cluster", (t) => {
    const api = fake(t);
    api.fault("POST /databases", 422, { times: 1, body: { id: "unprocessable_entity", message: "invalid size" } });
    const d = db(t);
    expect(() => d.create()).toThrow(/422/);
    expect(t.http.requests().filter((r) => r.startsWith("GET"))).toHaveLength(1);
    expect(api.state.clusters.size).toBe(0);
}, { explore: false }); // already injects a fault, and expects the create to fail

test("connection info names the secrets, never the password", (t) => {
    const api = fake(t);
    const d = db(t, { password_secret_ref: "shop-db-password", uri_secret_ref: "shop-db-uri" });
    d.create();
    d.waitReady();
    d.do("get-connection-info");
    const text = d.output.join("\n");
    expect(text).toContain("Password: in secret shop-db-password");
    expect(text).toContain("in secret shop-db-uri");
    for (const p of passwords(api.state)) expect(text.includes(p)).toBe(false);
}, { explore: false }); // reads only state; the create's faults are explored in the secrets lifecycle test

test("connection info without secrets doesn't print the password either", (t) => {
    const api = fake(t);
    const d = db(t);
    d.create();
    d.waitReady();
    d.do("get-connection-info");
    const text = d.output.join("\n");
    expect(text).toContain("connection_password");
    for (const p of passwords(api.state)) expect(text.includes(p)).toBe(false);
}, { explore: false }); // reads only state; the create's faults are explored in the secrets lifecycle test

test("deleting a cluster clears existing", (t) => {
    const api = fake(t);
    addCluster(api.state, { name: "shop-db", engine: "pg", num_nodes: 1, region: "fra1", size: "db-s-1vcpu-1gb" }, "online");
    const d = db(t, { adopt: true });
    d.create();
    expect(d.state.existing).toBe(true);
    d.delete();
    expect(d.state.existing ?? undefined).toBe(undefined);
    expect(api.state.clusters.size).toBe(1);
}, { explore: false }); // makes no writes; its read is explored in the secrets lifecycle test

test("a lost create whose lookups fail is found later as the entity's own, and deleted", (t) => {
    const api = fake(t);
    api.fault("POST /databases", "lost", { times: 1 });
    api.fault("GET /databases", 500, { times: 3 * 6, after: 1 });
    const d = db(t);
    d.create();
    expect(d.state.create_sent ?? undefined).toBeDefined();
    d.update();
    expect(d.state.existing ?? undefined).toBe(undefined);
    expect(d.state.id ?? undefined).toBeDefined();
    d.waitReady();
    expect(api.state.clusters.size).toBe(1);
    d.delete();
    expect(api.state.clusters.size).toBe(0);
}, { explore: false }); // injects its own faults

test("a lost create still pending when deleted is looked for and deleted", (t) => {
    const api = fake(t);
    api.fault("POST /databases", "lost", { times: 1 });
    api.fault("GET /databases", 500, { times: 3 * 6, after: 1 });
    const d = db(t);
    d.create();
    expect(d.state.create_sent ?? undefined).toBeDefined();
    d.delete();
    expect(api.state.clusters.size).toBe(0);
}, { explore: false }); // injects its own faults

test("restore forks from the point asked for, and refuses a point the engine lacks", (t) => {
    const api = fake(t);
    const d = db(t);
    d.create();
    expect(() => d.do("restore", { new_cluster_name: "shop-db-copy" })).toThrow(/backup_created_at or restore_time is required/);
    d.do("restore", { new_cluster_name: "shop-db-copy", restore_time: "2026-01-02T00:00:00Z" });
    expect(d.output.join("\n")).toContain("Restore Point (PITR): 2026-01-02T00:00:00Z");
    expect(api.state.clusters.size).toBe(2);
}, { explore: false }); // the action runs once; a fault fails it, by design

test("without the password, no secret is named as holding it", (t) => {
    const api = fake(t);
    api.state.hidePassword = true; // a token without the database:view_credentials scope
    const d = db(t, { password_secret_ref: "shop-db-password", uri_secret_ref: "shop-db-uri" });
    d.create();
    d.waitReady();
    expect(d.state.password_secret ?? undefined).toBe(undefined);
    expect(d.state.uri_secret ?? undefined).toBe(undefined);
    d.do("get-connection-info");
    const text = d.output.join("\n");
    expect(text).toContain("Password: not known");
    expect(text.includes("in secret shop-db-password")).toBe(false);
}, { explore: false }); // checks where the password goes; same requests as the secrets lifecycle test

test("actions that change a cluster refuse one that existed before", (t) => {
    const api = fake(t);
    addCluster(api.state, { name: "shop-db", engine: "pg", num_nodes: 1, region: "fra1", size: "db-s-1vcpu-1gb" }, "online");
    const d = db(t, { adopt: true });
    d.create();
    expect(d.state.existing).toBe(true);
    expect(() => d.do("resize-cluster", { size: "db-s-2vcpu-4gb" })).toThrow(/existed before this entity/);
    expect(() => d.do("create-database", { db_name: "orders" })).toThrow(/existed before this entity/);
    expect(() => d.do("delete-database", { db_name: "orders" })).toThrow(/existed before this entity/);
    expect(t.http.requests().filter((r) => !r.startsWith("GET"))).toHaveLength(0);
    expect([...api.state.clusters.values()][0].size).toBe("db-s-1vcpu-1gb");
}, { explore: false }); // makes no writes; its read is explored in the secrets lifecycle test

test("an update that changes the engine, region or name fails clearly", (t) => {
    const api = fake(t);
    const d = db(t);
    d.create();
    d.waitReady();
    const def = d.definition;
    for (const [change, field] of [[{ region: "ams3" }, "region"], [{ engine: "mysql" }, "engine"], [{ name: "shop-db-2" }, "name"]] as const) {
        d.redefine({ ...def, ...change } as any);
        expect(() => d.update()).toThrow(new RegExp(`can't change ${field}`));
    }
    d.redefine({ ...def, version: "17" } as any);
    d.update();
    expect(api.state.clusters.size).toBe(1);
}, { explore: false }); // fails before any write; reads are explored in the secrets lifecycle test

test("a cluster carries the entity's owner tag besides its own tags, which an update doesn't report as changed", (t) => {
    const api = fake(t);
    const d = db(t, { tags: ["shop"] });
    d.create();
    const made = [...api.state.clusters.values()][0];
    expect(made.tags).toHaveLength(2);
    expect(made.tags[0]).toBe("shop");
    expect(made.tags[1]).toMatch(/^monk-owner:[0-9a-f]{40}$/);
    d.update();
    expect(d.output.join("\n").includes("tags cannot be updated")).toBe(false);
}, { explore: false }); // same requests as the secrets lifecycle test

test("a cluster an older version made, without the owner tag, stays the entity's own", (t) => {
    const api = fake(t);
    const d = db(t);
    d.create();
    d.waitReady();
    // As an older version made it: no owner tag. State still holds its ID.
    const made = [...api.state.clusters.values()][0];
    made.tags = [];
    d.create();
    expect(d.state.existing ?? undefined).toBe(undefined);
    expect(api.state.clusters.size).toBe(1);
    d.redefine({ ...d.definition, size: "db-s-2vcpu-4gb" });
    d.update();
    expect(t.http.requests().some((r) => r.startsWith("PUT") && r.includes("/resize"))).toBe(true);
    d.delete();
    expect(api.state.clusters.size).toBe(0);
}, { explore: false }); // checks ownership; the requests are explored in the other tests

let contractApi: any;
adoptionContract("a database cluster", {
    entity: Database,
    definition: { name: "shop-db", engine: "pg", num_nodes: 1, region: "fra1", size: "db-s-1vcpu-1gb" } as DatabaseDefinition,
    setup: (t) => {
        t.provider("digitalocean", { token: "test-token" });
        contractApi = t.use(databases);
    },
    foreign: (_t) => {
        addCluster(contractApi.state, { name: "shop-db", engine: "pg", num_nodes: 1, region: "fra1", size: "db-s-1vcpu-1gb" }, "online");
    },
    exists: (_t) => [...contractApi.state.clusters.values()].some((c: any) => c.name === "shop-db"),
    writes: (t) => t.http.requests().filter((r) => !r.startsWith("GET")).length,
    loseCreate: (_t) => contractApi.fault("POST /databases", "lost", { times: 1 }),
});
