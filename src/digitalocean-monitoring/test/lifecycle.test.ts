// Recorded tests for digitalocean-monitoring, run by
// `monk entity test src/digitalocean-monitoring`.
//
// "an alert policy goes through its lifecycle on DigitalOcean" is a
// recording of a live run: it makes an alert policy that watches a droplet
// tag no droplet has, changes it, and deletes it. To record it again:
//
//   DIGITALOCEAN_TOKEN=... DO_TEST_NAME=monk-qa-<something> \
//     monk entity test --record --run lifecycle src/digitalocean-monitoring
//
// "the MySQL metrics are read on DigitalOcean" reads every MySQL metric of
// a cluster made beforehand (DO_TEST_MYSQL_ID, a small MySQL 8 cluster that
// has run for a few minutes) over the half hour before DO_TEST_METRICS_END
// (UNIX seconds, e.g. now), with the parameters DigitalOcean's reference
// gives. It makes nothing.
//
// The token is never written to the recording, and the account's email
// is redacted by it; the account's name and ids are replaced by hand.
import { test, expect, Test } from "monk/test";
import { DigitalOceanMonitoring } from "../digital-ocean-monitoring.ts";

const API = "https://api.digitalocean.com/v2";
const RECORDED = "an alert policy goes through its lifecycle on DigitalOcean";

/** Points t at DigitalOcean, or at the recording of from. */
function digitalocean(t: Test, from?: string) {
    const api = t.recorded(API, from ? { from } : undefined);
    t.provider("digitalocean", { token: t.env("DIGITALOCEAN_TOKEN", "test-token", { secret: true }) });
    return api;
}

function policy(t: Test) {
    const name = t.env("DO_TEST_NAME", "monk-qa-alert");
    return t.entity(DigitalOceanMonitoring, {
        name,
        metric_type: "v1/insights/droplet/cpu",
        compare: "GreaterThan",
        value: 80,
        window: "10m",
        tags: [`${name}-no-droplet`],
    });
}

test(RECORDED, (t) => {
    digitalocean(t);
    const a = policy(t);
    a.create();
    expect(a.state.uuid ?? undefined).toBeDefined();
    expect(a.state.existing ?? undefined).toBe(undefined);
    a.waitReady();
    a.redefine({ ...a.definition, value: 90, enabled: false });
    a.update();
    a.do("get-alert-policy");
    const out = a.output.join("\n");
    expect(out).toContain("90");
    a.waitDeleted();
    expect(a.state.uuid ?? undefined).toBe(undefined);
}, { explore: false }); // a replay answers every look the way it was recorded, so it can't show what a lost request did; faults are explored on the fake API in monitoring.test.ts

test("the MySQL metrics are read on DigitalOcean", (t) => {
    digitalocean(t);
    const db = t.env("DO_TEST_MYSQL_ID", "00000000-0000-4000-8000-000000000001");
    // A fixed half hour, so a replay asks for what was recorded.
    const end = Number(t.env("DO_TEST_METRICS_END", "1796320634"));
    const a = policy(t);
    const read = (metric: string, extra: Record<string, string> = {}) => {
        a.do("metrics", { metric, db_id: db, start: String(end - 1800), end: String(end), ...extra });
        expect(a.output.join("\n")).not.toContain("failed");
    };
    for (const m of ["cpu_usage", "memory_usage", "disk_usage"]) read(`database/mysql/${m}`, { aggregate: "avg" });
    read("database/mysql/load", { query_metric: "load1", aggregate: "avg" });
    for (const m of ["threads_connected", "threads_created_rate", "threads_active", "index_vs_sequential_reads"]) read(`database/mysql/${m}`);
    read("database/mysql/op_rates", { query_metric: "select" });
    read("database/mysql/schema_throughput", { schema: "defaultdb", query_metric: "insert" });
    read("database/mysql/schema_latency", { schema: "defaultdb", query_metric: "insert" });
}, { explore: false }); // only reads; faults on metric reads are explored on the fake API in monitoring.test.ts
