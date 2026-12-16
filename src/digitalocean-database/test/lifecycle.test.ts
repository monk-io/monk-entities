// Recorded tests for digitalocean-database, run by
// `monk entity test src/digitalocean-database`.
//
// "a cluster goes through its lifecycle on DigitalOcean" is a recording of
// a live run: it makes the smallest PostgreSQL cluster, waits for it to come
// online, adds and drops a database in it, reads its backups and costs,
// changes its tags, and deletes it. It takes about ten minutes. To record it
// again:
//
//   DIGITALOCEAN_TOKEN=... DO_TEST_NAME=monk-qa-<something> \
//     monk entity test --record --run 'on DigitalOcean' src/digitalocean-database
//
// Recorded again 2026-12-16 with the owner tag on create. The token is
// never written to the recording; the password in the
// connection URIs and the account's ids are replaced in it by hand (the
// recorder masks the password field, not a password inside a URI), and
// a long run of readiness checks is cut down to its first and last two.
import { test, expect, Test } from "monk/test";
import { Database } from "../database.ts";

const API = "https://api.digitalocean.com/v2";
const RECORDED = "a cluster goes through its lifecycle on DigitalOcean";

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

test(RECORDED, (t) => {
    digitalocean(t);
    const name = t.env("DO_TEST_NAME", "monk-qa-db");
    const d = t.entity(Database, {
        name,
        engine: "pg",
        num_nodes: 1,
        region: "fra1",
        size: "db-s-1vcpu-1gb",
        tags: ["monk-qa"],
        "permitted-secrets": { [`${name}-password`]: true, [`${name}-uri`]: true },
        password_secret_ref: `${name}-password`,
        uri_secret_ref: `${name}-uri`,
    } as any);
    d.create();
    expect(d.state.existing ?? undefined).toBe(undefined);
    waitLong(d, 30); // a new cluster takes 5-10 minutes
    expect(d.state.password_secret).toBe(`${name}-password`);
    d.do("create-database", { db_name: "orders" });
    d.do("list-databases");
    expect(d.output.join("\n")).toContain("orders");
    d.do("delete-database", { db_name: "orders" });
    d.do("get-connection-info");
    d.do("get-backup-info");
    d.do("list-backups");
    d.do("get-cost-estimate");
    d.do("costs");
    d.redefine({ ...d.definition, tags: ["monk-qa", "changed"] });
    d.update();
    d.waitDeleted();
    expect(d.state.id ?? undefined).toBe(undefined);
}, { explore: false }); // a replay answers every look the way it was recorded, so it can't show what a lost request did; faults are explored on the fake API in database.test.ts
