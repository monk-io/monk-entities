// Recorded tests for the digitalocean-domains entities, run by
// `monk entity test src/digitalocean-domains`.
//
// "a domain and a record go through their lifecycle" is a recording of a
// live run against DigitalOcean. It adds a domain no one else has in
// DigitalOcean (it needn't be registered), a record in it, and deletes
// both. To record it again:
//
//   DIGITALOCEAN_TOKEN=... DO_TEST_DOMAIN=monk-entities-test-<something>.com \
//     monk entity test --record --run lifecycle src/digitalocean-domains
//
// The token is never written to the recording. The other tests replay that
// recording, changed by handlers to cover what DigitalOcean does when
// things go wrong.
import { test, expect, json, Test } from "monk/test";
import { Domain } from "../domain.ts";
import { DnsRecord } from "../dns-record.ts";

const API = "https://api.digitalocean.com/v2";
const RECORDED = "a domain and a record go through their lifecycle";

/** Points t at DigitalOcean, or at the recording of from. */
function digitalocean(t: Test, from?: string) {
    const api = t.recorded(API, from ? { from } : undefined);
    t.provider("digitalocean", { token: t.env("DIGITALOCEAN_TOKEN", "test-token", { secret: true }) });
    return api;
}

/** The domain and the record the recorded test makes. */
function entities(t: Test, adopt?: boolean) {
    const name = t.env("DO_TEST_DOMAIN", "monk-entities-test.com");
    const d = t.entity(Domain, { name, ip_address: "203.0.113.1", ...(adopt ? { adopt } : {}) });
    const r = t.entity(DnsRecord, { domain: name, record_type: "A", name: "www", data: "203.0.113.10", ttl: 300 });
    return { d, r, name };
}

test(RECORDED, (t) => {
    digitalocean(t);
    const { d, r, name } = entities(t);

    d.create();
    expect(d.state.existing ?? undefined).toBe(undefined);
    expect(d.state.name).toBe(name);
    d.waitReady();
    d.do("records");

    r.create();
    expect(r.state.existing ?? undefined).toBe(undefined);
    expect(r.state.fqdn).toBe(`www.${name}`);
    r.waitReady();
    r.redefine({ ...r.definition, data: "203.0.113.11", ttl: 600 });
    r.update();
    expect(r.state.data).toBe("203.0.113.11");
    expect(r.state.ttl).toBe(600);

    r.waitDeleted();
    d.waitDeleted();
}, { explore: false }); // a replay answers every look the way it was recorded, so it can't show what a lost request did; faults are explored on the fake API in domains.test.ts

test("a domain that already exists is adopted with adopt: true, and left in place", (t) => {
    digitalocean(t, RECORDED);
    const { d, name } = entities(t, true);
    t.http.use(`GET ${API}/domains/:name`, () =>
        json(200, { domain: { name, ttl: 1800, zone_file: "" } }));
    d.create();
    expect(d.state.existing).toBe(true);
    d.waitDeleted();
    expect(t.http.requests().filter((x) => x.startsWith("POST") || x.startsWith("DELETE"))).toEqual([]);
}, { explore: false }); // a replay of the recording; faults are explored on the fake API in domains.test.ts

test("deleting a domain that is already gone succeeds", (t) => {
    const api = digitalocean(t, RECORDED);
    const { d } = entities(t);
    d.create();
    api.fault("DELETE /domains/:name", 404, { body: { id: "not_found", message: "The resource you were accessing could not be found." } });
    d.delete();
    expect(d.output.join("\n")).toContain("already deleted");
}, { explore: false }); // a replay of the recording; faults are explored on the fake API in domains.test.ts

test("a rate limited create is waited out", (t) => {
    const api = digitalocean(t, RECORDED);
    const { d } = entities(t);
    api.fault("POST /domains", 429, { times: 2, body: { id: "too_many_requests", message: "API Rate limit exceeded." } });
    d.create();
    expect(d.state.existing ?? undefined).toBe(undefined);
    if (!t.exploring) expect(t.clock.elapsed).toBeGreaterThan(0);
}, { explore: false }); // a replay of the recording; faults are explored on the fake API in domains.test.ts
