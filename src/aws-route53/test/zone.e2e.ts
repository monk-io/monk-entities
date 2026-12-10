// End-to-end: a hosted zone, records wired to it by connection-target, a
// health check and a weighted record that uses it, run by Monk from
// e2e/zone.yaml against the cluster's AWS credentials; then an update of a
// record's value. Records are ready once Route 53 has them INSYNC.
//
//   monk entity test --e2e src/aws-route53
//
// Everything is deleted when the test ends: the zone is for an unregistered
// name and is gone within minutes (zones deleted within 12 hours are not
// charged); the health check costs a fraction of a cent.
import { e2e, expect } from "monk/e2e";
import { HostedZone } from "../hosted-zone.ts";
import { Record as DnsRecord } from "../record.ts";
import { HealthCheck } from "../health-check.ts";

e2e("a zone with records and a health check is run, and a record's value is updated", (c) => {
    c.load("e2e/zone.yaml", { vars: { www_ip: "192.0.2.10" } });
    c.run("aws-route53-e2e/stack", { wait: false });
    c.waitReady("aws-route53-e2e/stack", { timeout: 900 });

    const zone = c.entity(HostedZone, "aws-route53-e2e/zone");
    expect(zone.state.zone_name).toBe(`monk-entities-test-e2e-${c.id}.com.`);
    expect(zone.state.existing ?? false).toBe(false);
    expect((zone.state.name_servers ?? []).length).toBe(4);
    const zoneId = zone.state.zone_id as string;

    const www = c.entity(DnsRecord, "aws-route53-e2e/www");
    expect(www.state.zone_id).toBe(zoneId);
    expect(www.state.record_values).toEqual(["192.0.2.10"]);
    const spf = c.entity(DnsRecord, "aws-route53-e2e/spf");
    expect(spf.state.record_values).toEqual(['"v=spf1 -all"']);
    const check = c.entity(HealthCheck, "aws-route53-e2e/check");
    const lb = c.entity(DnsRecord, "aws-route53-e2e/lb");
    expect(check.state.health_check_id).toBeTruthy();
    expect(lb.state.set_identifier).toBe("primary");

    c.load("e2e/zone.yaml", { vars: { www_ip: "192.0.2.11" } });
    c.update("aws-route53-e2e/stack");
    c.waitReady("aws-route53-e2e/stack", { timeout: 600 });
    const updated = c.entity(DnsRecord, "aws-route53-e2e/www");
    expect(updated.state.record_values).toEqual(["192.0.2.11"]);
    expect(updated.state.existing ?? false).toBe(false);

    const actions: [string, string][] = [
        ["aws-route53-e2e/zone", "get-zone-info"],
        ["aws-route53-e2e/zone", "list-records"],
        ["aws-route53-e2e/zone", "costs"],
        ["aws-route53-e2e/www", "get-record-info"],
        ["aws-route53-e2e/check", "get-status"],
        ["aws-route53-e2e/check", "get-cost-estimate"],
    ];
    for (const [path, name] of actions) expect(c.do(path, name)).toBe(true);
});
