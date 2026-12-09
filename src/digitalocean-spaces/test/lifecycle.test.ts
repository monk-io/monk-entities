// Recorded tests for digitalocean-spaces, run by
// `monk entity test src/digitalocean-spaces`.
//
// "a Spaces key and a Space go through their lifecycle on DigitalOcean" is
// a recording of a live run: it makes a Spaces key, a Space with that key,
// changes the Space's settings, reads it, presigns a URL, empties it, and
// deletes both.
// To record it again:
//
//   DIGITALOCEAN_TOKEN=... DO_TEST_NAME=monk-qa-<something> \
//     monk entity test --record --run lifecycle src/digitalocean-spaces
//
// Neither the token nor the key's secret is written to the recording. The
// key's access key id was replaced by hand with DO00EXAMPLEACCESSKEY.
import { test, expect, Test } from "monk/test";
import { SpacesKeys } from "../spaces-keys.ts";
import { SpacesBucket } from "../bucket.ts";

const API = "https://api.digitalocean.com/v2";
const REGION = "fra1";
const RECORDED = "a Spaces key and a Space go through their lifecycle on DigitalOcean";

/** Points t at DigitalOcean, or at the recording of from. */
function digitalocean(t: Test, bucket: string, from?: string) {
    const opts = from ? { from } : undefined;
    t.recorded(API, opts);
    t.recorded(`https://${REGION}.digitaloceanspaces.com`, opts);
    t.recorded(`https://${bucket}.${REGION}.digitaloceanspaces.com`, opts);
    t.provider("digitalocean", { token: t.env("DIGITALOCEAN_TOKEN", "test-token", { secret: true }) });
}

test(RECORDED, (t) => {
    const name = t.env("DO_TEST_NAME", "monk-qa-space");
    digitalocean(t, name);
    const k = t.entity(SpacesKeys, {
        "permitted-secrets": { "do-spaces-access-key": true, "do-spaces-secret-key": true },
    } as any);
    k.create();
    expect(k.state.existing ?? undefined).toBe(undefined);
    k.waitReady();

    const b = t.entity(SpacesBucket, {
        bucket_name: name,
        region: REGION,
        empty_on_delete: true,
        "permitted-secrets": { "do-spaces-access-key": true, "do-spaces-secret-key": true },
    } as any);
    // A new key takes a little while to work in Spaces: the create waits for it.
    b.create();
    expect(b.state.existing ?? undefined).toBe(undefined);
    b.waitReady();
    b.redefine({
        ...b.definition,
        versioning: true,
        cors_configuration: { cors_rules: [{ allowed_methods: ["GET"], allowed_origins: ["https://example.com"] }] },
        tags: { owner: "monk-qa" },
    });
    b.update();
    b.do("get-bucket-info");
    b.do("list-objects");
    b.do("get-bucket-statistics");
    b.do("generate-presigned-url", { object_key: "hello.txt", method: "GET", expires: "60" });
    b.do("empty-bucket");
    b.waitDeleted();
    k.waitDeleted();
}, { explore: false }); // a replay answers every look the way it was recorded, so it can't show what a lost request did; faults are explored on the fake APIs in spaces-keys.test.ts and bucket.test.ts
