// Tests for the aws-ec2 entities, run by `monk entity test src/aws-ec2`,
// against the fake EC2 API in fake-ec2.ts.
import { test, expect, Test } from "monk/test";
import { adoptionContract } from "../../monkec/test/adoption.ts";
import { VPC } from "../vpc.ts";
import { Subnet } from "../subnet.ts";
import { SecurityGroup } from "../security-group.ts";
import { InternetGateway } from "../internet-gateway.ts";
import { RouteTable } from "../route-table.ts";
import { ec2, EC2State } from "./fake-ec2.ts";

const REGION = "us-east-1";

function aws(t: Test) {
    t.provider("aws", { Access: "AKIAEXAMPLE", Secret: "secret" });
}

/** A VPC and two public subnets, made directly in the fake. */
function network(s: EC2State): { vpc: string; a: string; b: string } {
    s.vpcs.set("vpc-1", { cidr: "10.0.0.0/16", dnsSupport: true, dnsHostnames: true });
    s.subnets.set("subnet-a", { vpc: "vpc-1", cidr: "10.0.1.0/24", az: "us-east-1a", publicIp: true });
    s.subnets.set("subnet-b", { vpc: "vpc-1", cidr: "10.0.2.0/24", az: "us-east-1b", publicIp: true });
    return { vpc: "vpc-1", a: "subnet-a", b: "subnet-b" };
}

test("a VPC is created, reports its state, and its attributes update", (t) => {
    aws(t);
    const api = t.use(ec2);
    const v = t.entity(VPC, { region: REGION, cidr_block: "10.1.0.0/16", enable_dns_hostnames: true, tags: { Name: "shop" } });
    v.create();
    const id = v.state.vpc_id ?? "";
    expect(api.state.vpcs.get(id)?.dnsHostnames).toBe(true);
    expect(api.state.tags.get(id)?.Name).toBe("shop");
    expect(api.state.tags.get(id)?.["monk.io/owner"]).toContain("vpc");
    v.waitReady();
    expect(v.state.state).toBe("available");

    v.redefine({ region: REGION, cidr_block: "10.1.0.0/16", enable_dns_hostnames: false, tags: { Name: "shop", Team: "web" } });
    v.update();
    expect(api.state.vpcs.get(id)?.dnsHostnames).toBe(false);
    expect(api.state.tags.get(id)?.Team).toBe("web");

    v.delete();
    expect(api.state.vpcs.size).toBe(0);
});

test("an EC2 error carries its code", (t) => {
    aws(t);
    const api = t.use(ec2);
    const v = t.entity(VPC, { region: REGION, cidr_block: "10.1.0.0/16" });
    v.create();
    api.state.subnets.set("subnet-x", { vpc: v.state.vpc_id ?? "", cidr: "10.1.1.0/24", az: "us-east-1a", publicIp: false });
    expect(() => v.delete()).toThrow(/has dependencies.*\(DependencyViolation\)/);
}, { explore: false });

test("a subnet reports its availability zone and its public IP setting updates", (t) => {
    aws(t);
    const api = t.use(ec2);
    const net = network(api.state);
    const s = t.entity(Subnet, { region: REGION, vpc_id: net.vpc, cidr_block: "10.0.3.0/24", availability_zone: "us-east-1c", tags: { "kubernetes.io/role/elb": "1" } });
    s.create();
    s.waitReady();
    expect(s.state.availability_zone).toBe("us-east-1c");
    expect(api.state.tags.get(s.state.subnet_id ?? "")?.["kubernetes.io/role/elb"]).toBe("1");

    s.redefine({ region: REGION, vpc_id: net.vpc, cidr_block: "10.0.3.0/24", availability_zone: "us-east-1c", map_public_ip_on_launch: true });
    s.update();
    expect(api.state.subnets.get(s.state.subnet_id ?? "")?.publicIp).toBe(true);
});

test("a VPC whose create response was lost is not created twice", (t) => {
    aws(t);
    const api = t.use(ec2);
    api.fault("POST /", "lost", { times: 1, when: (req) => req.body.indexOf("Action=CreateVpc") >= 0 });
    const v = t.entity(VPC, { region: REGION, cidr_block: "10.1.0.0/16" });
    // The VPC is found by its owner tag rather than made again.
    v.create();
    expect(v.output.join("\n")).toContain("failed midway, but it was created");
    expect(api.state.vpcs.size).toBe(1);
    v.delete();
    // Deleting what is gone already is done.
    v.delete();
    expect(api.state.vpcs.size).toBe(0);
}, { explore: false });

test("security group rules are sent in EC2's form, and the default egress is not repeated", (t) => {
    aws(t);
    const api = t.use(ec2);
    const net = network(api.state);
    const g = t.entity(SecurityGroup, {
        region: REGION, vpc_id: net.vpc, group_name: "web", group_description: "web servers",
        ingress: [
            { ip_protocol: "tcp", from_port: 80, to_port: 80, cidr_blocks: ["0.0.0.0/0"] },
            { ip_protocol: "tcp", from_port: 5432, to_port: 5432, source_security_group_id: "sg-app" },
        ],
        egress: [{ ip_protocol: "-1", cidr_blocks: ["0.0.0.0/0"] }],
    });
    g.create();
    const live = api.state.groups.get(g.state.group_id ?? "");
    expect(live?.ingress).toEqual(["tcp 80-80 0.0.0.0/0", "tcp 5432-5432 sg-app"]);
    expect(live?.egress).toEqual(["-1 - 0.0.0.0/0"]);
});

test("an internet gateway is attached, and a lost create does not make two", (t) => {
    aws(t);
    const api = t.use(ec2);
    const net = network(api.state);
    api.fault("POST /", "lost", { times: 1, when: (req) => req.body.indexOf("Action=CreateInternetGateway") >= 0 });
    const g = t.entity(InternetGateway, { region: REGION, vpc_id: net.vpc });
    // The gateway is found by its owner tag rather than made again.
    g.create();
    expect(api.state.igws.size).toBe(1);
    g.waitReady();
    expect(api.state.igws.get(g.state.internet_gateway_id ?? "")?.vpc).toBe(net.vpc);

    g.delete();
    expect(api.state.igws.size).toBe(0);
}, { explore: false });

test("a route table routes to the gateway, follows its definition, and lets go of its subnets", (t) => {
    aws(t);
    const api = t.use(ec2);
    const net = network(api.state);
    const g = t.entity(InternetGateway, { region: REGION, vpc_id: net.vpc });
    g.create();
    const igw = g.state.internet_gateway_id ?? "";

    const rt = t.entity(RouteTable, {
        region: REGION, vpc_id: net.vpc,
        routes: [{ destination_cidr_block: "0.0.0.0/0", gateway_id: igw }, { destination_cidr_block: "192.168.0.0/16", gateway_id: igw }],
        subnet_ids: [net.a, net.b],
    });
    rt.create();
    rt.waitReady();
    const id = rt.state.route_table_id ?? "";
    const live = () => api.state.tables.get(id);
    expect(live()?.routes.map((r) => `${r.destination} ${r.gateway}`)).toEqual(["10.0.0.0/16 local", `0.0.0.0/0 ${igw}`, `192.168.0.0/16 ${igw}`]);
    expect([...(live()?.associations.values() ?? [])].sort()).toEqual([net.a, net.b]);
    expect(rt.state.associations?.length).toBe(2);

    rt.redefine({ region: REGION, vpc_id: net.vpc, routes: [{ destination_cidr_block: "0.0.0.0/0", gateway_id: igw }], subnet_ids: [net.a] });
    rt.update();
    expect(live()?.routes.map((r) => r.destination)).toEqual(["10.0.0.0/16", "0.0.0.0/0"]);
    expect([...(live()?.associations.values() ?? [])]).toEqual([net.a]);

    rt.delete();
    expect(api.state.tables.size).toBe(0);
});

test("a security group update adds and removes rules, and keeps the default egress", (t) => {
    aws(t);
    const api = t.use(ec2);
    const net = network(api.state);
    const def = {
        region: REGION, vpc_id: net.vpc, group_name: "web", group_description: "web servers",
        ingress: [{ ip_protocol: "tcp", from_port: 80, to_port: 80, cidr_blocks: ["0.0.0.0/0"] }],
    };
    const g = t.entity(SecurityGroup, def);
    g.create();
    g.waitReady();
    const live = () => api.state.groups.get(g.state.group_id ?? "");

    g.redefine({
        ...def,
        ingress: [
            { ip_protocol: "tcp", from_port: 443, to_port: 443, cidr_blocks: ["0.0.0.0/0", "10.0.0.0/8"] },
            { ip_protocol: "-1", source_security_group_id: g.state.group_id },
        ],
        egress: [{ ip_protocol: "udp", from_port: 53, to_port: 53, cidr_blocks: ["10.0.0.2/32"] }],
        tags: { Team: "web" },
    });
    g.update();
    expect([...(live()?.ingress ?? [])].sort()).toEqual([`-1 - ${g.state.group_id}`, "tcp 443-443 0.0.0.0/0", "tcp 443-443 10.0.0.0/8"]);
    expect(live()?.egress).toEqual(["-1 - 0.0.0.0/0", "udp 53-53 10.0.0.2/32"]);
    expect(api.state.tags.get(g.state.group_id ?? "")?.Team).toBe("web");

    // Nothing to change: only the look is sent.
    const before = api.state.actions.length;
    g.update();
    if (!t.exploring) expect(api.state.actions.slice(before).filter((a) => a.indexOf("SecurityGroup") >= 0 && a !== "DescribeSecurityGroups")).toEqual([]);

    g.redefine({ ...def, ingress: [] });
    g.update();
    expect(live()?.ingress).toEqual([]);
    expect(live()?.egress).toEqual(["-1 - 0.0.0.0/0"]);

    g.delete();
    expect(api.state.groups.size).toBe(0);
});

test("a security group adopted with adopt: true is neither changed nor deleted", (t) => {
    aws(t);
    const api = t.use(ec2);
    const net = network(api.state);
    api.state.groups.set("sg-theirs", { vpc: net.vpc, name: "theirs", ingress: ["tcp 22-22 0.0.0.0/0"], egress: [] });
    const g = t.entity(SecurityGroup, { region: REGION, vpc_id: net.vpc, group_name: "theirs", group_description: "x", group_id: "sg-theirs", adopt: true });
    g.create();
    expect(g.state.existing).toBe(true);
    g.redefine({ region: REGION, vpc_id: net.vpc, group_name: "theirs", group_description: "x", group_id: "sg-theirs", ingress: [], adopt: true });
    g.update();
    expect(api.state.groups.get("sg-theirs")?.ingress).toEqual(["tcp 22-22 0.0.0.0/0"]);
    g.delete();
    expect(api.state.groups.has("sg-theirs")).toBe(true);
});

test("a route table takes over a subnet another route table has", (t) => {
    aws(t);
    const api = t.use(ec2);
    const net = network(api.state);
    api.state.tables.set("rtb-other", { vpc: net.vpc, routes: [], associations: new Map([["rtbassoc-old", net.a]]) });
    const rt = t.entity(RouteTable, { region: REGION, vpc_id: net.vpc, subnet_ids: [net.a] });
    rt.create();
    rt.waitReady();
    expect(api.state.tables.get("rtb-other")?.associations.size).toBe(0);
    expect([...(api.state.tables.get(rt.state.route_table_id ?? "")?.associations.values() ?? [])]).toEqual([net.a]);
    expect(rt.state.associations?.[0]?.subnet_id).toBe(net.a);
});

const NOT_FOUND_VPC = `<?xml version="1.0" encoding="UTF-8"?>\n<Response><Errors><Error><Code>InvalidVpcID.NotFound</Code><Message>The vpc ID does not exist</Message></Error></Errors><RequestID>r-1</RequestID></Response>`;

test("a VPC just made that EC2 does not show yet is not ready, rather than failed", (t) => {
    aws(t);
    const api = t.use(ec2);
    const v = t.entity(VPC, { region: REGION, cidr_block: "10.1.0.0/16" });
    v.create();
    api.fault("POST /", 400, {
        times: 1,
        when: (req) => req.body.indexOf("Action=DescribeVpcs") >= 0 && req.body.indexOf("VpcId.1") >= 0,
        body: NOT_FOUND_VPC,
    });
    expect(() => v.checkReadiness()).toThrow(/not ready/);
    v.waitReady();
    expect(v.state.state).toBe("available");
}, { explore: false });

test("a throttled create is sent again", (t) => {
    aws(t);
    const api = t.use(ec2);
    api.fault("POST /", 503, {
        times: 2,
        when: (req) => req.body.indexOf("Action=CreateVpc") >= 0,
        body: `<?xml version="1.0" encoding="UTF-8"?>\n<Response><Errors><Error><Code>RequestLimitExceeded</Code><Message>Request limit exceeded.</Message></Error></Errors><RequestID>r-1</RequestID></Response>`,
    });
    const v = t.entity(VPC, { region: REGION, cidr_block: "10.1.0.0/16" });
    v.create();
    expect(api.state.vpcs.size).toBe(1);
}, { explore: false });

test("a VPC recorded as adopted stays adopted without adopt: true, as stacks from before it do", (t) => {
    aws(t);
    const api = t.use(ec2);
    const net = network(api.state);
    const v = t.entity(VPC, { region: REGION, vpc_id: net.vpc, adopt: true });
    v.create();
    v.redefine({ region: REGION, vpc_id: net.vpc, enable_dns_hostnames: false });
    v.update();
    v.delete();
    expect(api.state.vpcs.get(net.vpc)?.dnsHostnames).toBe(true);
    expect(api.state.actions.filter((a) => !a.startsWith("Describe"))).toEqual([]);
});

// The adoption rule (doc/resilience.md): someone else's VPC or security group
// is refused without adopt: true and used as it is with it. Subnets, gateways
// and route tables have no name to find someone else's by.
let contractApi: any;
const writes = (_t: Test) => contractApi.state.actions.filter((a: string) => !a.startsWith("Describe")).length;
const SG = { region: REGION, vpc_id: "vpc-1", group_name: "web", group_description: "web servers", ingress: [{ ip_protocol: "tcp", from_port: 80, to_port: 80, cidr_blocks: ["0.0.0.0/0"] }] };
adoptionContract("a VPC named by vpc_id", {
    entity: VPC,
    definition: { region: REGION, vpc_id: "vpc-1", enable_dns_hostnames: false },
    setup: (t) => { aws(t); contractApi = t.use(ec2); },
    foreign: (_t) => { network(contractApi.state); },
    exists: (_t) => contractApi.state.vpcs.has("vpc-1"),
    writes,
});
adoptionContract("a security group", {
    entity: SecurityGroup,
    definition: SG,
    setup: (t) => { aws(t); contractApi = t.use(ec2); network(contractApi.state); },
    foreign: (_t) => { contractApi.state.groups.set("sg-theirs", { vpc: "vpc-1", name: "web", ingress: ["tcp 22-22 0.0.0.0/0"], egress: [] }); },
    exists: (_t) => [...contractApi.state.groups.values()].some((g: any) => g.vpc === "vpc-1" && g.name === "web"),
    writes,
    loseCreate: (_t) => contractApi.fault("POST /", "lost", { times: 1, when: (req: any) => req.body.indexOf("Action=CreateSecurityGroup") >= 0 }),
});

test("a route table EC2 does not show yet right after its create is waited for, not failed", (t) => {
    aws(t);
    const api = t.use(ec2);
    const net = network(api.state);
    const g = t.entity(InternetGateway, { region: REGION, vpc_id: net.vpc });
    g.create();
    const igw = g.state.internet_gateway_id ?? "";
    api.fault("POST /", 400, {
        times: 2,
        when: (req) => req.body.indexOf("Action=DescribeRouteTables") >= 0 && req.body.indexOf("RouteTableId.1") >= 0,
        body: `<?xml version="1.0" encoding="UTF-8"?>\n<Response><Errors><Error><Code>InvalidRouteTableID.NotFound</Code><Message>The routeTable ID does not exist</Message></Error></Errors><RequestID>r-1</RequestID></Response>`,
    });
    const rt = t.entity(RouteTable, { region: REGION, vpc_id: net.vpc, routes: [{ destination_cidr_block: "0.0.0.0/0", gateway_id: igw }], subnet_ids: [net.a] });
    rt.create();
    rt.waitReady();
    expect(api.state.tables.size).toBe(1);
    expect(api.state.tables.get(rt.state.route_table_id ?? "")?.routes.map((r) => r.destination)).toEqual(["10.0.0.0/16", "0.0.0.0/0"]);
}, { explore: false });
