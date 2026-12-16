// Recorded tests for digitalocean-vector-database, run by
// `monk entity test src/digitalocean-vector-database`.
//
// "a vector database goes through its lifecycle on DigitalOcean" is a
// recording of a live run: it makes the smallest vector database (small,
// $0.027/hour), waits until it is active, changes its tags, writes the
// admin API token to a secret, lists backups and plans, and deletes it.
// To record it again:
//
//   DIGITALOCEAN_TOKEN=... DO_TEST_NAME=monk-qa-vdb-<unixtime> \
//     monk entity test --record --run 'on DigitalOcean' src/digitalocean-vector-database
//
// Recorded 2026-12-16 with the owner tag on create (first recorded 2026-12-03: the database was active 35 seconds after the create
// and gone about 10 seconds after the delete). Replaced by hand: the team
// UUID (owner_uuid) with zeros and the account's owner_id with 0; the
// recorder put "redacted-1" for the admin API token itself. Neither the
// DigitalOcean token nor the API token is in the recording. The run of
// readiness checks is cut down to its first and last two.
import { test, expect, Test } from "monk/test";
import { VectorDatabase } from "../vector-database.ts";

const API = "https://api.digitalocean.com/v2";
const RECORDED = "a vector database goes through its lifecycle on DigitalOcean";

/** Points t at DigitalOcean, or at the recording of from. */
function digitalocean(t: Test, from?: string) {
    t.recorded(API, from ? { from } : undefined);
    t.provider("digitalocean", { token: t.env("DIGITALOCEAN_TOKEN", "test-token", { secret: true }) });
}

/**
 * Waits for a resource that takes minutes to be ready: live, waitReady
 * checks without waiting the entity's period between checks, so it is run
 * again, up to rounds times, while the answer is "not ready".
 */
function waitLong(o: { waitReady(attempts?: number): void }, rounds: number) {
    for (let i = 1; ; i++) {
        try {
            o.waitReady(90);
            return;
        } catch (e) {
            if (i >= rounds || !/not ready/.test(String(e))) throw e;
        }
    }
}

/** Like waitLong, for deleting. */
function waitLongDeleted(o: { waitDeleted(attempts?: number): void }, rounds: number) {
    for (let i = 1; ; i++) {
        try {
            o.waitDeleted(90);
            return;
        } catch (e) {
            if (i >= rounds || !/not deleted yet/.test(String(e))) throw e;
        }
    }
}

test(RECORDED, (t) => {
    digitalocean(t);
    const name = t.env("DO_TEST_NAME", "monk-qa-vdb");
    const def: any = {
        name,
        region: "tor1",
        size: "small",
        tags: ["monk-qa"],
        api_token_secret_ref: `${name}-token`,
        "permitted-secrets": { [`${name}-token`]: true },
    };
    const v = t.entity(VectorDatabase, def);
    v.create();
    expect(v.state.existing ?? undefined).toBe(undefined);
    waitLong(v, 200);
    expect(v.state.status).toBe("active");
    expect(v.state.api_token_secret).toBe(`${name}-token`);
    expect(String(v.state.http_endpoint)).toContain("https://");
    v.redefine({ ...v.definition, tags: ["monk-qa", "monk-qa-changed"] });
    v.update();
    expect(v.output.join("\n")).toContain("Set the tags");
    v.do("get");
    expect(v.output.join("\n")).toContain("monk-qa-changed");
    v.do("credentials");
    v.do("backups");
    v.do("plans");
    expect(v.output.join("\n")).toContain("small");
    waitLongDeleted(v, 200);
    expect(v.state.id ?? undefined).toBe(undefined);
}, { explore: false }); // a replay answers every look the way it was recorded, so it can't show what a lost request did; faults are explored on the fake API in vector-database.test.ts
