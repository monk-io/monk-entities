// Tests for digitalocean-spaces/spaces-keys, against the fake Spaces keys
// API in fake-do-spaces-keys.ts.
import { test, expect, Test } from "monk/test";
import { SpacesKeys, DOSpacesKeysDefinition, keyNameFor, keySecrets } from "../spaces-keys.ts";
import { spacesKeys, KeysState } from "./fake-do-spaces-keys.ts";
import { SpacesBucket } from "../bucket.ts";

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
    // DigitalOcean answers the all-buckets grant without its bucket: an
    // update that only renames keeps the key, it doesn't replace it.
    const first = k.state.access_key;
    k.redefine({ ...k.definition, name: "renamed" });
    k.update();
    expect(k.state.access_key).toBe(first);
    expect(k.state.name).toBe("renamed");
    expect(api.state.keys.size).toBe(1);
    k.delete();
    expect(api.state.keys.size).toBe(0);
});

test("an update keeps a key whose grants DigitalOcean answers in its own form", (t) => {
    const api = fake(t);
    const k = keys(t, { name: "shop", grants: [{ bucket: "shop-assets", permission: "readwrite" }, { bucket: "", permission: "read" }] });
    k.create();
    const first = k.state.access_key;
    k.redefine({ ...k.definition, name: "shop-renamed" });
    k.update();
    expect(k.state.access_key).toBe(first);
    expect(api.state.keys.size).toBe(1);
}, { explore: false }); // the lifecycle test explores the same requests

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

/**
 * The access key ID in the secrets accessRef and secretRef, as a bucket
 * reading them signs with it; nothing if they can't be read.
 */
function keyInSecrets(t: Test, accessRef: string, secretRef: string): string | undefined {
    const host = "https://probe-space.nyc3.digitaloceanspaces.com";
    let seen: string | undefined;
    t.http.handle(`HEAD ${host}/`, (req: any) => {
        const auth = String(req.headers?.Authorization ?? req.headers?.authorization ?? "");
        seen = /Credential=([^/]+)\//.exec(auth)?.[1];
        return { status: 200, headers: {}, body: "" };
    });
    const b = t.entity(SpacesBucket, {
        region: "nyc3", bucket_name: "probe-space",
        access_key_secret_ref: accessRef, secret_key_secret_ref: secretRef,
        "permitted-secrets": PERMITTED,
    } as any);
    try {
        b.checkReadiness();
    } catch (_e) {
        // not ready: the secrets are missing
    }
    return seen;
}

test("secrets written halfway are repaired by the next update", (t) => {
    const api = fake(t);
    const k = keys(t, { name: "shop", access_key_secret_ref: "shop-spaces-id", secret_key_secret_ref: "shop-spaces-secret" });
    k.create();
    const old = k.state.access_key!;
    // What a write that failed midway leaves (tests can't fail a secret
    // write): the access key ID of a key made and deleted again.
    t.secret("shop-spaces-id", "DOFAKEGONE");
    k.update();
    expect(k.output.join("\n")).toContain("doesn't hold a live Spaces key");
    expect(k.state.access_key === old).toBe(false);
    expect([...api.state.keys.keys()]).toEqual([k.state.access_key]);
    expect(keyInSecrets(t, "shop-spaces-id", "shop-spaces-secret")).toBe(k.state.access_key);
    // Repaired: the next update changes nothing.
    k.update();
    expect(k.output.join("\n")).not.toContain("doesn't hold");
}, { explore: false }); // key replacement makes the requests the lifecycle test explores

test("deleting one instance leaves secrets another wrote on the same names", (t) => {
    const api = fake(t);
    const a = keys(t, { name: "key-a" });
    const b = keys(t, { name: "key-b" });
    a.create();
    b.create();
    // The first update of a finds b's key in the secrets and remembers it;
    // the next one is skipped, as an update with nothing to do is.
    a.update();
    const sent = t.http.requests().length;
    a.update();
    expect(t.http.requests().slice(sent)).toEqual([]);
    expect([...api.state.keys.keys()].sort()).toEqual([a.state.access_key, b.state.access_key].sort());
    a.delete();
    expect(a.output.join("\n")).toContain("hold another Spaces key");
    expect([...api.state.keys.keys()]).toEqual([b.state.access_key]);
    expect(keyInSecrets(t, "do-spaces-access-key", "do-spaces-secret-key")).toBe(b.state.access_key);
    // Their own secrets go with the last one.
    b.delete();
    expect(keyInSecrets(t, "do-spaces-access-key", "do-spaces-secret-key")).toBe(undefined);
}, { explore: false }); // the lifecycle test explores the same requests

test("without permitted-secrets for its own secrets, update and delete work as before", (t) => {
    const api = fake(t);
    // Older templates don't list the keys' secrets on spaces-keys itself;
    // the entity can write them but not read them back.
    const k = t.entity(SpacesKeys, { grants: [{ bucket: "shop-assets", permission: "readwrite" }] } as any);
    k.create();
    k.waitReady();
    k.redefine({ ...k.definition, grants: [{ bucket: "shop-assets", permission: "read" }] } as any);
    k.update();
    expect(api.state.keys.size).toBe(1);
    k.delete();
    expect(api.state.keys.size).toBe(0);
});

test("deleting the second instance after the holder of the shared secrets works", (t) => {
    const api = fake(t);
    const a = keys(t, { name: "key-a" });
    const b = keys(t, { name: "key-b" });
    a.create();
    b.create();
    // b wrote last, so the secrets hold b's key; b's delete removes them.
    b.delete();
    expect(keyInSecrets(t, "do-spaces-access-key", "do-spaces-secret-key")).toBe(undefined);
    // a's secrets are gone already: its delete still deletes its key.
    a.delete();
    expect(api.state.keys.size).toBe(0);
    expect(a.state.id ?? undefined).toBe(undefined);
}, { explore: false });

test("an update keeps a key with full access to all buckets and other grants, which DigitalOcean drops", (t) => {
    const api = fake(t);
    const k = keys(t, { name: "shop", grants: [{ bucket: "shop-assets", permission: "read" }, { bucket: "", permission: "fullaccess" }] });
    k.create();
    const first = k.state.access_key;
    k.redefine({ ...k.definition, name: "shop-renamed" });
    k.update();
    expect(k.state.access_key).toBe(first);
    expect(api.state.keys.size).toBe(1);
}, { explore: false }); // the lifecycle test explores the same requests

test("a key an older version made keeps its name; new keys get the default", (_t) => {
    // State can't be seeded here: what the first update records (state.name)
    // for state an older version wrote (no random part, no secrets).
    expect(keyNameFor(undefined, "templates/local/ns/keys", { name: "monk-spaces-full-access-1796935330000" }))
        .toBe("monk-spaces-full-access-1796935330000");
    expect(keyNameFor(undefined, "templates/local/ns/keys", { name_marker: "ab12cd34", name: "old" }))
        .toBe("monk-templates-local-ns-keys-ab12cd34");
    expect(keyNameFor(undefined, "templates/local/ns/keys", { name: "x", access_key_secret: "do-spaces-access-key" }))
        .toBe("monk-templates-local-ns-keys");
    expect(keyNameFor("shop", "templates/local/ns/keys", { name: "monk-spaces-full-access-1" })).toBe("shop");
}, { explore: false });

test("a key an older version made is in the default secrets", (_t) => {
    // State can't be seeded here: an older version's state names no
    // secrets, and that version wrote the defaults. Naming others in the
    // definition then gives the key new secrets (an update compares these
    // with the definition's), and delete removes the defaults.
    expect(keySecrets({})).toEqual(["do-spaces-access-key", "do-spaces-secret-key"]);
    expect(keySecrets({ access_key_secret: "shop-spaces-id", secret_key_secret: "shop-spaces-secret" }))
        .toEqual(["shop-spaces-id", "shop-spaces-secret"]);
}, { explore: false });

test("a default key name fits DigitalOcean's 128 characters, however long the instance's path", (_t) => {
    // DigitalOcean answers 400 "key name must be 3-128 characters long".
    const path = `templates/local/${"a-long-namespace-".repeat(4)}/${"a-long-runnable-name-".repeat(4)}`;
    const name = keyNameFor(undefined, path, { name_marker: "ab12cd34" });
    expect(name.length <= 128).toBe(true);
    expect(name.endsWith("-ab12cd34")).toBe(true);
}, { explore: false });
