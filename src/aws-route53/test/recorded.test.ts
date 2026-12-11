// A hosted zone, its records and a health check against the real Route 53,
// replayed from test/recordings/ on plain runs. The zone is for a name no
// one has registered, so nothing is delegated to it: the run checks the API,
// not resolution. It is deleted within the run (zones deleted within 12 hours
// are not charged; the health check costs a fraction of a cent). Record it
// again with:
//   set -a; . <file with AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY>; set +a
//   monk entity test --record --run recorded src/aws-route53
// then replace the account ID in test/recordings/ with 123456789012.
//
// test/faults.snap accepts four STUCKs here: a lost or malformed answer to a
// record lookup is read again, and the replay answers every later lookup
// with the recording one step ahead, which shows the record the next create
// is about to write. That create then finds a record set it didn't write and
// refuses it, as it should; Route 53 itself would answer the same lookup the
// same way again. The faults recover against the fake in route53.test.ts.
import { test, expect, Test, Response } from "monk/test";
import { HostedZone } from "../hosted-zone.ts";
import { Record as DnsRecord, RecordDefinition } from "../record.ts";
import { HealthCheck, HealthCheckDefinition } from "../health-check.ts";

const API = "https://route53.amazonaws.com/2013-04-01";
const PRICING = "https://api.pricing.us-east-1.amazonaws.com";
const MONITORING = "https://monitoring.us-east-1.amazonaws.com";
const ZONE = "monk-entities-test-r53rec.com";

function live(t: Test) {
    t.recorded(API);
    t.recorded(PRICING);
    t.recorded(MONITORING);
    t.provider("aws", {
        Access: t.env("AWS_ACCESS_KEY_ID", "AKIAEXAMPLE", { secret: true }),
        Secret: t.env("AWS_SECRET_ACCESS_KEY", "secret", { secret: true }),
    });
}

/**
 * A recording holds what Route 53 answered, not what it holds: a zone made
 * by a create whose answer was lost is in no recorded listing, and a
 * change resent after a lost answer has an ID no recorded GetChange knows.
 * This adds zones creates made to later listings, as Route 53 would, and
 * when exploring answers every GetChange with INSYNC.
 */
function rememberState(t: Test): void {
    const zones: string[] = [];
    t.http.use(`POST ${API}/hostedzone`, (req, next) => {
        const resp = next();
        const m = /<HostedZone>[\s\S]*?<\/HostedZone>/.exec(resp.body ?? "");
        if (m) zones.push(m[0]);
        return resp;
    });
    t.http.use(`GET ${API}/hostedzonesbyname`, (req, next) => {
        const resp = next();
        const body = resp.body ?? "";
        if (zones.length === 0 || !/<HostedZones\/>/.test(body)) return resp;
        return { ...resp, body: body.replace("<HostedZones/>", `<HostedZones>${zones.join("")}</HostedZones>`) };
    });
    if (!t.exploring) return;
    t.http.handle(`GET ${API}/change/:id`, (req): Response => ({
        status: 200,
        headers: { "Content-Type": "text/xml" },
        body: `<GetChangeResponse><ChangeInfo><Id>/change/${req.params.id}</Id><Status>INSYNC</Status></ChangeInfo></GetChangeResponse>`,
    }));
}

test("recorded: a zone gets A, CNAME and TXT records, a record update, a health check, and is torn down", (t) => {
    live(t);
    rememberState(t);
    const zone = t.entity(HostedZone, {
        zone_name: ZONE,
        zone_comment: "monk-entities recorded test",
        tags: { purpose: "monk-entities-test" },
    });
    zone.create();
    expect(zone.state.existing).toBe(false);
    expect(zone.state.zone_name).toBe(`${ZONE}.`);
    expect((zone.state.name_servers ?? []).length).toBe(4);
    zone.waitReady(60);
    const zoneId = zone.state.zone_id as string;

    const a: RecordDefinition = { zone_id: zoneId, record_name: `www.${ZONE}`, record_type: "A", ttl: 300, record_values: ["192.0.2.10"] };
    const www = t.entity(DnsRecord, a);
    www.create();
    // (Replays hold no state: when exploration loses an answer, a retried
    // read can get a later recorded one, so these hold on the normal run.)
    if (!t.exploring) expect(www.state.existing).toBe(false);

    const wildcard = t.entity(DnsRecord, { zone_id: zoneId, record_name: `*.apps.${ZONE}`, record_type: "A", ttl: 60, record_values: ["192.0.2.20", "192.0.2.21"] });
    wildcard.create();

    const cname = t.entity(DnsRecord, { zone_id: zoneId, record_name: `api.${ZONE}`, record_type: "CNAME", ttl: 300, record_values: [`www.${ZONE}`] });
    cname.create();

    // Written unquoted: the entity quotes TXT values.
    const txt = t.entity(DnsRecord, { zone_id: zoneId, record_name: ZONE, record_type: "TXT", ttl: 300, record_values: ["v=spf1 -all", "monk-entities-test"] });
    txt.create();
    // Changes to a zone go out in order: once the last is INSYNC, so are the others.
    txt.waitReady(60);
    for (const r of [www, wildcard, cname]) r.waitReady(5);
    expect(txt.state.record_values).toEqual(['"v=spf1 -all"', '"monk-entities-test"']);

    // The same record set defined twice, the second with adopt: true: it is
    // used and left alone. (Without adopt it is refused; see route53.test.ts.)
    const twin = t.entity(DnsRecord, { ...a, adopt: true });
    twin.create();
    if (!t.exploring) expect(twin.state.existing).toBe(true);
    twin.delete();

    www.redefine({ ...a, record_values: ["192.0.2.11"], ttl: 120 });
    www.update();
    www.waitReady(60);
    www.do("get-record-info");
    if (!t.exploring) expect(www.output.join("\n")).toContain("192.0.2.11");

    zone.do("list-records");
    const listing = zone.output.join("\n");
    if (!t.exploring) {
        expect(listing).toContain(`*.apps.${ZONE}. A`);
        expect(listing).toContain('"v=spf1 -all"');
    }
    zone.do("get-zone-info");
    zone.do("costs");
    if (!t.exploring) expect(JSON.parse(zone.output[zone.output.length - 1]).costs.month.amount).toBe("0.50");

    const hcDef: HealthCheckDefinition = {
        check_type: "HTTP",
        fqdn: "example.com",
        port: 80,
        resource_path: "/",
        request_interval: 30,
        failure_threshold: 3,
        tags: { purpose: "monk-entities-test" },
    };
    const hc = t.entity(HealthCheck, hcDef);
    hc.create();
    hc.waitReady(10);
    const hcId = hc.state.health_check_id as string;
    expect(hcId).toBeTruthy();
    hc.redefine({ ...hcDef, failure_threshold: 2 });
    hc.update();
    expect(hc.state.health_check_id).toBe(hcId);
    hc.do("costs");
    if (!t.exploring) expect(JSON.parse(hc.output[hc.output.length - 1]).costs.month.amount).toBe("0.75");

    // A weighted record that uses the health check.
    const weighted = t.entity(DnsRecord, {
        zone_id: zoneId, record_name: `lb.${ZONE}`, record_type: "A", ttl: 60, record_values: ["192.0.2.30"],
        set_identifier: "primary", weight: 100, health_check_id: hcId,
    });
    weighted.create();
    weighted.waitReady(60);

    // Route 53 would delete a health check a record still uses: the record goes first.
    weighted.waitDeleted();
    hc.waitDeleted();
    www.waitDeleted();
    cname.waitDeleted();
    wildcard.waitDeleted();
    // The TXT record is left for the zone, which deletes what is left in it.
    zone.waitDeleted();
});
