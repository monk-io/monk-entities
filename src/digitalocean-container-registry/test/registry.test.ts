// Tests for digitalocean-container-registry/registry, run by
// `monk entity test src/digitalocean-container-registry`, against the fake
// registries API in fake-do-registry.ts.
import { test, expect, Test } from "monk/test";
import { Registry, RegistryDefinition } from "../registry.ts";
import { registries, addRegistry } from "./fake-do-registry.ts";
import { adoptionContract } from "../../monkec/test/adoption.ts";

function fake(t: Test) {
    t.provider("digitalocean", { token: "test-token" });
    return t.use(registries);
}

function registry(t: Test, extra: Partial<RegistryDefinition> = {}) {
    return t.entity(Registry, {
        name: "shop-images",
        region: "fra1",
        subscription_tier: "basic",
        ...extra,
        "permitted-secrets": { "shop-docker-config": true },
    } as any);
}

test("a registry goes through its lifecycle", (t) => {
    const api = fake(t);
    const r = registry(t);
    r.create();
    expect(api.state.registries.has("shop-images")).toBe(true);
    expect(api.state.tier).toBe("basic");
    expect(r.state.existing ?? undefined).toBe(undefined);
    expect(r.state.server_url).toBe("registry.digitalocean.com/shop-images");
    r.waitReady();
    r.update();
    r.delete();
    expect(api.state.registries.size).toBe(0);
});

test("a registry is added next to the account's others, under its tier", (t) => {
    const api = fake(t);
    api.state.tier = "professional";
    addRegistry(api.state, "other-team");
    const r = registry(t);
    r.create();
    expect([...api.state.registries.keys()].sort()).toEqual(["other-team", "shop-images"]);
    expect(api.state.tier).toBe("professional");
    expect(r.output.join("\n")).toContain("tier is professional, not basic");
    r.delete();
    expect([...api.state.registries.keys()]).toEqual(["other-team"]);
});

test("a registry with the same name that existed before is refused without adopt: true", (t) => {
    const api = fake(t);
    api.state.tier = "basic";
    addRegistry(api.state, "shop-images");
    const r = registry(t);
    expect(() => r.create()).toThrow(/adopt: true/);
    expect(r.state.name ?? undefined).toBe(undefined);
    r.delete();
    expect(api.state.registries.has("shop-images")).toBe(true);
});

test("a registry with the same name that existed before is used with adopt: true, left in place, and costs nothing", (t) => {
    const api = fake(t);
    api.state.tier = "basic";
    addRegistry(api.state, "shop-images");
    const r = registry(t, { adopt: true });
    r.create();
    expect(r.state.existing).toBe(true);
    r.do("costs");
    const month = JSON.parse(r.output[r.output.length - 1]).costs.month;
    expect([month.amount, month.account_base_monthly]).toEqual(["0.00", "0.00"]);
    r.delete();
    expect(api.state.registries.has("shop-images")).toBe(true);
    expect(r.output.join("\n")).toContain("was adopted");
});

test("a name taken by another account fails clearly", (t) => {
    const api = fake(t);
    api.state.taken.add("shop-images");
    const r = registry(t);
    if (!t.exploring) {
        expect(() => r.create()).toThrow(/shop-images is taken/);
    } else {
        // A create whose answer is lost is sent again, and its conflict may
        // be the first one's doing: the create is left pending, not failed.
        try { r.create(); } catch (_e) { /* the update below says why */ }
    }
    // Sent again (it was never made), it fails clearly.
    expect(() => r.create()).toThrow(/shop-images is taken/);
    expect(api.state.registries.size).toBe(0);
});

test("a lost create makes the registry once", (t) => {
    const api = fake(t);
    api.fault("POST /registries", "lost", { times: 1 });
    const r = registry(t);
    r.create();
    expect(api.state.registries.size).toBe(1);
    expect(r.state.existing ?? undefined).toBe(undefined);
});

test("a lost create the lookups miss for a while is the entity's own, and deleted with it", (t) => {
    const api = fake(t);
    api.state.tier = "basic";
    api.fault("POST /registries", "lost", { times: 1 });
    // The first look (for a registry that existed) answers; the looks after
    // the lost create fail.
    api.fault("GET /registries/:name", 500, { times: 30, after: 1, when: (req) => req.params.name === "shop-images" });
    const r = registry(t);
    r.create(); // doesn't throw: a throwing step keeps no state
    expect(r.state.name).toBe(undefined);
    expect(r.state.create_sent ?? undefined).toBeDefined();
    r.waitReady();
    expect([...api.state.registries.keys()]).toEqual(["shop-images"]);
    expect(r.state.name).toBe("shop-images");
    expect(r.state.existing ?? undefined).toBe(undefined);
    r.waitDeleted();
    expect(api.state.registries.size).toBe(0);
}, { explore: false }); // the test makes its own faults

test("an update before anything was made doesn't take someone else's registry", (t) => {
    const api = fake(t);
    api.state.tier = "basic";
    addRegistry(api.state, "shop-images");
    const r = registry(t);
    expect(() => r.update()).toThrow(/adopt: true/);
    expect(r.state.existing ?? undefined).toBe(undefined);
    r.waitDeleted();
    expect(api.state.registries.has("shop-images")).toBe(true);
    expect(t.http.requests().some((x) => x.startsWith("DELETE"))).toBe(false);
}, { explore: false }); // same requests as the adopting test

test("changing the region is refused", (t) => {
    fake(t);
    const r = registry(t);
    r.create();
    r.redefine({ ...r.definition, region: "ams3" });
    expect(() => r.update()).toThrow(/region can't change/);
});

test("renaming a registry is refused, so the old one isn't left behind", (t) => {
    const api = fake(t);
    const r = registry(t);
    r.create();
    r.redefine({ ...r.definition, name: "shop-images-2" });
    expect(() => r.update()).toThrow(/can't be renamed/);
    expect([...api.state.registries.keys()]).toEqual(["shop-images"]);
});

test("deleting a registry that is already gone succeeds", (t) => {
    const api = fake(t);
    const r = registry(t);
    r.create();
    api.state.registries.delete("shop-images");
    r.delete();
    expect(r.output.join("\n")).toContain("already deleted");
});

test("Docker credentials go to a secret and are never printed", (t) => {
    fake(t);
    const r = registry(t);
    r.create();
    r.do("docker-credentials", { secret: "shop-docker-config", read_write: "true" });
    const out = r.output.join("\n") + JSON.stringify(r.state);
    expect(out).toContain("written to secret shop-docker-config");
    expect(out.includes("cmVn")).toBe(false);
    expect(out.includes("reg-rw-token")).toBe(false);
    expect(() => r.do("docker-credentials")).toThrow(/Usage/);
});

test("garbage collection takes the old type names and DigitalOcean's", (t) => {
    const api = fake(t);
    const r = registry(t);
    r.create();
    r.do("run-garbage-collection", { type: "unreferenced_blobs_and_manifests" });
    r.do("run-garbage-collection", { type: "unreferenced blobs only" });
    expect(api.state.gcs.map((g) => g.type)).toEqual(["untagged manifests and unreferenced blobs", "unreferenced blobs only"]);
    expect(() => r.do("run-garbage-collection", { type: "everything" })).toThrow(/untagged_manifests_and_unreferenced_blobs/);
}, { explore: false }); // a lost POST starting a garbage collection can't be told from one that failed; rerunning the action starts another

test("the read actions report the registry", (t) => {
    fake(t);
    const r = registry(t);
    r.create();
    r.do("get-registry");
    expect(r.output.join("\n")).toContain("Registry shop-images in fra1, tier basic");
    r.do("list-repositories");
    expect(r.output.join("\n")).toContain("web\t2 tags");
    r.do("list-registries");
    expect(r.output.join("\n")).toContain("shop-images\tfra1");
    r.do("get-storage-usage");
    expect(r.output.join("\n")).toContain("1 MiB used, 5 GiB included in basic");
    r.do("costs");
    const month = JSON.parse(r.output[r.output.length - 1]).costs.month;
    // The tier is the account's: reported once per account, not per registry.
    expect(month.amount).toBe("0.00");
    expect(month.account_base_monthly).toBe("5.00");
});

test("list-repositories and list-registries read every page", (t) => {
    const api = fake(t);
    const r = registry(t);
    r.create();
    api.state.repositories.set("shop-images",
        Array.from({ length: 230 }, (_, i) => ({ registry_name: "shop-images", name: `repo-${i}`, tag_count: 1, manifest_count: 1 })));
    for (let i = 0; i < 120; i++) addRegistry(api.state, `team-${i}`);
    r.do("list-repositories");
    const out = r.output.join("\n");
    expect(out).toContain("repo-0\t");
    expect(out).toContain("repo-229\t");
    expect(r.output.filter((l) => l.startsWith("repo-"))).toHaveLength(230);
    r.do("list-registries");
    expect(r.output.join("\n")).toContain("team-119\t");
});

test("deleting clears what the entity kept", (t) => {
    fake(t);
    const r = registry(t);
    r.create();
    r.delete();
    expect(r.state.existing ?? undefined).toBe(undefined);
    expect(r.state.name ?? undefined).toBe(undefined);
});

test("a create that never reached DigitalOcean is sent again by an update of the same definition", (t) => {
    const api = fake(t);
    api.state.tier = "basic";
    // Every POST of the create step fails before DigitalOcean acts on it.
    api.fault("POST /registries", 500, { times: 2 });
    const r = registry(t);
    r.create();
    expect(api.state.registries.size).toBe(0);
    expect(r.state.create_sent ?? undefined).toBeDefined();
    // Readiness only looks; it never creates.
    expect(() => r.checkReadiness()).toThrow(/not ready/);
    expect(api.state.registries.size).toBe(0);
    // The definition hasn't changed, and the update still runs.
    r.update();
    expect([...api.state.registries.keys()]).toEqual(["shop-images"]);
    expect(r.state.create_sent ?? undefined).toBe(undefined);
}, { explore: false }); // the test makes its own faults

test("a registry in an account without a subscription needs subscription_tier", (t) => {
    const api = fake(t);
    const r = registry(t, { subscription_tier: undefined });
    expect(() => r.create()).toThrow(/no registry subscription yet: set subscription_tier/);
    expect(api.state.registries.size).toBe(0);
    expect(r.output.join("\n")).not.toContain("undefined");
}, { explore: false }); // fails before any write

test("the costs are the account's tier, not the definition's", (t) => {
    const api = fake(t);
    api.state.tier = "starter";
    const r = registry(t, { subscription_tier: "basic" });
    r.create();
    expect(r.state.subscription_tier).toBe("starter");
    r.do("costs");
    expect(JSON.parse(r.output[r.output.length - 1]).costs.month.account_base_monthly).toBe("0.00");
    r.do("get-cost-estimate");
    expect(r.output.join("\n")).toContain("tier starter, $0.00/month");
}, { explore: false }); // reads only; the reads' faults are covered by the lifecycle test

let contractApi: any;
adoptionContract("a registry", {
    entity: Registry,
    definition: { name: "shop-images", region: "fra1", subscription_tier: "basic" } as RegistryDefinition,
    setup: (t) => { contractApi = fake(t); contractApi.state.tier = "professional"; },
    foreign: (_t) => { addRegistry(contractApi.state, "shop-images"); },
    exists: (_t) => contractApi.state.registries.has("shop-images"),
    writes: (t) => t.http.requests().filter((x) => /^(POST|PUT|PATCH|DELETE) /.test(x)).length,
    loseCreate: (_t) => contractApi.fault("POST /registries", "lost", { times: 1 }),
});
