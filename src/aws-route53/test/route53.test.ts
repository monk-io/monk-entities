// Tests for the aws-route53 entities, run by `monk entity test
// src/aws-route53`, against the fake Route 53 API in fake-route53.ts.
import { test, expect, Test, json, text } from "monk/test";
import { adoptionContract } from "../../monkec/test/adoption.ts";
import { HostedZone } from "../hosted-zone.ts";
import { Record as DnsRecord, RecordDefinition } from "../record.ts";
import { HealthCheck, HealthCheckDefinition } from "../health-check.ts";
import { route53, R53, recordLines } from "./fake-route53.ts";

const PRICING = "https://api.pricing.us-east-1.amazonaws.com";
const MONITORING = "https://monitoring.us-east-1.amazonaws.com";

function aws(t: Test) {
    t.provider("aws", { Access: "AKIAEXAMPLE", Secret: "secret" });
}

/** A Price List answer with one product priced in bands. */
function priceList(bands: [number, number | "Inf", string][]): unknown {
    const dims: Record<string, unknown> = {};
    bands.forEach(([begin, end, usd], i) => {
        dims[`D${i}`] = { beginRange: String(begin), endRange: String(end), pricePerUnit: { USD: usd }, unit: "Mo" };
    });
    return { PriceList: [JSON.stringify({ terms: { OnDemand: { T: { priceDimensions: dims } } } })] };
}

/** Answers Price List requests with today's Route 53 prices. */
function prices(t: Test) {
    const byUsage: { [k: string]: unknown } = {
        "HostedZone": priceList([[0, 25, "0.5000000000"], [25, "Inf", "0.1000000000"]]),
        "DNS-Queries": priceList([[0, 1000000000, "0.0000004000"], [1000000000, "Inf", "0.0000002000"]]),
        "Health-Check-AWS": priceList([[0, 50, "0.0000000000"], [50, "Inf", "0.5000000000"]]),
        "Health-Check-Non-AWS": priceList([[0, "Inf", "0.7500000000"]]),
        "Health-Check-Option-AWS": priceList([[0, "Inf", "1.0000000000"]]),
        "Health-Check-Option-Non-AWS": priceList([[0, "Inf", "2.0000000000"]]),
    };
    t.http.handle(`POST ${PRICING}/`, (req) => {
        const usage = req.json().Filters[0].Value;
        return json(200, byUsage[usage] ?? { PriceList: [] });
    });
}

function queries(t: Test, sums: number[]) {
    t.http.handle(`POST ${MONITORING}/`, () => text(200,
        `<GetMetricStatisticsResponse><GetMetricStatisticsResult><Datapoints>${sums.map((n) => `<member><Sum>${n}</Sum></member>`).join("")}</Datapoints></GetMetricStatisticsResult></GetMetricStatisticsResponse>`));
}

/** Keeps the bodies of the requests on route, as they are sent. */
function bodies(t: Test, route: string): string[] {
    const out: string[] = [];
    t.http.use(route, (req, next) => {
        out.push(req.body);
        return next();
    });
    return out;
}

function lastJson(lines: string[]): any {
    return JSON.parse(lines[lines.length - 1]);
}

test("a hosted zone is created, waits for INSYNC, is updated, and is deleted with its records", (t) => {
    aws(t);
    const api = t.use(route53);
    const z = t.entity(HostedZone, { region: "us-east-1", zone_name: "shop.example", zone_comment: "shop", tags: { team: "web", "app/name": "shop" } });
    z.create();
    expect(z.state.existing).toBe(false);
    expect(z.state.zone_name).toBe("shop.example.");
    expect(z.state.name_servers?.length).toBe(4);
    const id = z.state.zone_id as string;
    const zone = api.state.zones.get(id)!;
    expect(zone.comment).toBe("shop");
    expect(zone.tags).toEqual({ team: "web", "app/name": "shop" });
    if (!t.exploring) expect(() => z.checkReadiness()).toThrow();
    z.waitReady();

    z.redefine({ region: "us-east-1", zone_name: "shop.example", zone_comment: "shop, updated", tags: { team: "platform" } });
    z.update();
    expect(api.state.zones.get(id)!.comment).toBe("shop, updated");
    expect(api.state.zones.get(id)!.tags).toEqual({ team: "platform" });

    const r = t.entity(DnsRecord, { zone_id: id, record_name: "www.shop.example", record_type: "A", record_values: ["192.0.2.1"] });
    r.create();
    z.do("list-records");
    expect(z.output.join("\n")).toContain("www.shop.example. A TTL=300 192.0.2.1");
    z.do("get-zone-info");
    expect(z.output.join("\n")).toContain("Record Sets: 3");

    // The record is left for the zone to delete.
    z.waitDeleted();
    expect(api.state.zones.size).toBe(0);
});

test("a zone someone else made is refused, and with adopt: true used as it is and left in place", (t) => {
    aws(t);
    const api = t.use(route53);
    const theirs = t.entity(HostedZone, { zone_name: "shared.example", zone_comment: "theirs" });
    theirs.create();
    const refused = t.entity(HostedZone, { zone_name: "shared.example" });
    expect(() => refused.create()).toThrow(/adopt: true/);
    const ours = t.entity(HostedZone, { zone_name: "shared.example", zone_comment: "mine", tags: { mine: "no" }, adopt: true });
    ours.create();
    expect(ours.state.existing).toBe(true);
    expect(ours.state.zone_id).toBe(theirs.state.zone_id);
    // Neither its comment nor its tags are touched, on adoption or update.
    ours.update();
    const zone = api.state.zones.get(theirs.state.zone_id as string)!;
    expect(zone.tags).toEqual({});
    expect(zone.comment).toBe("theirs");
    ours.do("costs");
    expect(lastJson(ours.output).costs.month.amount).toBe("0");
    ours.waitDeleted();
    expect(api.state.zones.size).toBe(1);
});

test("a zone recorded as adopted stays adopted and left alone without adopt: true", (t) => {
    aws(t);
    const api = t.use(route53);
    const theirs = t.entity(HostedZone, { zone_name: "legacy.example" });
    theirs.create();
    // As a zone an earlier version adopted by itself is: existing in state.
    const ours = t.entity(HostedZone, { zone_name: "legacy.example", adopt: true });
    ours.create();
    ours.redefine({ zone_name: "legacy.example", zone_comment: "mine", tags: { a: "b" } });
    const before = api.state.writes.length;
    ours.update();
    ours.delete();
    expect(api.state.writes.length).toBe(before);
    expect(api.state.zones.size).toBe(1);
});

test("a private zone needs a VPC, and is told apart from a public one of the same name", (t) => {
    aws(t);
    const api = t.use(route53);
    const creates = bodies(t, `POST ${R53}/hostedzone`);
    const bad = t.entity(HostedZone, { zone_name: "internal.example", is_private: true });
    expect(() => bad.create()).toThrow(/vpc_id/);

    const pub = t.entity(HostedZone, { zone_name: "internal.example" });
    pub.create();
    const priv = t.entity(HostedZone, { zone_name: "internal.example", is_private: true, vpc_id: "vpc-0123", vpc_region: "eu-west-1" });
    priv.create();
    expect(priv.state.existing).toBe(false);
    expect(priv.state.zone_id).not.toBe(pub.state.zone_id);
    expect(api.state.zones.size).toBe(2);
    const sent = creates[creates.length - 1];
    expect(sent).toContain("<VPCRegion>eu-west-1</VPCRegion>");
    expect(sent).toContain("<PrivateZone>true</PrivateZone>");
});

test("a zone made by a create whose step failed later is the entity's own on the next try", (t) => {
    aws(t);
    const api = t.use(route53);
    api.fault("POST /tags/hostedzone/:id", 400, { times: 1, body: `<ErrorResponse><Error><Code>InvalidInput</Code><Message>no</Message></Error></ErrorResponse>` });
    const z = t.entity(HostedZone, { zone_name: "retry.example", tags: { a: "b" } });
    expect(() => z.create()).toThrow(/InvalidInput/);
    z.create();
    expect(z.state.existing).toBe(false);
    expect(api.state.zones.size).toBe(1);
    z.waitDeleted();
    expect(api.state.zones.size).toBe(0);
}, { explore: false });

test("an invalid zone name is refused before any request", (t) => {
    aws(t);
    t.use(route53);
    const z = t.entity(HostedZone, { zone_name: "not a domain" });
    expect(() => z.create()).toThrow(/Invalid domain name/);
    expect(t.http.requests().length).toBe(0);
});

test("deleting a zone that is already gone succeeds", (t) => {
    aws(t);
    const api = t.use(route53);
    const z = t.entity(HostedZone, { zone_name: "gone.example" });
    z.create();
    api.state.zones.clear();
    z.waitDeleted();
});

function zoneFor(t: Test, name: string): string {
    const z = t.entity(HostedZone, { zone_name: name });
    z.create();
    return z.state.zone_id as string;
}

test("records are written, become ready at INSYNC, change, and are deleted", (t) => {
    aws(t);
    const api = t.use(route53);
    const zoneId = zoneFor(t, "app.example");
    const def: RecordDefinition = { zone_id: `/hostedzone/${zoneId}`, record_name: "WWW.App.Example", record_type: "a", ttl: 60, record_values: ["192.0.2.1", "192.0.2.2"] };
    const r = t.entity(DnsRecord, def);
    r.create();
    expect(r.state.existing).toBe(false);
    expect(r.state.zone_id).toBe(zoneId);
    expect(r.state.record_name).toBe("www.app.example.");
    expect(r.state.record_type).toBe("A");
    expect(r.state.change_id).toBeTruthy();
    r.waitReady();
    expect(recordLines(api.state, "app.example")).toContain("www.app.example. A 192.0.2.1,192.0.2.2");

    r.redefine({ ...def, record_values: ["192.0.2.3"] });
    r.update();
    r.waitReady();
    expect(recordLines(api.state, "app.example")).toContain("www.app.example. A 192.0.2.3");
    r.do("get-record-info");
    expect(r.output.join("\n")).toContain("Values: 192.0.2.3");

    r.waitDeleted();
    expect(recordLines(api.state, "app.example").filter((l) => l.startsWith("www."))).toEqual([]);
});

test("wildcard records are found under Route 53's escaped name", (t) => {
    aws(t);
    const api = t.use(route53);
    const zoneId = zoneFor(t, "wild.example");
    const r = t.entity(DnsRecord, { zone_id: zoneId, record_name: "*.wild.example", record_type: "CNAME", record_values: ["wild.example"] });
    r.create();
    r.waitReady();
    expect(recordLines(api.state, "wild.example")).toContain("\\052.wild.example. CNAME wild.example");
    r.waitDeleted();
    expect(recordLines(api.state, "wild.example").length).toBe(2);
});

test("TXT values are quoted unless they already are", (t) => {
    aws(t);
    const api = t.use(route53);
    const zoneId = zoneFor(t, "txt.example");
    const long = "x".repeat(300);
    const r = t.entity(DnsRecord, { zone_id: zoneId, record_name: "txt.example", record_type: "TXT", record_values: ["v=spf1 -all", '"already quoted"', long] });
    r.create();
    expect(r.state.record_values).toEqual(['"v=spf1 -all"', '"already quoted"', `"${"x".repeat(255)}" "${"x".repeat(45)}"`]);
    expect(recordLines(api.state, "txt.example").some((l) => l.includes("&quot;v=spf1 -all&quot;"))).toBe(true);
    r.waitDeleted();
});

test("a record moved to a new name or type replaces the old one; a CNAME can take an A record's name", (t) => {
    aws(t);
    const api = t.use(route53);
    const zoneId = zoneFor(t, "move.example");
    const r = t.entity(DnsRecord, { zone_id: zoneId, record_name: "api.move.example", record_type: "A", record_values: ["192.0.2.1"] });
    r.create();
    r.redefine({ zone_id: zoneId, record_name: "api.move.example", record_type: "CNAME", record_values: ["lb.move.example"] });
    r.update();
    expect(recordLines(api.state, "move.example")).toContain("api.move.example. CNAME lb.move.example");
    expect(recordLines(api.state, "move.example").some((l) => l.startsWith("api.move.example. A"))).toBe(false);
    r.redefine({ zone_id: zoneId, record_name: "api2.move.example", record_type: "CNAME", record_values: ["lb.move.example"] });
    r.update();
    expect(recordLines(api.state, "move.example").some((l) => l.startsWith("api.move.example."))).toBe(false);
    expect(r.state.record_name).toBe("api2.move.example.");
});

test("a record set that exists is refused, and with adopt: true used as it is and left in place", (t) => {
    aws(t);
    const api = t.use(route53);
    const zoneId = zoneFor(t, "adopt.example");
    const theirs = t.entity(DnsRecord, { zone_id: zoneId, record_name: "mail.adopt.example", record_type: "MX", record_values: ["10 mx.adopt.example"] });
    theirs.create();
    const refused = t.entity(DnsRecord, { zone_id: zoneId, record_name: "mail.adopt.example", record_type: "MX", record_values: ["20 other.adopt.example"] });
    expect(() => refused.create()).toThrow(/adopt: true/);
    const ours = t.entity(DnsRecord, { zone_id: zoneId, record_name: "mail.adopt.example", record_type: "MX", record_values: ["20 other.adopt.example"], adopt: true });
    ours.create();
    expect(ours.state.existing).toBe(true);
    expect(ours.state.record_values).toEqual(["10 mx.adopt.example"]);
    // update() leaves it as it is, rather than UPSERTing the definition's values over it.
    ours.update();
    expect(recordLines(api.state, "adopt.example")).toContain("mail.adopt.example. MX 10 mx.adopt.example");
    ours.waitDeleted();
    expect(recordLines(api.state, "adopt.example")).toContain("mail.adopt.example. MX 10 mx.adopt.example");
});

test("a record set that exists with the same values is refused too, and adopt: true takes it", (t) => {
    aws(t);
    const api = t.use(route53);
    const zoneId = zoneFor(t, "same.example");
    const def: RecordDefinition = { zone_id: zoneId, record_name: "www.same.example", record_type: "A", record_values: ["192.0.2.1"] };
    t.entity(DnsRecord, def).create();
    const twin = t.entity(DnsRecord, def);
    expect(() => twin.create()).toThrow(/record set www\.same\.example\. A in hosted zone .*adopt: true/);
    const adopted = t.entity(DnsRecord, { ...def, adopt: true });
    adopted.create();
    expect(adopted.state.existing).toBe(true);
    adopted.waitReady();
    adopted.waitDeleted();
    expect(recordLines(api.state, "same.example")).toContain("www.same.example. A 192.0.2.1");
});

test("a record moved onto a record set someone else has there is refused, not overwritten", (t) => {
    aws(t);
    const api = t.use(route53);
    const zoneId = zoneFor(t, "clash.example");
    t.entity(DnsRecord, { zone_id: zoneId, record_name: "b.clash.example", record_type: "A", record_values: ["192.0.2.9"] }).create();
    const r = t.entity(DnsRecord, { zone_id: zoneId, record_name: "a.clash.example", record_type: "A", record_values: ["192.0.2.1"] });
    r.create();
    r.redefine({ zone_id: zoneId, record_name: "b.clash.example", record_type: "A", record_values: ["192.0.2.1"] });
    expect(() => r.update()).toThrow(/adopt: true/);
    expect(recordLines(api.state, "clash.example")).toContain("b.clash.example. A 192.0.2.9");
});

test("a record written before adopt: existed is still this entity's on a create run again", (t) => {
    aws(t);
    const api = t.use(route53);
    const zoneId = zoneFor(t, "again.example");
    const def: RecordDefinition = { zone_id: zoneId, record_name: "x.again.example", record_type: "A", record_values: ["192.0.2.1"] };
    const r = t.entity(DnsRecord, def);
    r.create();
    r.redefine({ ...def, record_values: ["192.0.2.2"] });
    r.create();
    expect(r.state.existing).toBe(false);
    expect(recordLines(api.state, "again.example")).toContain("x.again.example. A 192.0.2.2");
    r.waitDeleted();
    expect(recordLines(api.state, "again.example").some((l) => l.startsWith("x.again.example."))).toBe(false);
});

test("weighted records are told apart by set identifier, and a plain record matches none of them", (t) => {
    aws(t);
    const api = t.use(route53);
    const zoneId = zoneFor(t, "lb.example");
    const changes = bodies(t, `POST ${R53}/hostedzone/:id/rrset`);
    const blue = t.entity(DnsRecord, { zone_id: zoneId, record_name: "lb.example", record_type: "A", record_values: ["192.0.2.1"], set_identifier: "blue", weight: 90 });
    const green = t.entity(DnsRecord, { zone_id: zoneId, record_name: "lb.example", record_type: "A", record_values: ["192.0.2.2"], set_identifier: "green", weight: 10 });
    blue.create();
    green.create();
    expect(green.state.existing).toBe(false);
    blue.waitReady();
    green.waitReady();
    const plain = t.entity(DnsRecord, { zone_id: zoneId, record_name: "lb.example", record_type: "A", record_values: ["192.0.2.9"] });
    expect(() => plain.checkReadiness()).toThrow();

    blue.waitDeleted();
    expect(recordLines(api.state, "lb.example")).toContain("lb.example. A [green] 192.0.2.2");
    expect(recordLines(api.state, "lb.example").some((l) => l.includes("[blue]"))).toBe(false);
    const sent = changes.find((b) => b.includes("<SetIdentifier>green</SetIdentifier>"))!;
    expect(sent.indexOf("<SetIdentifier>")).toBeLessThan(sent.indexOf("<Weight>"));
    expect(sent.indexOf("<Weight>")).toBeLessThan(sent.indexOf("<TTL>"));
});

test("alias records need a target zone; routing policies need a set identifier", (t) => {
    aws(t);
    t.use(route53);
    const zoneId = zoneFor(t, "alias.example");
    const noZone = t.entity(DnsRecord, { zone_id: zoneId, record_name: "cdn.alias.example", record_type: "A", alias_dns_name: "d111.cloudfront.net" });
    expect(() => noZone.create()).toThrow(/alias_hosted_zone_id/);
    const noSet = t.entity(DnsRecord, { zone_id: zoneId, record_name: "f.alias.example", record_type: "A", record_values: ["192.0.2.1"], failover: "PRIMARY" });
    expect(() => noSet.create()).toThrow(/set_identifier/);
    const ok = t.entity(DnsRecord, { zone_id: zoneId, record_name: "cdn.alias.example", record_type: "A", alias_dns_name: "d111.cloudfront.net", alias_hosted_zone_id: "Z2FDTNDATAQYW2" });
    ok.create();
    ok.waitReady();
    expect(ok.state.is_alias).toBe(true);
    ok.waitDeleted();
});

test("a record whose zone is gone counts as deleted", (t) => {
    aws(t);
    const api = t.use(route53);
    const zoneId = zoneFor(t, "drop.example");
    const r = t.entity(DnsRecord, { zone_id: zoneId, record_name: "x.drop.example", record_type: "A", record_values: ["192.0.2.1"] });
    r.create();
    api.state.zones.clear();
    r.waitDeleted();
});

const HC: HealthCheckDefinition = {
    check_type: "HTTPS",
    fqdn: "shop.example.com",
    port: 443,
    resource_path: "/health",
    request_interval: 30,
    failure_threshold: 3,
    tags: { team: "web" },
};

test("a health check is created, updated, reports status, and is deleted", (t) => {
    aws(t);
    const api = t.use(route53);
    const hc = t.entity(HealthCheck, HC);
    hc.create();
    const id = hc.state.health_check_id as string;
    expect(api.state.checks.get(id)!.tags).toEqual({ team: "web" });
    hc.waitReady();

    hc.redefine({ ...HC, failure_threshold: 2, resource_path: "/ready", tags: {} });
    hc.update();
    expect(hc.state.health_check_id).toBe(id);
    expect(api.state.checks.get(id)!.config).toContain("<FailureThreshold>2</FailureThreshold>");
    expect(api.state.checks.get(id)!.config).toContain("<ResourcePath>/ready</ResourcePath>");
    expect(api.state.checks.get(id)!.tags).toEqual({});

    hc.redefine({ ...HC, request_interval: 10 });
    hc.update();
    expect(hc.output.join("\n")).toContain("request_interval can't be changed");

    hc.do("get-status");
    expect(hc.output.join("\n")).toContain("Overall: Healthy (3/3");
    hc.do("get-last-failure-reason");
    expect(hc.output.join("\n")).toContain("Failure: Connection timed out.");

    hc.waitDeleted();
    expect(api.state.checks.size).toBe(0);
});

test("a health check made again after deletion gets the next caller reference", (t) => {
    aws(t);
    const api = t.use(route53);
    const first = t.entity(HealthCheck, HC);
    first.create();
    first.waitDeleted();
    first.create();
    expect(api.state.checks.size).toBe(1);
    expect([...api.state.checks.values()][0].callerReference).toMatch(/-1$/);
});

test("a health check made by a create whose step failed later is used, not made again", (t) => {
    aws(t);
    const api = t.use(route53);
    api.fault("POST /tags/healthcheck/:id", 400, { times: 1, body: `<ErrorResponse><Error><Code>InvalidInput</Code><Message>no</Message></Error></ErrorResponse>` });
    const hc = t.entity(HealthCheck, HC);
    expect(() => hc.create()).toThrow(/InvalidInput/);
    hc.create();
    expect(api.state.checks.size).toBe(1);
    expect(api.state.writes.filter((w) => w.startsWith("CreateHealthCheck")).length).toBe(1);
}, { explore: false });

test("health checks need a target, and one that is gone counts as deleted", (t) => {
    aws(t);
    const api = t.use(route53);
    const bad = t.entity(HealthCheck, { check_type: "TCP", port: 22 });
    expect(() => bad.create()).toThrow(/ip_address or fqdn/);
    const hc = t.entity(HealthCheck, { check_type: "TCP", ip_address: "198.51.100.7", port: 22 });
    hc.create();
    api.state.checks.clear();
    hc.waitDeleted();
});

test("costs: a zone is $0.50 a month plus its queries; records are free", (t) => {
    aws(t);
    t.use(route53);
    prices(t);
    queries(t, [1_000_000, 1_500_000]);
    const z = t.entity(HostedZone, { zone_name: "cost.example" });
    z.do("costs");
    expect(lastJson(z.output).costs.month.amount).toBe("0");
    z.create();
    z.do("costs");
    expect(lastJson(z.output)).toEqual({ type: "aws-route53-hosted-zone", costs: { month: { amount: "1.50", currency: "USD" } } });
    z.do("get-cost-estimate");
    const out = z.output.join("\n");
    expect(out).toContain("AWS Price List API");
    expect(out).toContain("DNS queries: 2,500,000");

    const r = t.entity(DnsRecord, { zone_id: z.state.zone_id as string, record_name: "a.cost.example", record_type: "A", record_values: ["192.0.2.1"] });
    r.do("costs");
    expect(lastJson(r.output).costs.month.amount).toBe("0.00");
});

test("costs: health checks are priced by endpoint and optional features", (t) => {
    aws(t);
    t.use(route53);
    prices(t);
    const outside = t.entity(HealthCheck, { check_type: "HTTPS_STR_MATCH", fqdn: "shop.example.com", search_string: "ok", request_interval: 10, measure_latency: true });
    outside.create();
    outside.do("costs");
    // $0.75 + 4 features x $2.00
    expect(lastJson(outside.output).costs.month.amount).toBe("8.75");

    const inAws = t.entity(HealthCheck, { check_type: "HTTPS", fqdn: "my-lb-123.us-east-1.elb.amazonaws.com" });
    inAws.create();
    inAws.do("costs");
    // $0.50 + HTTPS $1.00
    expect(lastJson(inAws.output).costs.month.amount).toBe("1.50");
    inAws.do("get-cost-estimate");
    expect(inAws.output.join("\n")).toContain("first 50 of AWS endpoints");
});

test("costs fall back to built-in prices when the Price List API can't be read", (t) => {
    aws(t);
    t.use(route53);
    t.http.handle(`POST ${PRICING}/`, () => json(403, { message: "denied" }));
    t.http.handle(`POST ${MONITORING}/`, () => text(403, "<ErrorResponse/>"));
    const hc = t.entity(HealthCheck, { check_type: "HTTP", ip_address: "198.51.100.7", endpoint_in_aws: true, request_interval: 10 });
    hc.create();
    hc.do("costs");
    expect(lastJson(hc.output).costs.month.amount).toBe("1.50");
    hc.do("get-cost-estimate");
    expect(hc.output.join("\n")).toContain("built-in prices");

    const z = t.entity(HostedZone, { zone_name: "fallback.example" });
    z.create();
    z.do("costs");
    expect(lastJson(z.output).costs.month.amount).toBe("0.50");
    z.do("get-cost-estimate");
    expect(z.output.join("\n")).toContain("not available from CloudWatch");
});

// The adoption rule (doc/resilience.md): someone else's zone or record set
// is refused without adopt: true, used as it is with it, and one whose
// create answer was lost is this entity's.
let zoneApi: any;
adoptionContract("a hosted zone", {
    entity: HostedZone,
    definition: { zone_name: "contract.example", zone_comment: "mine", tags: { team: "web" } },
    setup: (t) => { aws(t); zoneApi = t.use(route53); },
    foreign: (t) => { t.entity(HostedZone, { zone_name: "contract.example" }).create(); },
    exists: (_t) => [...zoneApi.state.zones.values()].some((z: any) => z.name === "contract.example."),
    writes: (_t) => zoneApi.state.writes.length,
    loseCreate: (_t) => zoneApi.fault("POST /hostedzone", "lost", { times: 1 }),
});

// The record's zone is the first the fake makes, in setup.
let recordApi: any;
adoptionContract("a record set", {
    entity: DnsRecord,
    definition: { zone_id: "Z000000000001", record_name: "www.contract.example", record_type: "A", record_values: ["192.0.2.1"] } as RecordDefinition,
    setup: (t) => { aws(t); recordApi = t.use(route53); zoneFor(t, "contract.example"); },
    foreign: (t) => { t.entity(DnsRecord, { zone_id: "Z000000000001", record_name: "www.contract.example", record_type: "A", record_values: ["192.0.2.9"] }).create(); },
    exists: (_t) => recordLines(recordApi.state, "contract.example").some((l) => l.startsWith("www.contract.example. A")),
    writes: (_t) => recordApi.state.writes.length,
    loseCreate: (_t) => recordApi.fault("POST /hostedzone/:id/rrset", "lost", { times: 1 }),
});
