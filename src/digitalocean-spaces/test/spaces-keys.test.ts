// Tests for digitalocean-spaces/spaces-keys, against the fake Spaces keys
// API in fake-do-spaces-keys.ts.
import { test, expect, Test } from "monk/test";
import { SpacesKeys, DOSpacesKeysDefinition } from "../spaces-keys.ts";
import { spacesKeys, KeysState } from "./fake-do-spaces-keys.ts";

const PERMITTED = {
    "do-spaces-access-key": true, "do-spaces-secret-key": true,
    "shop-spaces-id": true, "shop-spaces-secret": true,
    "new-spaces-id": true, "new-spaces-secret": true,
};

function fake(t: Test) {
    t.provider("digitalocean", { token: "test-token" });
    return t.use(spacesKeys);
}

function keys(t: Test, extra: Partial<DOSpacesKeysDefinition> = {}) {
    return t.entity(SpacesKeys, { ...extra, "permitted-secrets": PERMITTED } as any);
}

function secrets(s: KeysState): string[] {
    return [...s.keys.values()].map((k) => k.secret_key);
}

test("a Spaces key goes through its lifecycle", (t) => {
    const api = fake(t);
    const k = keys(t);
    k.create();
    expect(api.state.keys.size).toBe(1);
    const made = [...api.state.keys.values()][0];
    expect(made.grants).toEqual([{ bucket: "", permission: "fullaccess" }]);
    expect(made.name.startsWith("monk-")).toBe(true);
    expect(k.state.access_key_secret).toBe("do-spaces-access-key");
    expect(k.state.secret_key_secret).toBe("do-spaces-secret-key");
    for (const v of secrets(api.state)) expect((k.output.join("\n") + JSON.stringify(k.state)).includes(v)).toBe(false);
    k.waitReady();
    k.update();
    expect(api.state.keys.size).toBe(1);
    k.delete();
    expect(api.state.keys.size).toBe(0);
});

test("two instances write to their own secrets and keep their own keys", (t) => {
    const api = fake(t);
    const a = keys(t, { name: "shop", access_key_secret_ref: "shop-spaces-id", secret_key_secret_ref: "shop-spaces-secret" });
    const b = keys(t, { name: "other" });
    a.create();
    b.create();
    expect(a.state.access_key_secret).toBe("shop-spaces-id");
    expect(b.state.access_key_secret).toBe("do-spaces-access-key");
    expect(api.state.keys.size).toBe(2);
    a.delete();
    expect([...api.state.keys.values()].map((k) => k.name)).toEqual(["other"]);
}, { explore: false }); // the lifecycle test explores the same requests

test("grants are passed and kept as defined", (t) => {
    const api = fake(t);
    const k = keys(t, { name: "shop", grants: [{ bucket: "shop-assets", permission: "readwrite" }] });
    k.create();
    const made = () => [...api.state.keys.values()][0];
    expect(made().grants).toEqual([{ bucket: "shop-assets", permission: "readwrite" }]);
    k.redefine({ ...k.definition, grants: [{ bucket: "shop-assets", permission: "read" }] });
    k.update();
    // DigitalOcean can't change a key's grants, so the key is replaced.
    expect(made().grants).toEqual([{ bucket: "shop-assets", permission: "read" }]);
    expect(api.state.keys.size).toBe(1);
}, { explore: false }); // the lifecycle test explores create and delete; replacement is covered by the ambiguous-create test

test("a bad permission fails before anything is made", (t) => {
    const api = fake(t);
    expect(() => keys(t, { grants: [{ bucket: "", permission: "admin" }] }).create()).toThrow(/read, readwrite or fullaccess/);
    expect(api.state.keys.size).toBe(0);
}, { explore: false }); // fails before any request

test("a lost create leaves one key, whose secret the entity has", (t) => {
    const api = fake(t);
    api.fault("POST /spaces/keys", "lost", { times: 1 });
    const k = keys(t, { name: "shop" });
    k.create();
    expect(api.state.keys.size).toBe(1);
    expect(k.state.access_key).toBe([...api.state.keys.keys()][0]);
});

test("renamed secrets get a new key, and the old secrets go", (t) => {
    const api = fake(t);
    const k = keys(t, { name: "shop", access_key_secret_ref: "shop-spaces-id", secret_key_secret_ref: "shop-spaces-secret" });
    k.create();
    const old = k.state.access_key;
    k.redefine({ ...k.definition, access_key_secret_ref: "new-spaces-id", secret_key_secret_ref: "new-spaces-secret" });
    k.update();
    expect(k.state.access_key_secret).toBe("new-spaces-id");
    expect(k.state.access_key === old).toBe(false);
    expect(api.state.keys.size).toBe(1);
}, { explore: false }); // replacement makes the same requests the lifecycle test explores

test("a key deleted outside fails the readiness check, and an update makes it again", (t) => {
    const api = fake(t);
    const k = keys(t, { name: "shop" });
    k.create();
    api.state.keys.clear();
    expect(() => k.checkReadiness()).toThrow(/not found/);
    k.redefine({ ...k.definition, grants: [{ bucket: "", permission: "readwrite" }] });
    k.update();
    expect(api.state.keys.size).toBe(1);
}, { explore: false }); // checks a thrown readiness error, which retried faults would turn into other errors

test("deleting a key that is already gone succeeds", (t) => {
    const api = fake(t);
    const k = keys(t, { name: "shop" });
    k.create();
    api.state.keys.clear();
    k.delete();
    expect(k.output.join("\n")).toContain("already deleted");
}, { explore: false }); // checks output, which is only the last attempt's under retries

test("a lost create with a name from the definition deletes no key of that name", (t) => {
    const api = fake(t);
    api.state.keys.set("DOHANDMADE", { name: "ci-key", grants: [], access_key: "DOHANDMADE", secret_key: "x", created_at: "2026-01-01T00:00:00Z" });
    api.fault("POST /spaces/keys", "lost", { times: 1 });
    const k = keys(t, { name: "ci-key" });
    k.create();
    expect(api.state.keys.has("DOHANDMADE")).toBe(true);
});

test("a replaced key whose old key can't be deleted keeps the new key, and says so", (t) => {
    const api = fake(t);
    const k = keys(t, { name: "shop", grants: [{ bucket: "shop-assets", permission: "readwrite" }] });
    k.create();
    const old = k.state.access_key!;
    api.fault("DELETE /spaces/keys/:key", 403, { times: 1, body: { id: "forbidden", message: "You do not have access" } });
    k.redefine({ ...k.definition, grants: [{ bucket: "shop-assets", permission: "read" }] });
    k.update();
    expect(k.output.join("\n")).toContain(`could not delete the old Spaces key ${old}`);
    expect(k.state.access_key === old).toBe(false);
    expect(api.state.keys.has(k.state.access_key!)).toBe(true);
    // Updating again doesn't make another key.
    k.update();
    expect(api.state.keys.size).toBe(2);
}, { explore: false }); // injects its own DELETE fault and counts keys, which a second injected fault changes

test("a lost create whose listings fail leaves no key it can't use, and makes one", (t) => {
    const api = fake(t);
    api.fault("POST /spaces/keys", "lost", { times: 1 });
    api.fault("GET /spaces/keys", 500, { times: 3 * 6 });
    const k = keys(t);
    k.create();
    expect(k.state.create_sent ?? undefined).toBeDefined();
    expect(k.state.id ?? undefined).toBe(undefined);
    k.update();
    expect(api.state.keys.size).toBe(1);
    expect(k.state.access_key).toBe([...api.state.keys.keys()][0]);
    expect(k.state.create_sent ?? undefined).toBe(undefined);
    k.delete();
    expect(api.state.keys.size).toBe(0);
}, { explore: false }); // injects its own faults

test("a lost create's key that is listed late is deleted by the next update", (t) => {
    const api = fake(t);
    api.fault("POST /spaces/keys", "lost", { times: 1 });
    api.fault("GET /spaces/keys", 200, { times: 3, body: { keys: [], links: {}, meta: { total: 0 } } });
    const k = keys(t);
    k.create();
    expect(api.state.keys.size).toBe(2);
    expect(k.state.create_sent ?? undefined).toBeDefined();
    k.update();
    expect([...api.state.keys.keys()]).toEqual([k.state.access_key]);
    k.delete();
    expect(api.state.keys.size).toBe(0);
}, { explore: false }); // injects its own faults

test("default key names carry a random part, so instances never take each other's keys", (t) => {
    const api = fake(t);
    api.fault("POST /spaces/keys", "lost", { times: 1, after: 1 });
    const a = keys(t);
    const b = keys(t, { access_key_secret_ref: "shop-spaces-id", secret_key_secret_ref: "shop-spaces-secret" });
    a.create();
    b.create();
    expect(a.state.name === b.state.name).toBe(false);
    expect(a.state.name_marker ?? undefined).toBeDefined();
    expect(api.state.keys.has(a.state.access_key!)).toBe(true);
    expect(api.state.keys.size).toBe(2);
}, { explore: false }); // injects its own faults
