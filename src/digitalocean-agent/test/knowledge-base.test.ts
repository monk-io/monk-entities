// Tests for digitalocean-agent/knowledge-base and digitalocean-agent/workspace,
// run by `monk entity test src/digitalocean-agent`, against the fake in
// fake-do-kb.ts.
import { test, expect, Test } from "monk/test";
import { KnowledgeBase, KnowledgeBaseDefinition } from "../knowledge-base.ts";
import { Workspace, WorkspaceDefinition } from "../workspace.ts";
import { kb, addKb, EMBEDDINGS, KbState } from "./fake-do-kb.ts";
import { adoptionContract } from "../../monkec/test/adoption.ts";

function fake(t: Test) {
    t.provider("digitalocean", { token: "test-token" });
    return t.use(kb);
}

const DOCS = { spaces_bucket: "docs", spaces_region: "nyc3" };
const SITE = { web_url: "https://example.com/docs" };

function knowledge(t: Test, extra: Partial<KnowledgeBaseDefinition> = {}) {
    return t.entity(KnowledgeBase, {
        name: "product-docs",
        region: "tor1",
        embedding_model: "gte-large-en-v1.5",
        data_sources: [DOCS],
        ...extra,
    });
}

function workspace(t: Test, extra: Partial<WorkspaceDefinition> = {}) {
    return t.entity(Workspace, { name: "support", ...extra });
}

function keys(s: KbState, id: string): string[] {
    return s.sources.get(id)!.map((x) =>
        x.spaces_data_source ? `spaces:${x.spaces_data_source.bucket_name}` : `web:${x.web_crawler_data_source.base_url}`);
}

test("a knowledge base goes through its lifecycle", (t) => {
    const api = fake(t);
    const k = knowledge(t, { tags: ["docs"] });
    k.create();
    // Made by create, or, when a create's response is lost, found by the
    // readiness check.
    k.waitReady();
    const made = api.state.kbs.get(k.state.id!)!;
    expect(made.embedding_model_uuid).toBe(EMBEDDINGS[0].uuid);
    expect(made.project_id).toBe("proj-default");
    expect(made.tags).toContain("docs");
    expect(made.tags.some((x: string) => x.startsWith("monk:"))).toBe(true);
    expect(keys(api.state, made.uuid)).toEqual(["spaces:docs"]);
    expect(k.state.database_status).toBe("online");
    expect(k.state.indexing).toBe("completed");

    k.redefine({ ...k.definition, data_sources: [SITE] });
    k.update();
    expect(keys(api.state, made.uuid)).toEqual(["web:https://example.com/docs"]);
    expect(api.state.jobs).toHaveLength(1);

    k.delete();
    expect(api.state.kbs.size).toBe(0);
});

test("not ready until its database is online", (t) => {
    fake(t);
    const k = knowledge(t);
    k.create();
    expect(() => k.checkReadiness()).toThrow();
    expect(k.output.join("\n")).toContain("database is creating");
    k.waitReady();
}, { explore: false }); // checks one readiness check's output, which retries change

test("an update with the same data sources changes none and indexes nothing", (t) => {
    const api = fake(t);
    const k = knowledge(t, { data_sources: [DOCS, SITE] });
    k.create();
    const before = api.state.sources.get(k.state.id!)!.map((x) => x.uuid);
    k.redefine({ ...k.definition, tags: ["x"] });
    k.update();
    expect(api.state.sources.get(k.state.id!)!.map((x) => x.uuid)).toEqual(before);
    expect(api.state.jobs).toHaveLength(0);
}, { explore: false }); // the lifecycle test explores update

test("data sources are passed as DigitalOcean takes them", (t) => {
    const api = fake(t);
    const k = knowledge(t, {
        data_sources: [
            { ...DOCS, item_path: "guides/", chunking_algorithm: "semantic" },
            { web_url: "https://example.com", crawling_option: "domain", embed_media: true },
        ],
    });
    k.create();
    const [a, b] = api.state.sources.get(k.state.id!)!;
    expect(a.spaces_data_source).toEqual({ bucket_name: "docs", region: "nyc3", item_path: "guides/" });
    expect(a.chunking_algorithm).toBe("CHUNKING_ALGORITHM_SEMANTIC");
    expect(b.web_crawler_data_source).toEqual({ base_url: "https://example.com", crawling_option: "DOMAIN", embed_media: true });
}, { explore: false }); // the lifecycle test explores create; this checks what it sends

test("a data source without a bucket region or a source fails clearly", (t) => {
    const api = fake(t);
    expect(() => knowledge(t, { data_sources: [{ spaces_bucket: "docs" }] }).create()).toThrow(/needs spaces_region/);
    expect(() => knowledge(t, { name: "b", data_sources: [{ item_path: "x" }] }).create()).toThrow(/needs spaces_bucket or web_url/);
    expect(api.state.kbs.size).toBe(0);
}, { explore: false }); // fails before any request

test("an unknown embedding model fails clearly", (t) => {
    const api = fake(t);
    expect(() => knowledge(t, { embedding_model: "nope" }).create()).toThrow(/no embedding model nope; some that are: GTE Large/);
    expect(api.state.kbs.size).toBe(0);
}, { explore: false }); // checks an error message, which faults change

test("a lost create makes the knowledge base once", (t) => {
    const api = fake(t);
    api.fault("POST /gen-ai/knowledge_bases", "lost", { times: 1 });
    const k = knowledge(t);
    k.create();
    k.waitReady();
    expect(api.state.kbs.size).toBe(1);
    expect(k.state.id).toBe([...api.state.kbs.keys()][0]);
});

test("a lost create the listings can't confirm is found by the readiness check, not made again", (t) => {
    const api = fake(t);
    api.state.onlineReads = 4; // a few checks that aren't ready
    api.fault("POST /gen-ai/knowledge_bases", "lost", { times: 1 });
    // The create's looks for what it made fail: whether it made one stays unknown.
    api.fault("GET /gen-ai/knowledge_bases", 500, { times: 18 });
    const k = knowledge(t);
    k.create(); // doesn't throw: a throwing step keeps no state, marker and all
    expect(k.state.id).toBe(undefined);
    expect(k.state.create_sent ?? undefined).toBeDefined();
    k.waitReady();
    expect(api.state.kbs.size).toBe(1);
    expect(api.state.databases.size).toBe(1);
    expect(k.state.id).toBe([...api.state.kbs.keys()][0]);
    expect(k.state.database_created).toBe(true);
    // The readiness check only looks; it never sends a create.
    expect(t.http.requests().filter((r) => /^POST \S*\/gen-ai\/knowledge_bases /.test(r))).toHaveLength(1);
    k.waitDeleted();
    expect(api.state.kbs.size).toBe(0);
    expect(api.state.databases.size).toBe(0);
}, { explore: false }); // the test makes its own faults

test("a create that never reached DigitalOcean while the listings lag makes one knowledge base and database, deleted with it", (t) => {
    const api = fake(t);
    api.state.listLag = 12; // more than every look
    api.fault("POST /gen-ai/knowledge_bases", "timeout", { times: 1 });
    const k = knowledge(t);
    k.create();
    k.waitReady();
    expect(api.state.kbs.size).toBe(1);
    expect(api.state.databases.size).toBe(1);
    k.waitDeleted();
    expect(api.state.kbs.size).toBe(0);
    expect(api.state.databases.size).toBe(0);
}, { explore: false }); // the test makes its own fault; one more on the create sent again leaves it pending, for an update

test("a lost create sent again makes a second knowledge base only when the listings say there is none; delete removes both, and their databases", (t) => {
    const api = fake(t);
    api.state.listLag = 3; // missed by the create's three looks, listed by the delete
    api.fault("POST /gen-ai/knowledge_bases", "lost", { times: 1 });
    const k = knowledge(t);
    k.create();
    k.waitReady();
    expect(api.state.kbs.size).toBe(2);
    expect(api.state.databases.size).toBe(2);
    k.waitDeleted();
    expect(api.state.kbs.size).toBe(0);
    expect(api.state.databases.size).toBe(0);
}, { explore: false }); // pins down the one case where a second one is made

test("a knowledge base deleted outside Monk is made again on update, and its old database deleted", (t) => {
    const api = fake(t);
    const k = knowledge(t);
    k.create();
    k.waitReady();
    const oldDb = k.state.database_id!;
    api.state.kbs.delete(k.state.id!);
    k.redefine({ ...k.definition, tags: ["again"] });
    k.update();
    k.waitReady();
    expect(api.state.kbs.size).toBe(1);
    expect(k.state.id).toBe([...api.state.kbs.keys()][0]);
    expect(api.state.databases.has(oldDb)).toBe(false);
    expect(api.state.databases.has(k.state.database_id!)).toBe(true);
});

test("another knowledge base with the same name is left alone", (t) => {
    const api = fake(t);
    const other = addKb(api.state, { name: "product-docs" });
    const k = knowledge(t);
    k.create();
    expect(k.state.id).not.toBe(other.uuid);
    k.delete();
    expect([...api.state.kbs.keys()]).toEqual([other.uuid]);
}, { explore: false }); // same requests as the lifecycle test, which is explored

/** The requests that change something on DigitalOcean. */
function writes(t: Test): string[] {
    return t.http.requests().filter((r) => !r.startsWith("GET "));
}

test("adoption: a knowledge base someone else made is used as it is with adopt: true", (t) => {
    const api = fake(t);
    const other = addKb(api.state, { name: "product-docs", tags: ["theirs"] });
    const k = knowledge(t, { adopt: true, data_sources: [SITE] });
    k.create();
    expect(k.state.existing).toBe(true);
    expect(k.state.id).toBe(other.uuid);
    k.waitReady();
    k.redefine({ ...k.definition, tags: ["mine"] });
    k.update();
    k.delete();
    expect(writes(t)).toEqual([]);
    expect(api.state.kbs.get(other.uuid)!.tags).toEqual(["theirs"]);
    expect(api.state.databases.has(other.database_id)).toBe(true);
    expect(keys(api.state, other.uuid)).toEqual([]);
}, { explore: false }); // pins down that nothing is written; the lifecycle test explores create

test("adoption: adopt: true refuses to pick among knowledge bases with the same name", (t) => {
    const api = fake(t);
    addKb(api.state, { name: "product-docs" });
    addKb(api.state, { name: "product-docs" });
    expect(() => knowledge(t, { adopt: true }).create()).toThrow(/2 knowledge bases are named product-docs/);
    expect(writes(t)).toEqual([]);
}, { explore: false }); // checks an error message, which faults change

test("adoption: a knowledge base whose create answer was lost is the entity's, not adopted", (t) => {
    const api = fake(t);
    api.fault("POST /gen-ai/knowledge_bases", "lost", { times: 1 });
    const k = knowledge(t, { adopt: true });
    k.create();
    k.waitReady();
    expect(k.state.existing ?? false).toBe(false);
    expect(api.state.kbs.size).toBe(1);
    k.delete();
    expect(api.state.kbs.size).toBe(0);
}, { explore: false }); // the test makes its own fault

test("deleting a knowledge base that is gone already succeeds, and deletes its database", (t) => {
    const api = fake(t);
    const k = knowledge(t);
    k.create();
    api.state.kbs.delete(k.state.id!);
    k.delete();
    const out = k.output.join("\n");
    expect(out).toContain("already deleted");
    expect(out).toContain("Deleted OpenSearch database");
}, { explore: false }); // checks output, which retries change

test("a workspace goes through its lifecycle", (t) => {
    const api = fake(t);
    const w = workspace(t, { workspace_description: "support agents" });
    w.create();
    w.waitReady();
    expect(api.state.workspaces.get(w.state.id!)!.description).toBe("support agents");
    w.redefine({ ...w.definition, workspace_description: "help desk" });
    w.update();
    expect(api.state.workspaces.get(w.state.id!)!.description).toBe("help desk");
    w.delete();
    expect(api.state.workspaces.size).toBe(0);
});

test("a workspace's agents are moved into it, and never out", (t) => {
    const api = fake(t);
    const w = workspace(t, { agent_uuids: ["agent-a"] });
    w.create();
    expect(api.state.members.get(w.state.id!)).toEqual(["agent-a"]);
    api.state.members.get(w.state.id!)!.push("agent-z");
    w.redefine({ ...w.definition, agent_uuids: ["agent-a", "agent-b"] });
    w.update();
    expect(api.state.members.get(w.state.id!)!.sort()).toEqual(["agent-a", "agent-b", "agent-z"]);
}, { explore: false }); // the workspace lifecycle test explores create and update

/** Plants a workspace someone else made. */
function addWorkspace(s: KbState, name: string): any {
    const w = { uuid: `ws-theirs-${s.next++}`, name, description: "theirs", created_at: "2026-01-01T00:00:00Z" };
    s.workspaces.set(w.uuid, w);
    s.members.set(w.uuid, []);
    return w;
}

let contractKb: { state: KbState };

adoptionContract("a workspace", {
    entity: Workspace,
    definition: { name: "support", workspace_description: "mine" } as WorkspaceDefinition,
    setup: (t) => { contractKb = fake(t); },
    foreign: (_t) => { addWorkspace(contractKb.state, "support"); },
    exists: (_t) => [...contractKb.state.workspaces.values()].some((w) => w.name === "support"),
    writes: (t) => t.http.requests().filter((r) => !r.startsWith("GET ")).length,
    loseCreate: (_t) => (contractKb as any).fault("POST /gen-ai/workspaces", "lost", { times: 1 }),
});

test("a workspace made by another instance is refused", (t) => {
    const api = fake(t);
    const w0 = workspace(t);
    w0.create();
    expect(() => workspace(t).create()).toThrow(/adopt: true/);
    expect(api.state.workspaces.size).toBe(1);
}, { explore: false }); // checks an error message, which faults change

test("an adopted workspace is used, never changed, and left in place", (t) => {
    const api = fake(t);
    const w0 = workspace(t);
    w0.create();
    const w = t.entity(Workspace, { name: "support", agent_uuids: ["agent-a"], adopt: true });
    w.create();
    expect(w.state.existing).toBe(true);
    expect(w.state.id).toBe(w0.state.id);
    // Its agents are its owner's: none is moved in, and it says so.
    expect(api.state.members.get(w0.state.id!)).toEqual([]);
    expect(w.output.join("\n")).toContain("Not moving agents into workspace support");
    w.redefine({ ...w.definition, workspace_description: "taken over", agent_uuids: ["agent-a", "agent-b"] });
    w.update();
    expect(api.state.workspaces.get(w0.state.id!)!.description).not.toBe("taken over");
    expect(api.state.members.get(w0.state.id!)).toEqual([]);
    expect(t.http.requests().some((r) => /^PUT /.test(r))).toBe(false);
    w.delete();
    expect(api.state.workspaces.size).toBe(1);
    expect(w.output.join("\n")).toContain("was adopted");
}, { explore: false }); // checks output, which retries change

test("a source added by a failed update is indexed when the update runs again", (t) => {
    const api = fake(t);
    const k = knowledge(t);
    k.create();
    k.waitReady();
    api.fault("POST /gen-ai/indexing_jobs", 500, { times: 1 });
    k.redefine({ ...k.definition, data_sources: [DOCS, SITE] });
    expect(() => k.update()).toThrow();
    expect(api.state.jobs).toHaveLength(0);
    k.update();
    expect(api.state.jobs).toHaveLength(1);
    expect(api.state.sources.get(k.state.id!)!).toHaveLength(2);
}, { explore: false }); // pins down one failing update with its own fault; an explored fault on top would take its place, and the lifecycle test explores update

test("a lost workspace create the listings can't confirm is the entity's own, and deleted with it", (t) => {
    const api = fake(t);
    api.fault("POST /gen-ai/workspaces", "lost", { times: 1 });
    // The first listing (the look for one that existed) answers; the looks
    // after the lost create fail.
    api.fault("GET /gen-ai/workspaces", 500, { times: 18, after: 1 });
    const w = workspace(t);
    w.create(); // doesn't throw: a throwing step keeps no state
    expect(w.state.id).toBe(undefined);
    expect(w.state.create_sent ?? undefined).toBeDefined();
    w.waitReady();
    expect(api.state.workspaces.size).toBe(1);
    expect(w.state.id).toBe([...api.state.workspaces.keys()][0]);
    expect(w.state.existing ?? undefined).toBe(undefined);
    w.waitDeleted();
    expect(api.state.workspaces.size).toBe(0);
}, { explore: false }); // the test makes its own faults

test("the OpenSearch database DigitalOcean made is deleted with the knowledge base", (t) => {
    const api = fake(t);
    const k = knowledge(t);
    k.create();
    const db = k.state.database_id!;
    expect(api.state.databases.has(db)).toBe(true);
    k.delete();
    expect(api.state.databases.has(db)).toBe(false);
}, { explore: false }); // same requests as the lifecycle test, which is explored

test("a database that was given, kept or shared is not deleted", (t) => {
    const api = fake(t);
    api.state.databases.add("db-given");
    const given = knowledge(t, { name: "given", database_id: "db-given" });
    given.create();
    given.delete();
    expect(api.state.databases.has("db-given")).toBe(true);

    const kept = knowledge(t, { name: "kept", keep_database: true });
    kept.create();
    const keptDb = kept.state.database_id!;
    kept.delete();
    expect(api.state.databases.has(keptDb)).toBe(true);

    const shared = knowledge(t, { name: "shared" });
    shared.create();
    addKb(api.state, { name: "other", database_id: shared.state.database_id });
    shared.delete();
    expect(api.state.databases.has(shared.state.database_id ?? [...api.state.kbs.values()][0].database_id)).toBe(true);
}, { explore: false }); // the lifecycle test explores delete

test("only new data sources are indexed", (t) => {
    const api = fake(t);
    const k = knowledge(t);
    k.create();
    k.waitReady();
    k.redefine({ ...k.definition, data_sources: [DOCS, SITE] });
    k.update();
    const site = api.state.sources.get(k.state.id!)!.find((x) => x.web_crawler_data_source)!;
    expect(api.state.jobs).toHaveLength(1);
    expect(api.state.jobs[0].data_source_uuids).toEqual([site.uuid]);
}, { explore: false }); // the lifecycle test explores update

test("sources described only by top-level bucket fields are not re-added", (t) => {
    const api = fake(t);
    const k = knowledge(t);
    k.create();
    k.waitReady();
    const src = api.state.sources.get(k.state.id!)![0];
    const sp = src.spaces_data_source;
    delete src.spaces_data_source;
    Object.assign(src, { bucket_name: sp.bucket_name, region: sp.region, item_path: sp.item_path });
    k.redefine({ ...k.definition, tags: ["x"] });
    k.update();
    expect(api.state.sources.get(k.state.id!)!.map((x) => x.uuid)).toEqual([src.uuid]);
    expect(api.state.jobs).toHaveLength(0);
}, { explore: false }); // the lifecycle test explores update

test("changing a knowledge base's region or embedding model is refused", (t) => {
    fake(t);
    const k = knowledge(t);
    k.create();
    k.redefine({ ...k.definition, region: "nyc3" });
    expect(() => k.update()).toThrow(/region \(it is tor1\).*can't change/);
    k.redefine({ ...k.definition, region: "tor1", embedding_model: "all-mini-lm-l6-v2" });
    expect(() => k.update()).toThrow(/embedding_model can't change/);
}, { explore: false }); // checks error messages, which faults change

test("a workspace with agents in it is not deleted, and says why", (t) => {
    const api = fake(t);
    const w = workspace(t, { agent_uuids: ["agent-a"] });
    w.create();
    expect(() => w.delete()).toThrow(/still has agents \(agent-agent-a\)/);
    expect(api.state.workspaces.size).toBe(1);
    api.state.members.set(w.state.id!, []);
    w.delete();
    expect(api.state.workspaces.size).toBe(0);
}, { explore: false }); // checks an error message, which faults change

test("a workspace deleted outside Monk is made again on update", (t) => {
    const api = fake(t);
    const w = workspace(t);
    w.create();
    w.waitReady();
    const old = w.state.id!;
    api.state.workspaces.delete(old);
    expect(() => w.checkReadiness()).toThrow(/an update creates it again/);
    w.redefine({ ...w.definition, workspace_description: "made again" });
    w.update();
    w.waitReady();
    expect(api.state.workspaces.size).toBe(1);
    const made = [...api.state.workspaces.values()][0];
    expect(w.state.id).toBe(made.uuid);
    expect(made.uuid).not.toBe(old);
    expect(w.state.existing ?? undefined).toBe(undefined);
});
