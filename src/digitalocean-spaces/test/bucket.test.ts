// Tests for deleting digitalocean-spaces/bucket, run by
// `monk entity test src/digitalocean-spaces`, against a small fake of the
// Spaces S3 API that, like DigitalOcean, won't delete a bucket that still
// has object versions, delete markers or unfinished multipart uploads.
import { test, expect, Test } from "monk/test";
import { SpacesBucket, SpacesBucketDefinition, deletePlan, isAdopted } from "../bucket.ts";
import { adoptionContract } from "../../monkec/test/adoption.ts";

const BUCKET = "test-space";
const HOST = `https://${BUCKET}.nyc3.digitaloceanspaces.com`;
const SERVICE = "https://nyc3.digitaloceanspaces.com";

interface Item { key: string; versionId: string; marker?: boolean }

interface Space {
    exists: boolean;
    items: Item[];
    uploads: Array<{ key: string; uploadId: string }>;
    /** Answer DeleteObjects with 400, as when Content-MD5 is required. */
    refuseBulk: boolean;
    bulkCalls: number;
    singleDeletes: number;
    /** Answer this many HEADs with 503. */
    headFailures: number;
    /** Settings PUT to the bucket (versioning, CORS, lifecycle, tags), by query. */
    settings: string[];
    /** Make the bucket on this many creates, but answer them with 500, as when the answer is lost. */
    lostCreates: number;
    /** After a lost create, answer this many HEADs with 503. */
    headFailuresAfterLost: number;
}

function xml(s: string): string {
    return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function unxml(s: string): string {
    return s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&apos;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&");
}

function res(status: number, body = ""): any {
    return { status, headers: { "Content-Type": "application/xml" }, body };
}

function fakeSpaces(t: Test): Space {
    const s: Space = { exists: false, items: [], uploads: [], refuseBulk: false, bulkCalls: 0, singleDeletes: 0, headFailures: 0, settings: [], lostCreates: 0, headFailuresAfterLost: 0 };
    t.secret("do-spaces-access-key", "test-access");
    t.secret("do-spaces-secret-key", "test-secret");

    t.http.handle(`PUT ${SERVICE}/${BUCKET}`, () => {
        if (s.exists) return res(409, "<Error><Code>BucketAlreadyExists</Code></Error>");
        s.exists = true;
        if (s.lostCreates > 0) {
            s.lostCreates--;
            s.headFailures = s.headFailuresAfterLost;
            return res(500, "<Error><Code>InternalError</Code></Error>");
        }
        return res(200);
    });

    const bucket = (req: any) => {
        const q = req.query || {};
        const key = decodeURIComponent((req.path || "/").replace(/^\//, ""));
        if (req.method === "HEAD" && s.headFailures > 0) { s.headFailures--; return res(503); }
        if (!s.exists) return res(404, "<Error><Code>NoSuchBucket</Code></Error>");
        if (key === "") {
            if (req.method === "HEAD") return res(200);
            if (req.method === "PUT") { s.settings.push(Object.keys(q).join(",")); return res(200); }
            if (req.method === "GET" && "versions" in q) {
                const max = parseInt(q["max-keys"] || "1000", 10);
                const page = s.items.slice(0, max);
                const body = page.map((i) => i.marker
                    ? `<DeleteMarker><Key>${xml(i.key)}</Key><VersionId>${i.versionId}</VersionId></DeleteMarker>`
                    : `<Version><Key>${xml(i.key)}</Key><VersionId>${i.versionId}</VersionId><Size>1</Size></Version>`).join("");
                return res(200, `<ListVersionsResult><IsTruncated>${s.items.length > max}</IsTruncated>${body}</ListVersionsResult>`);
            }
            if (req.method === "GET" && "uploads" in q) {
                const body = s.uploads.map((u) => `<Upload><Key>${xml(u.key)}</Key><UploadId>${u.uploadId}</UploadId></Upload>`).join("");
                return res(200, `<ListMultipartUploadsResult>${body}</ListMultipartUploadsResult>`);
            }
            if (req.method === "POST" && "delete" in q) {
                s.bulkCalls++;
                if (s.refuseBulk) return res(400, "<Error><Code>InvalidRequest</Code><Message>Missing required header for this request: Content-MD5</Message></Error>");
                const objs = (req.body as string).match(/<Object>[\s\S]*?<\/Object>/g) || [];
                for (const o of objs) {
                    const k = unxml(/<Key>([\s\S]*?)<\/Key>/.exec(o)![1]);
                    const v = /<VersionId>([\s\S]*?)<\/VersionId>/.exec(o)?.[1];
                    s.items = s.items.filter((i) => !(i.key === k && i.versionId === v));
                }
                return res(200, "<DeleteResult></DeleteResult>");
            }
            if (req.method === "DELETE") {
                if (s.items.length > 0 || s.uploads.length > 0) {
                    return res(409, `<?xml version="1.0" encoding="UTF-8"?><Error><Code>BucketNotEmpty</Code><Message>The bucket you tried to delete is not empty</Message><Resource>${BUCKET}</Resource></Error>`);
                }
                s.exists = false;
                return res(204);
            }
            return res(400);
        }
        if (req.method === "DELETE" && q.uploadId) {
            s.uploads = s.uploads.filter((u) => !(u.key === key && u.uploadId === q.uploadId));
            return res(204);
        }
        if (req.method === "DELETE") {
            s.singleDeletes++;
            s.items = s.items.filter((i) => !(i.key === key && i.versionId === q.versionId));
            return res(204);
        }
        return res(400);
    };
    t.http.handle(`* ${HOST}/`, bucket);
    t.http.handle(`* ${HOST}/*`, bucket);
    return s;
}

function space(t: Test, extra: Partial<SpacesBucketDefinition> = {}) {
    return t.entity(SpacesBucket, {
        region: "nyc3",
        bucket_name: BUCKET,
        ...extra,
        "permitted-secrets": { "do-spaces-access-key": true, "do-spaces-secret-key": true },
    } as any);
}

/** Objects in a versioned bucket: versions, delete markers, odd keys. */
function fill(s: Space, n: number) {
    for (let i = 0; i < n; i++) s.items.push({ key: `photos/${i}.jpg`, versionId: `v${i}` });
    s.items.push({ key: "a&b <c>.txt", versionId: "old" });
    s.items.push({ key: "a&b <c>.txt", versionId: "marker", marker: true });
    s.uploads.push({ key: "big/upload.bin", uploadId: "up-1" });
}

test("deleting a Space that isn't empty fails clearly and deletes nothing", (t) => {
    const s = fakeSpaces(t);
    const b = space(t);
    b.create();
    fill(s, 3);
    expect(() => b.delete()).toThrow(/is not empty.*empty_on_delete/);
    expect(s.exists).toBe(true);
    expect(s.items).toHaveLength(5);
    expect(s.uploads).toHaveLength(1);
});

test("empty_on_delete deletes every version, delete marker and upload, then the Space", (t) => {
    const s = fakeSpaces(t);
    const b = space(t, { empty_on_delete: true });
    b.create();
    fill(s, 1500);
    b.delete();
    expect(s.items).toHaveLength(0);
    expect(s.uploads).toHaveLength(0);
    expect(s.exists).toBe(false);
    // Under explored faults the delete is retried, and output is only the
    // last attempt's, so only the fake's state is checked here.
});

test("an emptied Space reports what was deleted", (t) => {
    const s = fakeSpaces(t);
    const b = space(t, { empty_on_delete: true });
    b.create();
    fill(s, 1500);
    b.delete();
    expect(b.output.join("\n")).toContain("1502 object versions, 1 unfinished uploads");
}, { explore: false }); // output is only the last attempt's, so counts differ under retries

test("objects are deleted one by one when DeleteObjects is refused", (t) => {
    const s = fakeSpaces(t);
    s.refuseBulk = true;
    const b = space(t, { empty_on_delete: true });
    b.create();
    fill(s, 3);
    b.delete();
    expect(s.exists).toBe(false);
    expect(s.singleDeletes).toBe(5);
}, { explore: false }); // counts single deletes, which retries change

test("the empty-bucket action empties a versioned Space", (t) => {
    const s = fakeSpaces(t);
    const b = space(t, { versioning: true });
    b.create();
    fill(s, 3);
    b.do("empty-bucket");
    expect(s.items).toHaveLength(0);
    expect(s.uploads).toHaveLength(0);
    expect(s.exists).toBe(true);
    b.delete();
    expect(s.exists).toBe(false);
}, { explore: false }); // the action runs once; a fault fails it, by design

test("a Space that existed before is refused without adopt: true", (t) => {
    const s = fakeSpaces(t);
    s.exists = true;
    fill(s, 3);
    const b = space(t, { empty_on_delete: true });
    expect(() => b.create()).toThrow(/adopt: true/);
    expect(b.state.bucket_name ?? undefined).toBe(undefined);
    b.delete();
    expect(s.exists).toBe(true);
    expect(s.items).toHaveLength(5);
});

test("a Space that existed before is left in place with adopt: true, contents and all", (t) => {
    const s = fakeSpaces(t);
    s.exists = true;
    fill(s, 3);
    const b = space(t, { empty_on_delete: true, adopt: true });
    b.create();
    expect(b.state.created).toBe(false);
    expect(b.state.existing).toBe(true);
    b.do("costs");
    expect(JSON.parse(b.output.join("\n")).costs.month.amount).toBe("0.00");
    b.delete();
    expect(s.exists).toBe(true);
    expect(s.items).toHaveLength(5);
    expect(s.uploads).toHaveLength(1);
    expect(b.output.join("\n")).toContain("was adopted");
});

test("an adopted Space isn't a legacy one: state from an older version is this entity's", (_t) => {
    // The test API can't seed state, so the decision is checked on its own:
    // older versions set existing: true on every Space, made or found.
    expect(isAdopted({ created: false })).toBe(true);
    expect(isAdopted({ created: true })).toBe(false);
    expect(isAdopted({})).toBe(false);
    expect(isAdopted({ created: null })).toBe(false);
}, { explore: false }); // no requests

test("a Space that existed before keeps its settings, on create and on update", (t) => {
    const s = fakeSpaces(t);
    s.exists = true;
    const settings: Partial<SpacesBucketDefinition> = {
        versioning: true,
        tags: { team: "shop" },
        cors_configuration: { cors_rules: [{ allowed_methods: ["GET"], allowed_origins: ["*"] }] },
        lifecycle_configuration: { rules: [{ id: "expire", status: "Enabled", expiration: { days: 30 } }] },
    };
    const b = space(t, { ...settings, adopt: true });
    b.create();
    expect(b.state.created).toBe(false);
    b.redefine({ ...b.definition, tags: { team: "other" } });
    b.update();
    expect(s.settings).toEqual([]);
    expect(b.output.join("\n")).toContain("not applied");
});

test("a Space the entity made gets its settings", (t) => {
    const s = fakeSpaces(t);
    const b = space(t, { versioning: true, tags: { team: "shop" } });
    b.create();
    expect(s.settings.sort()).toEqual(["tagging", "versioning"]);
}, { explore: false }); // settings failures are warnings, so faults on them only change what is applied

test("a delete without state touches no Space", (t) => {
    const s = fakeSpaces(t);
    s.exists = true;
    fill(s, 3);
    const b = space(t, { empty_on_delete: true });
    b.delete();
    expect(s.exists).toBe(true);
    expect(s.items).toHaveLength(5);
});

test("deleting a Space that is already gone succeeds", (t) => {
    const s = fakeSpaces(t);
    const b = space(t, { empty_on_delete: true });
    b.create();
    s.exists = false;
    b.delete();
    expect(b.output.join("\n")).toContain("Deleted Space");
});

test("a failed check doesn't turn a Space that existed before into one to delete", (t) => {
    const s = fakeSpaces(t);
    s.exists = true;
    s.headFailures = 1;
    fill(s, 3);
    const b = space(t, { empty_on_delete: true, adopt: true });
    expect(() => b.create()).toThrow(/503/);
    expect(b.state.created === true).toBe(false);
    b.create();
    expect(b.state.created).toBe(false);
    b.delete();
    expect(s.exists).toBe(true);
    expect(s.items).toHaveLength(5);
}, { explore: false }); // injects its own HEAD failure and expects the first create to throw

test("renaming a Space is refused", (t) => {
    const s = fakeSpaces(t);
    const b = space(t);
    b.create();
    b.redefine({ ...b.definition, bucket_name: "other-space" });
    expect(() => b.update()).toThrow(/can't be renamed/);
    expect(s.exists).toBe(true);
});

test("a lost create whose checks fail is found later as the entity's own, and deleted with it", (t) => {
    const s = fakeSpaces(t);
    s.lostCreates = 1;
    s.headFailuresAfterLost = 4;
    const b = space(t, { empty_on_delete: true, versioning: true });
    b.create();
    expect(b.state.create_sent ?? undefined).toBeDefined();
    expect(s.exists).toBe(true);
    b.waitReady();
    expect(b.state.created).toBe(true);
    expect(b.state.existing ?? undefined).toBe(undefined);
    expect(s.settings).toEqual(["versioning"]);
    b.update();
    expect(b.state.created).toBe(true);
    fill(s, 2);
    b.delete();
    expect(s.exists).toBe(false);
}, { explore: false }); // injects its own faults

test("a lost create still pending is found by the next update as the entity's own", (t) => {
    const s = fakeSpaces(t);
    s.lostCreates = 1;
    s.headFailuresAfterLost = 3;
    const b = space(t);
    b.create();
    expect(b.state.create_sent ?? undefined).toBeDefined();
    b.update();
    expect(b.state.created).toBe(true);
    expect(b.state.create_sent ?? undefined).toBe(undefined);
    b.delete();
    expect(s.exists).toBe(false);
}, { explore: false }); // injects its own faults

test("a create refused with a 4xx fails at once, and takes nothing", (t) => {
    const s = fakeSpaces(t);
    t.http.handle(`PUT ${SERVICE}/${BUCKET}`, () => res(403, "<Error><Code>AccessDenied</Code></Error>"));
    const b = space(t);
    expect(() => b.create()).toThrow(/Failed to create Space: 403/);
    // A refusal (its status on the error) is not looked for: one HEAD, before the create.
    expect(t.http.requests().filter((r) => r.startsWith("HEAD"))).toHaveLength(1);
    expect(b.state.bucket_name ?? undefined).toBe(undefined);
    expect(s.exists).toBe(false);
}, { explore: false }); // expects the create to fail

test("state from an older version (no created) is never emptied on delete", (_t) => {
    // The test API can't seed state, so the decision is checked on its own.
    expect(deletePlan(undefined, true)).toBe("legacy");
    expect(deletePlan(null, true)).toBe("legacy");
    expect(deletePlan(false, true)).toBe("leave");
    expect(deletePlan(true, true)).toBe("empty");
    expect(deletePlan(true, false)).toBe("delete");
}, { explore: false }); // no requests

test("public access settings warn only when they ask for access", (t) => {
    fakeSpaces(t);
    const b = space(t);
    b.create();
    b.update();
    expect(b.output.join("\n")).not.toContain("Public Access Block");
    b.redefine({ ...b.definition, public_read_access: true });
    b.update();
    expect(b.output.join("\n")).toContain("Public Access Block");
}, { explore: false }); // checks output only

test("changing the region of a Space is refused, and delete still deletes it where it is", (t) => {
    const s = fakeSpaces(t);
    // Like DigitalOcean: a Space asked for in another region isn't there.
    t.http.handle(`* https://${BUCKET}.fra1.digitaloceanspaces.com/`, () => res(404, "<Error><Code>NoSuchBucket</Code></Error>"));
    t.http.handle(`* https://${BUCKET}.fra1.digitaloceanspaces.com/*`, () => res(404, "<Error><Code>NoSuchBucket</Code></Error>"));
    const b = space(t);
    b.create();
    b.redefine({ ...b.definition, region: "fra1" });
    expect(() => b.update()).toThrow(/can't be moved/);
    b.delete();
    expect(s.exists).toBe(false);
}, { explore: false }); // expects the update to fail

/** The requests that change something (creates, settings, deletes). */
function writes(t: Test): number {
    return t.http.requests().filter((x) => /^(POST|PUT|PATCH|DELETE) /.test(x)).length;
}

let contractSpace: Space;
adoptionContract("a Space", {
    entity: SpacesBucket,
    definition: {
        region: "nyc3",
        bucket_name: BUCKET,
        versioning: true,
        empty_on_delete: true,
        "permitted-secrets": { "do-spaces-access-key": true, "do-spaces-secret-key": true },
    } as any,
    setup: (t) => { contractSpace = fakeSpaces(t); },
    foreign: (_t) => { contractSpace.exists = true; fill(contractSpace, 2); },
    exists: (_t) => contractSpace.exists,
    writes: (t) => writes(t),
    loseCreate: (_t) => { contractSpace.lostCreates = 1; },
});
