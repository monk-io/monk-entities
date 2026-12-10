// End-to-end: a public network run by Monk from e2e/network.yaml against the
// cluster's AWS credentials, in us-east-1: a VPC, two subnets, a security
// group, an internet gateway attached to the VPC, and a route table sending
// 0.0.0.0/0 to it for both subnets, wired by connection-target. Then the
// security group's web port is changed by an update. When the test ends the
// stack is deleted; each entity retries DependencyViolation while what uses
// it goes. None of it costs money.
//
//   monk entity test --e2e src/aws-ec2
import { e2e, expect } from "monk/e2e";
import { VPC } from "../vpc.ts";
import { Subnet } from "../subnet.ts";
import { SecurityGroup } from "../security-group.ts";
import { InternetGateway } from "../internet-gateway.ts";
import { RouteTable } from "../route-table.ts";

e2e("a public network is run, wired by connection-target, and its security group updated", (c) => {
    c.load("e2e/network.yaml", { vars: { web_port: "80" } });
    c.run("aws-ec2-e2e/stack", { wait: false });
    c.waitReady("aws-ec2-e2e/stack", { timeout: 900 });

    const vpc = c.entity(VPC, "aws-ec2-e2e/vpc");
    expect(vpc.ready).toBe(true);
    expect(vpc.state.existing ?? false).toBe(false);
    expect(vpc.state.state).toBe("available");
    expect(vpc.state.cidr_block).toBe("10.232.0.0/16");
    const vpcId = vpc.state.vpc_id ?? "";
    expect(vpcId).toMatch(/^vpc-/);

    const a = c.entity(Subnet, "aws-ec2-e2e/subnet-a");
    const b = c.entity(Subnet, "aws-ec2-e2e/subnet-b");
    expect(a.state.availability_zone).toBe("us-east-1a");
    expect(b.state.availability_zone).toBe("us-east-1b");
    expect(a.state.subnet_id ?? "").toMatch(/^subnet-/);

    const sg = c.entity(SecurityGroup, "aws-ec2-e2e/sg");
    expect(sg.ready).toBe(true);
    expect(sg.state.group_id ?? "").toMatch(/^sg-/);
    expect(sg.state.group_name).toBe(`monk-entities-test-e2e-${c.id}`);

    const igw = c.entity(InternetGateway, "aws-ec2-e2e/igw");
    expect(igw.state.vpc_id).toBe(vpcId);
    const igwId = igw.state.internet_gateway_id ?? "";
    expect(igwId).toMatch(/^igw-/);

    const rt = c.entity(RouteTable, "aws-ec2-e2e/public-rt");
    expect(rt.ready).toBe(true);
    expect(rt.state.route_table_id ?? "").toMatch(/^rtb-/);
    expect((rt.state.associations ?? []).map((x) => x.subnet_id).sort()).toEqual([a.state.subnet_id, b.state.subnet_id].sort());

    // HTTP becomes HTTPS: the update adds 443 and revokes 80.
    c.load("e2e/network.yaml", { vars: { web_port: "443" } });
    c.update("aws-ec2-e2e/stack");
    c.waitReady("aws-ec2-e2e/stack", { timeout: 600 });
    const updated = c.entity(SecurityGroup, "aws-ec2-e2e/sg");
    expect(updated.state.group_id).toBe(sg.state.group_id);
});
