// Tests for digitalocean-vector-database/vector-database, run by
// `monk entity test src/digitalocean-vector-database`, against the fake
// Vector Databases API in fake-do-vector-database.ts.
import { test, expect, Test } from "monk/test";
import { adoptionContract } from "../../monkec/test/adoption.ts";
import { VectorDatabase, VectorDatabaseDefinition } from "../vector-database.ts";
import { vectorDbs, addDb, VectorState, PROJECT } from "./fake-do-vector-database.ts";

function fake(t: Test) {
    t.provider("digitalocean", { token: "test-token" });
    return t.use(vectorDbs);
}

function vdb(t: Test, extra: Partial<VectorDatabaseDefinition> = {}) {
    return t.entity(VectorDatabase, {
        name: "docs-search",
        region: "tor1",
        ...extra,
        "permitted-secrets": {
            "docs-search-vector-db-api-token": true,
            "my-vdb-token": true,
        },
    } as any);
}

function live(s: VectorState): any[] {
    return [...s.dbs.values()].filter((v) => !s.deleting.has(v.id));
}

function expectNoTokens(s: VectorState, texts: string[]) {
    for (const v of s.tokens.values()) for (const text of texts) expect(text.includes(v)).toBe(false);
}

test("a vector database goes through its lifecycle", (t) => {
    const api = fake(t);
    const v = vdb(t, { tags: ["search"] });
    v.create();
    expect(live(api.state)).toHaveLength(1);
    const made = live(api.state)[0];
    expect(made.size).toBe("small");
    expect(made.project_id).toBe(PROJECT);
    expect(made.tags).toHaveLength(2);
    expect(made.tags[0]).toBe("search");
    expect(made.tags[1]).toMatch(/^monk-owner:[0-9a-f]{40}$/);
    expect(v.state.existing ?? undefined).toBe(undefined);

    v.waitReady();
    expect(v.state.status).toBe("active");
    expect(v.state.http_endpoint).toContain("https://");
    expect(v.state.grpc_endpoint).toContain(":443");
    expect(v.state.api_token_secret).toBe("docs-search-vector-db-api-token");
    expect(v.state.admin_user).toBe("do-admin");
    expectNoTokens(api.state, [...v.output, JSON.stringify(v.state)]);

    // Tags, settings and size change in place.
    v.redefine({ ...v.definition, tags: ["search", "prod"], enable_auto_schema: true, size: "medium" });
    v.update();
    expect(made.tags.slice(0, 2)).toEqual(["search", "prod"]);
    expect(made.tags[2]).toMatch(/^monk-owner:/);
    expect(made.config.enable_auto_schema).toBe(true);
    expect(made.size).toBe("medium");
    v.waitReady();

    // Nothing to change sends nothing.
    const sent = api.state.bodies.length;
    v.update();
    if (!t.exploring) expect(api.state.bodies.length).toBe(sent);

    v.waitDeleted();
    expect(api.state.dbs.size).toBe(0);
    expect(v.state.id ?? undefined).toBe(undefined);
});

test("settings a create can't carry are applied once it is active", (t) => {
    const api = fake(t);
    const v = vdb(t, { default_quantization: "pq", weaviate_version: "1.31.0" });
    v.create();
    expect(api.state.bodies[0].body.config).toBe(undefined);
    v.waitReady();
    const made = live(api.state)[0];
    expect(made.config.default_quantization).toBe("pq");
    expect(made.config.weaviate_version).toBe("1.31.0");
    expect(v.state.weaviate_version).toBe("1.31.0");
});

test("a version given as a prefix matches the full version DigitalOcean reports", (t) => {
    const api = fake(t);
    const v = vdb(t, { weaviate_version: "1.39" });
    v.create();
    v.waitReady();
    const made = live(api.state)[0];
    expect(made.config.weaviate_version).toBe("1.39.2");
    v.update();
    if (!t.exploring) expect(api.state.bodies.filter((b) => b.route === "PUT /vector-databases/:id")).toHaveLength(0);
    // 1.3 is not a prefix of 1.39.2 by dotted parts: it is sent.
    v.redefine({ ...v.definition, weaviate_version: "1.3" });
    v.update();
    expect(made.config.weaviate_version).toBe("1.3");
});

test("not ready until DigitalOcean reports the new size", (t) => {
    const api = fake(t);
    api.state.resizeLag = true;
    const v = vdb(t);
    v.create();
    v.waitReady();
    v.redefine({ ...v.definition, size: "medium" });
    v.update();
    const made = live(api.state)[0];
    expect(made.status).toBe("active");
    expect(made.size).toBe("small");
    expect(() => v.checkReadiness()).toThrow();
    expect(v.output.join("\n")).toContain("resizing to medium");
    v.waitReady();
    expect(made.size).toBe("medium");
    expect(v.state.size).toBe("medium");
}, { explore: false }); // mid-resize the fake shows nothing of it, so a resize sent again after a lost answer is sent twice; resize faults are explored in the lifecycle test

test("name and region can't change", (t) => {
    const api = fake(t);
    const v = vdb(t);
    v.create();
    v.redefine({ ...v.definition, region: "ams3" });
    expect(() => v.update()).toThrow(/region can't change \(it is tor1\)/);
    v.redefine({ ...v.definition, region: "tor1", name: "other" });
    expect(() => v.update()).toThrow(/name can't change \(it is docs-search\)/);
    expect(live(api.state)).toHaveLength(1);
}, { explore: false }); // fails before any change, on the lifecycle test's requests

test("one someone else made is refused without adopt: true", (t) => {
    const api = fake(t);
    const other = addDb(api.state, { name: "docs-search", region: "tor1", size: "small", tags: ["theirs"] });
    const v = vdb(t, { tags: ["mine"] });
    expect(() => v.create()).toThrow(/adopt: true/);
    expect(v.state.id ?? undefined).toBe(undefined);
    expect(live(api.state).map((x) => x.id)).toEqual([other.id]);
    expect(api.state.bodies).toHaveLength(0);
}, { explore: false }); // makes no writes; the lookup's faults are explored in the lifecycle test

test("one someone else made is used with adopt: true, never changed, and left in place on delete", (t) => {
    const api = fake(t);
    const other = addDb(api.state, { name: "docs-search", region: "tor1", size: "small", tags: ["theirs"] });
    const v = vdb(t, { tags: ["mine"], size: "medium", adopt: true });
    v.create();
    expect(v.state.id).toBe(other.id);
    expect(v.state.existing).toBe(true);
    v.waitReady();
    v.redefine({ ...v.definition, tags: ["mine", "more"] });
    v.update();
    expect(v.output.join("\n")).toContain("was adopted (adopt: true); Monk doesn't update it");
    expect(other.tags).toEqual(["theirs"]);
    expect(other.size).toBe("small");
    expect(() => v.do("restore", { backup_id: api.state.backups.get(other.id)![0].backup_id })).toThrow(/existed before/);
    v.delete();
    expect(v.output.join("\n")).toContain("Monk doesn't delete it");
    v.waitDeleted();
    expect(live(api.state).map((x) => x.id)).toEqual([other.id]);
});

test("a lost create makes the database once", (t) => {
    const api = fake(t);
    api.fault("POST /vector-databases", "lost", { times: 1 });
    const v = vdb(t);
    v.create();
    expect(live(api.state)).toHaveLength(1);
    expect(v.state.existing ?? undefined).toBe(undefined);
    v.waitReady();
    expect(v.state.id).toBe(live(api.state)[0].id);
    v.waitDeleted();
    expect(api.state.dbs.size).toBe(0);
});

test("a database already gone counts as deleted", (t) => {
    const api = fake(t);
    const v = vdb(t);
    v.create();
    api.state.dbs.clear();
    v.delete();
    // The read that follows confirms it is gone.
    expect(v.output.join("\n")).toContain("already deleted");
    v.waitDeleted();
    expect(v.state.id ?? undefined).toBe(undefined);
});

test("not ready until active; errored fails the check clearly", (t) => {
    const api = fake(t);
    const v = vdb(t);
    v.create();
    expect(() => v.checkReadiness()).toThrow();
    expect(v.output.join("\n")).toMatch(/pending|creating/);
    live(api.state)[0].status = "errored";
    expect(() => v.checkReadiness()).toThrow(/failed: status errored/);
}, { explore: false }); // injects an errored status and expects the check to throw on it

test("the token goes to the secret named by api_token_secret_ref, never to output", (t) => {
    const api = fake(t);
    const v = vdb(t, { api_token_secret_ref: "my-vdb-token" });
    v.create();
    v.waitReady();
    expect(v.state.api_token_secret).toBe("my-vdb-token");
    v.do("credentials");
    expect(v.output.join("\n")).toContain("my-vdb-token");
    v.do("get");
    expectNoTokens(api.state, [...v.output, JSON.stringify(v.state)]);
});

test("backups are listed and restored in place", (t) => {
    const api = fake(t);
    const v = vdb(t);
    v.create();
    v.waitReady();
    const id = v.state.id!;
    const backup = api.state.backups.get(id)![0].backup_id;
    v.do("backups");
    expect(v.output.join("\n")).toContain(backup);
    v.do("restore", { backup_id: backup });
    expect(v.output.join("\n")).toContain("STARTED");
    expect(v.state.last_restore_id).toBe(backup);
    v.do("restore-status");
    expect(v.output.join("\n")).toMatch(/STARTED|SUCCESS/);
    v.do("restore-status");
    expect(v.output.join("\n")).toContain("SUCCESS");
    // The same database, not a new one.
    expect(live(api.state).map((x) => x.id)).toEqual([id]);
});

test("restore needs a backup ID", (t) => {
    fake(t);
    const v = vdb(t);
    v.create();
    expect(() => v.do("restore")).toThrow(/Usage/);
}, { explore: false }); // fails before any request

test("plans lists the sizes and their prices", (t) => {
    fake(t);
    const v = vdb(t);
    v.do("plans");
    expect(v.output.join("\n")).toContain("small");
    expect(v.output.join("\n")).toContain("0.027397");
});

test("a create DigitalOcean refuses fails clearly", (t) => {
    const api = fake(t);
    const v = vdb(t, { size: "huge" });
    expect(() => v.create()).toThrow(/422 .*size huge is not supported/);
    expect(live(api.state)).toHaveLength(0);
}, { explore: false }); // a refused create; nothing to explore

test("tags set by an update keep the owner tag", (t) => {
    const api = fake(t);
    const v = vdb(t, { tags: ["a"] });
    v.create();
    v.waitReady();
    v.redefine({ ...v.definition, tags: ["b"] });
    v.update();
    const made = live(api.state)[0];
    expect(made.tags).toHaveLength(2);
    expect(made.tags[0]).toBe("b");
    expect(made.tags[1]).toMatch(/^monk-owner:/);
    // The same tags again change nothing.
    const sent = api.state.bodies.length;
    v.update();
    expect(api.state.bodies.length).toBe(sent);
}, { explore: false }); // the tag requests are explored in the lifecycle test

let contractApi: any;
adoptionContract("a vector database", {
    entity: VectorDatabase,
    definition: { name: "docs-search", region: "tor1" } as VectorDatabaseDefinition,
    setup: (t) => {
        contractApi = fake(t);
    },
    foreign: (_t) => {
        addDb(contractApi.state, { name: "docs-search", region: "tor1", size: "small" });
    },
    exists: (_t) => live(contractApi.state).some((v) => v.name === "docs-search"),
    writes: (t) => t.http.requests().filter((r) => !r.startsWith("GET")).length,
    loseCreate: (_t) => contractApi.fault("POST /vector-databases", "lost", { times: 1 }),
});
