// Tests for digitalocean-monitoring/digital-ocean-monitoring, against the
// fake Monitoring API in fake-do-monitoring.ts.
import { test, expect, Test } from "monk/test";
import { adoptionContract } from "../../monkec/test/adoption.ts";
import { DigitalOceanMonitoring, DigitalOceanMonitoringDefinition } from "../digital-ocean-monitoring.ts";
import { monitoring, addPolicy } from "./fake-do-monitoring.ts";

const HOOK = "https://hooks.slack.com/services/T000/B000/fake-webhook";

function fake(t: Test) {
    t.provider("digitalocean", { token: "test-token" });
    return t.use(monitoring);
}

function alert(t: Test, extra: Partial<DigitalOceanMonitoringDefinition> = {}) {
    return t.entity(DigitalOceanMonitoring, {
        name: "web-cpu-high",
        metric_type: "v1/insights/droplet/cpu",
        compare: "GreaterThan",
        value: 80,
        window: "10m",
        tags: ["web"],
        emails: ["ops@example.com"],
        ...extra,
        "permitted-secrets": { "ops-slack-hook": true },
    } as any);
}

test("an alert policy goes through its lifecycle", (t) => {
    const api = fake(t);
    const a = alert(t);
    a.create();
    const p = api.state.policies.get(a.state.uuid!)!;
    expect(p.description).toBe("Alert policy for web-cpu-high");
    expect(p.alerts.email).toEqual(["ops@example.com"]);
    expect(a.state.existing ?? undefined).toBe(undefined);
    a.waitReady();
    a.redefine({ ...a.definition, value: 90, enabled: false });
    a.update();
    expect(p.value).toBe(90);
    expect(p.enabled).toBe(false);
    a.delete();
    expect(api.state.policies.size).toBe(0);
});

test("without emails it notifies the account's verified email, and prints nothing of the account", (t) => {
    const api = fake(t);
    const a = alert(t, { emails: undefined });
    a.create();
    expect(api.state.policies.get(a.state.uuid!)!.alerts.email).toEqual(["owner@example.com"]);
    expect(a.output.join("\n").includes("acct-1")).toBe(false);
});

test("an unverified account email fails clearly", (t) => {
    const api = fake(t);
    api.state.account.email_verified = false;
    expect(() => alert(t, { emails: undefined }).create()).toThrow(/not verified; set emails/);
    expect(api.state.policies.size).toBe(0);
});

test("a Slack webhook comes from its secret and is never in state or output", (t) => {
    const api = fake(t);
    t.secret("ops-slack-hook", HOOK);
    const a = alert(t, { slack_channels: [{ channel: "#ops", url_secret_ref: "ops-slack-hook" }] });
    a.create();
    expect(api.state.policies.get(a.state.uuid!)!.alerts.slack).toEqual([{ channel: "#ops", url: HOOK }]);
    a.do("get-alert-policy");
    const out = a.output.join("\n") + JSON.stringify(a.state);
    expect(out.includes(HOOK)).toBe(false);
    expect(out).toContain("(hidden)");
});

test("a policy someone else made is refused without adopt: true", (t) => {
    const api = fake(t);
    const other = addPolicy(api.state, { description: "Alert policy for web-cpu-high", type: "v1/insights/droplet/cpu", alerts: { email: ["oncall@example.com"], slack: [] } });
    const a = alert(t);
    expect(() => a.create()).toThrow(/adopt: true/);
    expect(a.state.uuid ?? undefined).toBe(undefined);
    expect([...api.state.policies.keys()]).toEqual([other.uuid]);
    expect(t.http.requests().some((r) => !r.startsWith("GET"))).toBe(false);
}, { explore: false }); // makes no writes; the lookup is explored in the adopt: true test

test("a policy that existed before is used with adopt: true, never changed, and left in place", (t) => {
    const api = fake(t);
    const other = addPolicy(api.state, { description: "Alert policy for web-cpu-high", type: "v1/insights/droplet/cpu", alerts: { email: ["oncall@example.com"], slack: [] } });
    const a = alert(t, { adopt: true });
    a.create();
    expect(a.state.uuid).toBe(other.uuid);
    expect(a.state.existing).toBe(true);
    // Its targets are its owner's: they are not changed.
    expect(other.alerts.email).toEqual(["oncall@example.com"]);
    a.redefine({ ...a.definition, value: 50 });
    a.update();
    expect(other.value).toBe(80);
    a.delete();
    expect(api.state.policies.has(other.uuid)).toBe(true);
    expect(a.state.existing ?? undefined).toBe(undefined);
});

test("a policy with the same description but another metric is someone else's", (t) => {
    const api = fake(t);
    const other = addPolicy(api.state, { description: "Alert policy for web-cpu-high", type: "v1/insights/droplet/load_5" });
    const a = alert(t);
    a.create();
    expect(a.state.uuid).not.toBe(other.uuid);
    a.delete();
    expect([...api.state.policies.keys()]).toEqual([other.uuid]);
});

test("a lost create makes the policy once", (t) => {
    const api = fake(t);
    api.fault("POST /monitoring/alerts", "lost", { times: 1 });
    const a = alert(t);
    a.create();
    expect(api.state.policies.size).toBe(1);
    expect(a.state.existing ?? undefined).toBe(undefined);
});

test("a lost create the listings miss for a while is the entity's own, and deleted with it", (t) => {
    const api = fake(t);
    api.fault("POST /monitoring/alerts", "lost", { times: 1 });
    // The first listing (the look for a policy that existed) answers; the
    // looks after the lost create fail.
    api.fault("GET /monitoring/alerts", 500, { times: 30, after: 1 });
    const a = alert(t);
    a.create(); // doesn't throw: a throwing step keeps no state
    expect(a.state.uuid).toBe(undefined);
    expect(a.state.create_sent ?? undefined).toBeDefined();
    a.waitReady();
    expect(api.state.policies.size).toBe(1);
    expect(a.state.uuid).toBe([...api.state.policies.keys()][0]);
    expect(a.state.existing ?? undefined).toBe(undefined);
    a.waitDeleted();
    expect(api.state.policies.size).toBe(0);
}, { explore: false }); // the test makes its own faults

test("a Slack webhook secret that is set but empty fails clearly, naming the secret", (t) => {
    const api = fake(t);
    t.secret("ops-slack-hook", "");
    const a = alert(t, { slack_channels: [{ channel: "#ops", url_secret_ref: "ops-slack-hook" }] });
    expect(() => a.create()).toThrow(/Secret ops-slack-hook \(Slack webhook URL of #ops\) is missing or empty/);
    expect(api.state.policies.size).toBe(0);
}, { explore: false }); // fails before any change

test("the removed test mode fails clearly", (t) => {
    const api = fake(t);
    expect(() => alert(t, { create_when_missing: false }).create()).toThrow(/create_when_missing: false is gone/);
    expect(api.state.policies.size).toBe(0);
});

test("a policy with no entities or tags is made, as DigitalOcean and the older version allow, with a note", (t) => {
    const api = fake(t);
    const a = alert(t, { name: "b", tags: undefined });
    a.create();
    expect(api.state.policies.size).toBe(1);
    expect(a.output.join("\n")).toContain("names no entities or tags");
    a.delete();
    expect(api.state.policies.size).toBe(0);
}, { explore: false }); // the lifecycle test explores the same requests

test("a policy deleted outside is made again on update", (t) => {
    const api = fake(t);
    const a = alert(t);
    a.create();
    api.state.policies.clear();
    a.redefine({ ...a.definition, value: 95 });
    a.update();
    expect(api.state.policies.size).toBe(1);
    expect([...api.state.policies.values()][0].value).toBe(95);
});

test("metrics are read with UNIX times, by the new action and the old names", (t) => {
    const api = fake(t);
    const a = alert(t);
    // The last read of a metric: a retried read is read again.
    const last = (path: string) => api.state.queries.filter((x: any) => x.path === path).pop()!;
    a.do("metrics", { metric: "droplet/cpu", droplet_id: "123", minutes: "30" });
    expect(a.output.join("\n")).toContain("latest 20, avg 20.00, min 10, max 30");
    const q = last("droplet/cpu").query;
    expect(q.host_id).toBe("123");
    expect(Number(q.end) - Number(q.start)).toBe(1800);

    a.do("get-droplet-bandwidth-outbound", { droplet_id: "123", start_time: "2026-12-01T00:00:00Z", end_time: "2026-12-01T01:00:00Z" });
    const b = last("droplet/bandwidth");
    expect(b.path).toBe("droplet/bandwidth");
    expect(b.query.interface).toBe("public");
    expect(b.query.direction).toBe("outbound");
    expect(b.query.start).toBe(String(Date.parse("2026-12-01T00:00:00Z") / 1000));

    a.do("get-app-cpu-percentage", { app_id: "app-1" });
    expect(last("apps/cpu_percentage").query.app_id).toBe("app-1");
});

test("a metric without its parameters, or an unknown one, fails clearly", (t) => {
    fake(t);
    const a = alert(t);
    expect(() => a.do("metrics", { metric: "droplet/cpu" })).toThrow(/needs --host_id/);
    expect(() => a.do("metrics", { metric: "databases/cpu" })).toThrow(/Usage.*no metric databases\/cpu/);
    a.do("list-metrics");
    expect(a.output.join("\n")).toContain("database/mysql/schema_latency");
});

test("a MySQL metric's own metric parameter is given as --query_metric", (t) => {
    const api = fake(t);
    const a = alert(t);
    a.do("metrics", { metric: "database/mysql/load", db_id: "db-1", query_metric: "load1", aggregate: "avg" });
    const q = api.state.queries.filter((x: any) => x.path === "database/mysql/load").pop()!.query;
    expect(q.metric).toBe("load1");
    expect(q.db_id).toBe("db-1");
    expect(() => a.do("metrics", { metric: "database/mysql/op_rates", db_id: "db-1" })).toThrow(/needs --query_metric/);
    a.do("list-metrics");
    expect(a.output.join("\n")).toContain("database/mysql/op_rates\t--db_id --query_metric");
});

test("a list longer than 100 pages fails rather than being cut short", (t) => {
    const api = fake(t);
    // Every page has one policy that isn't ours and a next link; a list cut
    // short could miss a policy that is, and make it twice.
    const page = { policies: [{ uuid: "other", description: "someone else's", type: "v1/insights/droplet/cpu" }], links: { pages: { next: "more" } } };
    api.fault("GET /monitoring/alerts", 200, { times: 1000, body: page });
    expect(() => alert(t).create()).toThrow(/more than 100 pages/);
    expect(api.state.policies.size).toBe(0);
}, { explore: false }); // injects its own answers

test("the readiness check keeps state as it reads the policy, so what an older version kept is cleared", (t) => {
    // State can't be seeded here, so older versions' slack_channels (Slack
    // webhook URLs, cleared by remember) can't be: this checks that the
    // read goes through remember, by a change made outside.
    const api = fake(t);
    const a = alert(t);
    a.create();
    api.state.policies.get(a.state.uuid!)!.enabled = false;
    a.checkReadiness();
    expect(a.state.enabled).toBe(false);
}, { explore: false }); // one read; its faults are covered by the lifecycle test

test("a policy an older version made (state holds it, no existing) stays the entity's own", (t) => {
    // State can't be seeded, so the older version's instance is this one
    // after its policy is in state: create runs again (as after a lost
    // step) and finds the policy by its description, as someone else's
    // would be, and keeps it as its own.
    const api = fake(t);
    const a = alert(t);
    a.create();
    const uuid = a.state.uuid;
    a.create();
    expect(a.state.uuid).toBe(uuid);
    expect(a.state.existing ?? undefined).toBe(undefined);
    expect(api.state.policies.size).toBe(1);
    a.delete();
    expect(api.state.policies.size).toBe(0);
}, { explore: false }); // checks ownership; the requests are explored in the lifecycle test

let contractApi: any;
adoptionContract("an alert policy", {
    entity: DigitalOceanMonitoring,
    definition: {
        name: "web-cpu-high", metric_type: "v1/insights/droplet/cpu", compare: "GreaterThan", value: 80, window: "10m",
        tags: ["web"], emails: ["ops@example.com"],
    } as DigitalOceanMonitoringDefinition,
    setup: (t) => {
        contractApi = fake(t);
    },
    foreign: (_t) => {
        addPolicy(contractApi.state, { description: "Alert policy for web-cpu-high", type: "v1/insights/droplet/cpu" });
    },
    exists: (_t) => [...contractApi.state.policies.values()].some((p: any) => p.description === "Alert policy for web-cpu-high"),
    writes: (t) => t.http.requests().filter((r) => !r.startsWith("GET")).length,
    loseCreate: (_t) => contractApi.fault("POST /monitoring/alerts", "lost", { times: 1 }),
});
