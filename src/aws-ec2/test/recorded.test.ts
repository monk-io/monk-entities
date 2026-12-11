// The aws-ec2 entities against real EC2 in us-east-1, replayed from
// test/recordings/ on plain runs. Record again with:
//   set -a; . <file with AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY>; set +a
//   monk entity test --record --run recorded src/aws-ec2
// then replace the account ID in test/recordings/ with 123456789012 (the
// repository is public). Nothing it makes costs money: VPCs, subnets,
// security groups, internet gateways and route tables are free.
//
// test/faults.snap accepts "duplicate" for lost and malformed answers here:
// a replay holds no state, so a request sent again after a lost answer is
// answered 200 once more, where real EC2 answers InvalidPermission.Duplicate,
// Resource.AlreadyAssociated, RouteAlreadyExists or a NotFound, which the
// entities take as done. ec2.test.ts runs the same cases against the
// stateful fake, where none of them is a duplicate.
import { test, expect, Test } from "monk/test";
import { VPC } from "../vpc.ts";
import { Subnet } from "../subnet.ts";
import { SecurityGroup } from "../security-group.ts";
import { InternetGateway } from "../internet-gateway.ts";
import { RouteTable } from "../route-table.ts";

const EC2 = "https://ec2.us-east-1.amazonaws.com";
const REGION = "us-east-1";
const TAGS = { Name: "monk-entities-test-ec2", purpose: "monk-entities-test" };

function live(t: Test) {
    t.recorded(EC2);
    t.provider("aws", {
        Access: t.env("AWS_ACCESS_KEY_ID", "AKIAEXAMPLE", { secret: true }),
        Secret: t.env("AWS_SECRET_ACCESS_KEY", "secret", { secret: true }),
    });
}

test("recorded: a public network is built, changed and torn down", (t) => {
    live(t);
    const v = t.entity(VPC, { region: REGION, cidr_block: "10.231.0.0/16", enable_dns_support: true, enable_dns_hostnames: true, tags: TAGS });
    v.create();
    v.waitReady(30);
    const vpc = v.state.vpc_id ?? "";
    expect(vpc).toMatch(/^vpc-/);
    expect(v.state.existing).toBe(false);
    expect(v.state.cidr_block).toBe("10.231.0.0/16");

    const s = t.entity(Subnet, {
        region: REGION, vpc_id: vpc, cidr_block: "10.231.1.0/24", availability_zone: "us-east-1a",
        tags: { ...TAGS, "kubernetes.io/role/elb": "1" },
    });
    s.create();
    s.waitReady(30);
    const subnet = s.state.subnet_id ?? "";
    expect(subnet).toMatch(/^subnet-/);
    expect(s.state.availability_zone).toBe("us-east-1a");
    s.redefine({ ...s.definition, map_public_ip_on_launch: true });
    s.update();

    const g = t.entity(SecurityGroup, {
        region: REGION, vpc_id: vpc, group_name: "monk-entities-test-ec2-web", group_description: "monk-entities recorded test",
        ingress: [{ ip_protocol: "tcp", from_port: 80, to_port: 80, cidr_blocks: ["0.0.0.0/0"] }],
        egress: [{ ip_protocol: "-1", cidr_blocks: ["0.0.0.0/0"] }],
        tags: TAGS,
    });
    g.create();
    g.waitReady(30);
    const sg = g.state.group_id ?? "";
    expect(sg).toMatch(/^sg-/);
    // HTTPS in place of HTTP, Postgres from members of the group, and DNS out.
    g.redefine({
        ...g.definition,
        ingress: [
            { ip_protocol: "tcp", from_port: 443, to_port: 443, cidr_blocks: ["0.0.0.0/0", "10.231.0.0/16"] },
            { ip_protocol: "tcp", from_port: 5432, to_port: 5432, source_security_group_id: sg },
        ],
        egress: [
            { ip_protocol: "-1", cidr_blocks: ["0.0.0.0/0"] },
            { ip_protocol: "udp", from_port: 53, to_port: 53, cidr_blocks: ["10.231.0.2/32"] },
        ],
    });
    g.update();

    const gw = t.entity(InternetGateway, { region: REGION, vpc_id: vpc, tags: TAGS });
    gw.create();
    gw.waitReady(30);
    const igw = gw.state.internet_gateway_id ?? "";
    expect(igw).toMatch(/^igw-/);
    expect(gw.state.vpc_id).toBe(vpc);

    const rt = t.entity(RouteTable, {
        region: REGION, vpc_id: vpc,
        routes: [
            { destination_cidr_block: "0.0.0.0/0", gateway_id: igw },
            { destination_cidr_block: "192.168.0.0/16", gateway_id: igw },
        ],
        subnet_ids: [subnet],
        tags: TAGS,
    });
    rt.create();
    rt.waitReady(30);
    expect(rt.state.route_table_id ?? "").toMatch(/^rtb-/);
    expect(rt.state.associations?.[0]?.subnet_id).toBe(subnet);
    rt.redefine({ ...rt.definition, routes: [{ destination_cidr_block: "0.0.0.0/0", gateway_id: igw }] });
    rt.update();

    v.redefine({ ...v.definition, enable_dns_hostnames: false, tags: { ...TAGS, stage: "updated" } });
    v.update();
    v.checkLiveness();

    rt.delete();
    gw.delete();
    g.delete();
    s.delete();
    v.delete();
});

const LIFECYCLE = "recorded: a public network is built, changed and torn down";

test("recorded: a new security group allows what it lists, without sending the default egress again", (t) => {
    t.recorded(EC2, { from: LIFECYCLE });
    t.provider("aws", { Access: "AKIAEXAMPLE", Secret: "secret" });
    const sent: string[] = [];
    t.http.use(`POST ${EC2}/`, (req, next) => {
        sent.push(req.body.split("&")[0]);
        // The recorded group carries the owner tag of the lifecycle test's
        // third entity; here the group is the second, so it is its own.
        const r = next();
        return { ...r, body: (r.body ?? "").split("enttest/security-group-3").join("enttest/security-group-2") };
    });
    const v = t.entity(VPC, { region: REGION, cidr_block: "10.231.0.0/16", enable_dns_support: true, enable_dns_hostnames: true, tags: TAGS });
    v.create();
    const g = t.entity(SecurityGroup, {
        region: REGION, vpc_id: v.state.vpc_id ?? "", group_name: "monk-entities-test-ec2-web", group_description: "monk-entities recorded test",
        ingress: [{ ip_protocol: "tcp", from_port: 80, to_port: 80, cidr_blocks: ["0.0.0.0/0"] }],
        egress: [{ ip_protocol: "-1", cidr_blocks: ["0.0.0.0/0"] }],
        tags: TAGS,
    });
    g.create();
    // As recorded, the create allowed port 80 only; the default egress was not sent again.
    if (!t.exploring) expect(sent.filter((a) => a.indexOf("Authorize") >= 0)).toEqual(["Action=AuthorizeSecurityGroupIngress"]);
});
