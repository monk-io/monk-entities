// Tests for the digitalocean-domains entities, run by
// `monk entity test src/digitalocean-domains`, against the fake DNS API in
// fake-do-dns.ts. lifecycle.test.ts replays a live run against DigitalOcean.
import { test, expect, json, Test } from "monk/test";
import { Domain, DomainDefinition } from "../domain.ts";
import { DnsRecord, DnsRecordDefinition } from "../dns-record.ts";
import { dns, addDomain, addRecord } from "./fake-do-dns.ts";
import { adoptionContract } from "../../monkec/test/adoption.ts";

const NAME = "monk-entities-test.com";

function fake(t: Test) {
    t.provider("digitalocean", { token: "test-token" });
    return t.use(dns);
}

function domain(t: Test, extra: Partial<DomainDefinition> = {}) {
    return t.entity(Domain, { name: NAME, ...extra });
}

function record(t: Test, extra: Partial<DnsRecordDefinition> = {}) {
    return t.entity(DnsRecord, { domain: NAME, record_type: "A", name: "www", data: "203.0.113.10", ttl: 300, ...extra });
}

/** The records of the domain in the fake that aren't SOA or NS. */
function own(api: { state: any }): any[] {
    return (api.state.records.get(NAME) ?? []).filter((r: any) => r.type !== "SOA" && r.type !== "NS");
}

// --- domain ---

test("a domain goes through its lifecycle", (t) => {
    const api = fake(t);
    const d = domain(t, { ip_address: "203.0.113.1", ttl: 600 });
    d.create();
    expect(d.state.existing ?? undefined).toBe(undefined);
    expect(d.state.name).toBe(NAME);
    d.waitReady();
    expect(own(api).map((r) => `${r.type} ${r.name} ${r.data}`)).toEqual(["A @ 203.0.113.1"]);

    d.do("info");
    expect(d.output.join("\n")).toContain(`Domain: ${NAME}`);
    d.do("add-a-record", { name: "www", ip: "203.0.113.2" });
    d.do("add-cname-record", { name: "app", target: `www.${NAME}.` });
    d.do("records");
    expect(d.output.join("\n")).toContain("CNAME app");
    d.do("list-all-domains");
    expect(d.output.join("\n")).toContain(NAME);
    expect(own(api).find((r) => r.name === "www")?.ttl).toBe(600);

    d.update();
    d.waitDeleted();
    expect(api.state.domains.has(NAME)).toBe(false);
});

test("a domain that already exists is refused without adopt: true", (t) => {
    const api = fake(t);
    addDomain(api.state, NAME);
    const d = domain(t, { ip_address: "203.0.113.1" });
    expect(() => d.create()).toThrow(/adopt: true/);
    expect(d.state.name ?? undefined).toBe(undefined);
    d.delete();
    expect(api.state.domains.has(NAME)).toBe(true);
    expect(t.http.requests().filter((r) => r.startsWith("POST") || r.startsWith("DELETE"))).toEqual([]);
});

test("a domain that already exists is adopted with adopt: true, and left in place", (t) => {
    const api = fake(t);
    addDomain(api.state, NAME);
    const d = domain(t, { ip_address: "203.0.113.1", adopt: true });
    d.create();
    expect(d.state.existing).toBe(true);
    d.waitReady();
    d.waitDeleted();
    expect(api.state.domains.has(NAME)).toBe(true);
    expect(own(api)).toEqual([]);
    expect(t.http.requests().filter((r) => r.startsWith("POST") || r.startsWith("DELETE"))).toEqual([]);
}, { explore: false }); // adoption makes no writes; faults on its reads are covered by the lifecycle test

test("a domain's name can't change; a changed ip_address is said, not applied", (t) => {
    const api = fake(t);
    const d = domain(t, { ip_address: "203.0.113.1" });
    d.create();
    d.redefine({ ...d.definition, ip_address: "203.0.113.9" });
    d.update();
    expect(d.output.join("\n")).toMatch(/ip_address changed \(it was 203\.0\.113\.1\).*A record is not changed/);
    expect(own(api).map((r) => r.data)).toEqual(["203.0.113.1"]);
    d.redefine({ ...d.definition, ip_address: "203.0.113.1", name: "other-test.com" });
    expect(() => d.update()).toThrow(/the name can't change/);
    // The same name in capitals, or with a trailing dot, is the same domain.
    d.redefine({ ...d.definition, name: NAME.toUpperCase() + "." });
    d.update();
    d.redefine({ ...d.definition, name: NAME });
    d.update();
    expect(own(api).map((r) => r.data)).toEqual(["203.0.113.1"]);
}, { explore: false }); // its writes are those of the lifecycle test

test("deleting a domain that is already gone succeeds", (t) => {
    const api = fake(t);
    const d = domain(t);
    d.create();
    api.state.domains.delete(NAME);
    d.delete();
    expect(d.output.join("\n")).toContain("already deleted");
}, { explore: false }); // the 404 path; the delete's faults are covered by the lifecycle test

test("a domain is not ready while DigitalOcean doesn't have it", (t) => {
    const api = fake(t);
    const d = domain(t);
    d.create();
    api.state.domains.delete(NAME);
    expect(() => d.checkReadiness()).toThrow();
}, { explore: false }); // checks a 404 answer; faults would only replace it

test("a rate limited create is waited out", (t) => {
    const api = fake(t);
    api.fault("POST /domains", 429, { times: 2, body: { id: "too_many_requests", message: "API Rate limit exceeded." } });
    const d = domain(t);
    d.create();
    expect(d.state.existing ?? undefined).toBe(undefined);
    expect(api.state.domains.has(NAME)).toBe(true);
    if (!t.exploring) expect(t.clock.elapsed).toBeGreaterThan(0);
}, { explore: false }); // already injects a fault; the create's faults are covered by the lifecycle test

test("a create whose response is lost makes the domain once, and owns it", (t) => {
    const api = fake(t);
    api.fault("POST /domains", "lost", { times: 1 });
    const d = domain(t);
    d.create();
    expect(d.state.existing ?? undefined).toBe(undefined);
    expect(t.http.requests().filter((r) => r.startsWith("POST"))).toHaveLength(1);
    d.waitDeleted();
    expect(api.state.domains.has(NAME)).toBe(false);
}, { explore: false }); // already injects a fault; the create's faults are covered by the lifecycle test

test("a domain another account has fails the create clearly", (t) => {
    fake(t);
    t.http.use(`POST https://api.digitalocean.com/v2/domains`, () =>
        json(422, { id: "unprocessable_entity", message: "Name already in use" }));
    const d = domain(t);
    expect(() => d.create()).toThrow(/422 unprocessable_entity: Name already in use/);
}, { explore: false }); // expects the create to fail; nothing to recover

test("adding the same record twice adds it once", (t) => {
    const api = fake(t);
    const d = domain(t);
    d.create();
    d.do("add-a-record", { name: "www", ip: "203.0.113.2" });
    d.do("add-a-record", { name: "www", ip: "203.0.113.2" });
    expect(own(api)).toHaveLength(1);
    expect(d.output.join("\n")).toContain("already exists");
}, { explore: false }); // same requests as add-a-record in the lifecycle test

test("an action without its arguments fails", (t) => {
    fake(t);
    const d = domain(t);
    d.create();
    expect(() => d.do("add-a-record", { name: "www" })).toThrow(/Usage/);
}, { explore: false }); // fails before any request

// --- dns-record ---

test("a record goes through its lifecycle", (t) => {
    const api = fake(t);
    addDomain(api.state, NAME);
    const r = record(t);
    r.create();
    expect(r.state.existing ?? undefined).toBe(undefined);
    expect(r.state.fqdn).toBe(`www.${NAME}`);
    r.waitReady();
    r.do("info");
    expect(r.output.join("\n")).toContain(`A www.${NAME} -> 203.0.113.10`);

    r.redefine({ ...r.definition, data: "203.0.113.11", ttl: 600 });
    r.update();
    expect(r.state.data).toBe("203.0.113.11");
    expect(own(api).map((x) => `${x.type} ${x.name} ${x.data} ${x.ttl}`)).toEqual(["A www 203.0.113.11 600"]);

    r.waitDeleted();
    expect(own(api)).toEqual([]);
});

test("a record that already exists is refused without adopt: true", (t) => {
    const api = fake(t);
    addDomain(api.state, NAME);
    addRecord(api.state, NAME, { type: "A", name: "www", data: "203.0.113.10", ttl: 3600 });
    const r = record(t);
    expect(() => r.create()).toThrow(/adopt: true/);
    r.delete();
    expect(own(api).map((x) => `${x.name} ${x.ttl}`)).toEqual(["www 3600"]);
    expect(t.http.requests().filter((x) => !x.startsWith("GET"))).toEqual([]);
});

test("a record that already exists is adopted with adopt: true, not changed, and left in place", (t) => {
    const api = fake(t);
    addDomain(api.state, NAME);
    addRecord(api.state, NAME, { type: "A", name: "www", data: "203.0.113.10", ttl: 3600 });
    const r = record(t, { adopt: true });
    r.create();
    expect(r.state.existing).toBe(true);
    r.redefine({ ...r.definition, ttl: 60 });
    r.update();
    r.waitDeleted();
    expect(own(api).map((x) => `${x.name} ${x.ttl}`)).toEqual(["www 3600"]);
    expect(t.http.requests().filter((x) => !x.startsWith("GET"))).toEqual([]);
}, { explore: false }); // adoption makes no writes; faults on its reads are covered by the record lifecycle test

test("another record with the same name is not adopted", (t) => {
    const api = fake(t);
    addDomain(api.state, NAME);
    addRecord(api.state, NAME, { type: "A", name: "www", data: "198.51.100.7" });
    const r = record(t);
    r.create();
    expect(r.state.existing ?? undefined).toBe(undefined);
    expect(own(api)).toHaveLength(2);
}, { explore: false }); // same requests as the record lifecycle test's create

test("an MX or SRV record with another priority, port or weight is not adopted", (t) => {
    const api = fake(t);
    addDomain(api.state, NAME);
    addRecord(api.state, NAME, { type: "MX", name: "@", data: `mx.${NAME}.`, priority: 20 });
    addRecord(api.state, NAME, { type: "SRV", name: "_sip._tcp", data: `sip.${NAME}.`, priority: 10, port: 5060, weight: 5 });
    const mx = record(t, { record_type: "MX", name: "@", data: `mx.${NAME}.`, priority: 10 });
    mx.create();
    expect(mx.state.existing ?? undefined).toBe(undefined);
    const srv = record(t, { record_type: "SRV", name: "_sip._tcp", data: `sip.${NAME}.`, priority: 10, port: 5061, weight: 5 });
    srv.create();
    expect(srv.state.existing ?? undefined).toBe(undefined);
    expect(own(api).map((x) => `${x.type} ${x.priority} ${x.port}`).sort()).toEqual(["MX 10 null", "MX 20 null", "SRV 10 5060", "SRV 10 5061"]);
    // The same priority, port and weight is adopted.
    const same = record(t, { record_type: "SRV", name: "_sip._tcp", data: `sip.${NAME}.`, priority: 10, port: 5060, weight: 5, adopt: true });
    same.create();
    expect(same.state.existing).toBe(true);
}, { explore: false }); // checks matching only; same requests as the record lifecycle test

test("a CNAME is matched by its name, and its target compared without the final dot", (t) => {
    const api = fake(t);
    addDomain(api.state, NAME);
    addRecord(api.state, NAME, { type: "CNAME", name: "app", data: `WWW.${NAME}` });
    const r = record(t, { record_type: "CNAME", name: "app", data: `www.${NAME}.`, adopt: true });
    r.create();
    expect(r.state.existing).toBe(true);
}, { explore: false }); // checks matching only; same reads as the record lifecycle test

test("a CNAME that points elsewhere is not taken over", (t) => {
    const api = fake(t);
    addDomain(api.state, NAME);
    addRecord(api.state, NAME, { type: "CNAME", name: "app", data: `old.${NAME}` });
    const r = record(t, { record_type: "CNAME", name: "app", data: `new.${NAME}` });
    expect(() => r.create()).toThrow(/adopt: true/);
    // Nor with adopt: true: it isn't the record the definition asks for.
    const adopting = record(t, { record_type: "CNAME", name: "app", data: `new.${NAME}`, adopt: true });
    expect(() => adopting.create()).toThrow(/already exists and points at old\./);
    expect(api.state.records.get(NAME)!.filter((x: any) => x.type === "CNAME").map((x: any) => x.data)).toEqual([`old.${NAME}`]);
}, { explore: false }); // expects the create to fail; nothing to recover

test("deleting a record that is already gone succeeds", (t) => {
    const api = fake(t);
    addDomain(api.state, NAME);
    const r = record(t);
    r.create();
    api.state.records.set(NAME, []);
    expect(() => r.checkReadiness()).toThrow();
    r.delete();
    expect(r.output.join("\n")).toContain("already deleted");
}, { explore: false }); // the 404 path; the delete's faults are covered by the record lifecycle test

test("an update of a record deleted outside creates it again", (t) => {
    const api = fake(t);
    addDomain(api.state, NAME);
    const r = record(t);
    r.create();
    const oldId = r.state.id;
    api.state.records.set(NAME, api.state.records.get(NAME)!.filter((x: any) => x.id !== oldId));
    r.redefine({ ...r.definition, data: "203.0.113.12" });
    r.update();
    expect(r.state.id).not.toBe(oldId);
    expect(r.state.existing ?? undefined).toBe(undefined);
    expect(r.state.data).toBe("203.0.113.12");
    expect(own(api).map((x) => `${x.type} ${x.name} ${x.data}`)).toEqual(["A www 203.0.113.12"]);
    expect(r.output.join("\n")).toContain("creating it again");
});

test("changing a record's type is refused", (t) => {
    const api = fake(t);
    addDomain(api.state, NAME);
    const r = record(t);
    r.create();
    r.redefine({ ...r.definition, record_type: "AAAA", data: "2001:db8::1" });
    expect(() => r.update()).toThrow(/can't be changed/);
    expect(own(api).map((x) => x.type)).toEqual(["A"]);
}, { explore: false }); // fails before any write

test("a record in a domain DigitalOcean doesn't have fails clearly", (t) => {
    fake(t);
    const r = record(t);
    expect(() => r.create()).toThrow(/404/);
}, { explore: false }); // expects the create to fail; nothing to recover

// --- creates whose response is lost, and lookups that fail ---

test("a lost domain create whose lookups fail is found later as its own, and deleted", (t) => {
    const api = fake(t);
    api.fault("POST /domains", "lost", { times: 1 });
    api.fault("GET /domains/:domain", 500, { times: 3 * 6, after: 1 });
    const d = domain(t);
    d.create();
    expect(d.state.create_sent ?? undefined).toBeDefined();
    d.update();
    d.waitReady();
    expect(d.state.existing ?? undefined).toBe(undefined);
    expect(d.state.name).toBe(NAME);
    expect(t.http.requests().filter((r) => r.startsWith("POST"))).toHaveLength(1);
    d.waitDeleted();
    expect(api.state.domains.has(NAME)).toBe(false);
}, { explore: false }); // injects its own faults

test("a lost record create whose lookups fail is found later as its own, and deleted", (t) => {
    const api = fake(t);
    addDomain(api.state, NAME);
    api.fault("POST /domains/:domain/records", "lost", { times: 1 });
    api.fault("GET /domains/:domain/records", 500, { times: 3 * 6, after: 1 });
    const r = record(t);
    r.create();
    expect(r.state.create_sent ?? undefined).toBeDefined();
    r.update();
    r.waitReady();
    expect(r.state.existing ?? undefined).toBe(undefined);
    expect(own(api)).toHaveLength(1);
    r.waitDeleted();
    expect(own(api)).toEqual([]);
}, { explore: false }); // injects its own faults

test("a record whose create is still pending is looked for and deleted on delete", (t) => {
    const api = fake(t);
    addDomain(api.state, NAME);
    api.fault("POST /domains/:domain/records", "lost", { times: 1 });
    api.fault("GET /domains/:domain/records", 500, { times: 3 * 6, after: 1 });
    const r = record(t);
    r.create();
    expect(r.state.create_sent ?? undefined).toBeDefined();
    r.waitDeleted();
    expect(own(api)).toEqual([]);
}, { explore: false }); // injects its own faults

test("a lost create of an AAAA record written in upper case makes it once", (t) => {
    const api = fake(t);
    addDomain(api.state, NAME);
    api.fault("POST /domains/:domain/records", "lost", { times: 1 });
    const r = record(t, { record_type: "AAAA", name: "v6", data: "2001:DB8::1" });
    r.create();
    r.waitReady();
    expect(own(api).map((x) => `${x.type} ${x.name} ${x.data}`)).toEqual(["AAAA v6 2001:db8::1"]);
    r.waitDeleted();
    expect(own(api)).toEqual([]);
}, { explore: false }); // injects its own fault

// --- adoption ---

/** The requests that change something (creates, updates, deletes). */
function writes(t: Test): number {
    return t.http.requests().filter((x) => /^(POST|PUT|PATCH|DELETE) /.test(x)).length;
}

let contractApi: any;
adoptionContract("a domain", {
    entity: Domain,
    definition: { name: NAME, ip_address: "203.0.113.1" } as DomainDefinition,
    setup: (t) => { contractApi = fake(t); },
    foreign: (_t) => { addDomain(contractApi.state, NAME); },
    exists: (_t) => contractApi.state.domains.has(NAME),
    writes: (t) => writes(t),
    loseCreate: (_t) => contractApi.fault("POST /domains", "lost", { times: 1 }),
});

adoptionContract("a DNS record", {
    entity: DnsRecord,
    definition: { domain: NAME, record_type: "A", name: "www", data: "203.0.113.10", ttl: 300 } as DnsRecordDefinition,
    setup: (t) => { contractApi = fake(t); addDomain(contractApi.state, NAME); },
    foreign: (_t) => { addRecord(contractApi.state, NAME, { type: "A", name: "www", data: "203.0.113.10", ttl: 3600 }); },
    exists: (_t) => own(contractApi).some((r: any) => r.type === "A" && r.name === "www" && r.data === "203.0.113.10"),
    writes: (t) => writes(t),
    loseCreate: (_t) => contractApi.fault("POST /domains/:domain/records", "lost", { times: 1 }),
});
