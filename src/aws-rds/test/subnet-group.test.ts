// Tests for the aws-rds subnet group and access list, run by
// `monk entity test src/aws-rds`, against the fakes in fake-rds.ts.
import { test, expect, Test } from "monk/test";
import { adoptionContract } from "../../monkec/test/adoption.ts";
import { DBSubnetGroup } from "../db-subnet-group.ts";
import { RDSAccessList } from "../access-list.ts";
import { rds, ec2, link, RDS, EC2, form } from "./fake-rds.ts";

function setup(t: Test) {
    t.provider("aws", { Access: "AKIAEXAMPLE", Secret: "secret" });
    const r = t.use(rds);
    const e = t.use(ec2);
    link(r.state, e.state);
    return { r, e };
}

const GROUP = { region: "us-east-1", db_subnet_group_name: "shop-subnets", subnet_ids: ["subnet-1", "subnet-2"], tags: { team: "shop" } };

test("a subnet group is created, updated and deleted", (t) => {
    const { r } = setup(t);
    const g = t.entity(DBSubnetGroup, GROUP);
    g.create();
    g.waitReady(5);
    expect(g.state.existing).toBe(false);
    expect(g.state.vpc_id).toBe("vpc-default");
    expect(g.state.subnet_group_status).toBe("Complete");
    expect(g.state.db_subnet_group_arn).toBe("arn:aws:rds:us-east-1:123456789012:subgrp:shop-subnets");
    const live = r.state.subnetGroups.get("shop-subnets")!;
    expect(live.description).toBe("shop-subnets");
    expect(live.tags.team).toBe("shop");
    expect(live.tags["monk.io/owner"]).toContain("db-subnet-group");

    g.update();
    if (!t.exploring) expect(r.state.changes).toEqual(["CreateDBSubnetGroup shop-subnets"]);
    g.redefine({ ...GROUP, subnet_ids: ["subnet-1", "subnet-3"], tags: { env: "prod" } });
    g.update();
    expect(live.subnets).toEqual(["subnet-1", "subnet-3"]);
    expect(live.tags).toEqual({ env: "prod", "monk.io/owner": live.tags["monk.io/owner"] });

    g.waitDeleted();
    expect(r.state.subnetGroups.has("shop-subnets")).toBe(false);
    // Deleting again is fine.
    g.delete();
});

test("a subnet group whose create answer was lost is this entity's own", (t) => {
    const { r } = setup(t);
    t.fault(`POST ${RDS}/`, "lost", { times: 1, when: (req) => form(req).Action === "CreateDBSubnetGroup" });
    const g = t.entity(DBSubnetGroup, GROUP);
    g.create();
    expect(g.state.existing).toBe(false);
    g.waitDeleted();
    expect(r.state.subnetGroups.has("shop-subnets")).toBe(false);
});

test("a subnet group someone else made is refused, and with adopt: true left alone", (t) => {
    const { r } = setup(t);
    r.state.subnetGroups.set("shop-subnets", { name: "shop-subnets", description: "theirs", subnets: ["subnet-9", "subnet-8"], tags: {} });
    expect(() => t.entity(DBSubnetGroup, GROUP).create()).toThrow(/adopt: true/);
    const g = t.entity(DBSubnetGroup, { ...GROUP, adopt: true });
    g.create();
    expect(g.state.existing).toBe(true);
    g.update();
    g.waitDeleted();
    expect(r.state.subnetGroups.get("shop-subnets")!.subnets).toEqual(["subnet-9", "subnet-8"]);
    if (!t.exploring) expect(r.state.changes).toEqual([]);
});

test("a subnet group in use isn't deleted until it is free", (t) => {
    const { r } = setup(t);
    const g = t.entity(DBSubnetGroup, GROUP);
    g.create();
    r.state.instances.set("db", { id: "db", subnetGroup: "shop-subnets", securityGroups: [] } as any);
    expect(() => g.delete()).toThrow(/still used by a DB instance/);
    r.state.instances.delete("db");
    g.waitDeleted();
});

test("an access list keeps a group's rules on its port, moves with the port, and removes them on delete", (t) => {
    const { e } = setup(t);
    e.state.groups.set("sg-db", { id: "sg-db", name: "db-sg", vpcId: "vpc-default", tags: {}, rules: [{ port: 22, cidrs: ["9.9.9.9/32"], groups: [] }] });
    e.state.groups.set("sg-app", { id: "sg-app", name: "app", vpcId: "vpc-default", tags: {}, rules: [] });
    const acl = t.entity(RDSAccessList, { region: "us-east-1", security_group_id: "sg-db", port: 5432, allowed_cidr_blocks: ["1.2.3.4"], allowed_security_group_names: ["app"] });
    acl.create();
    acl.waitReady(5);
    const g = e.state.groups.get("sg-db")!;
    expect(g.rules).toEqual([{ port: 22, cidrs: ["9.9.9.9/32"], groups: [] }, { port: 5432, cidrs: ["1.2.3.4/32"], groups: ["sg-app"] }]);
    // Running again changes nothing.
    acl.update();
    if (!t.exploring) expect(e.state.changes).toEqual(["AuthorizeSecurityGroupIngress 1.2.3.4/32,sg-app"]);
    acl.do("get-access-info");
    expect(acl.output.join("\n")).toContain("CIDR blocks: 1.2.3.4/32");
    expect(acl.output.join("\n")).toContain("Security groups: sg-app");
    // A rule added elsewhere is removed by sync-rules.
    g.rules[1].cidrs.push("8.8.8.8/32");
    acl.do("sync-rules");
    expect(g.rules[1].cidrs).toEqual(["1.2.3.4/32"]);

    acl.redefine({ region: "us-east-1", security_group_id: "sg-db", port: 3306, allowed_cidr_blocks: ["5.6.7.8/32"] });
    acl.update();
    expect(g.rules).toEqual([{ port: 22, cidrs: ["9.9.9.9/32"], groups: [] }, { port: 3306, cidrs: ["5.6.7.8/32"], groups: [] }]);

    acl.waitDeleted();
    expect(g.rules).toEqual([{ port: 22, cidrs: ["9.9.9.9/32"], groups: [] }]);
});

test("an access list needs its security group to exist", (t) => {
    setup(t);
    const acl = t.entity(RDSAccessList, { region: "us-east-1", security_group_id: "sg-none", port: 5432, allowed_cidr_blocks: ["1.2.3.4"] });
    expect(() => acl.create()).toThrow(/sg-none not found/);
    // Its group gone already, deleting has nothing to do.
    acl.delete();
});

test("an EC2 error says what failed", (t) => {
    const { e } = setup(t);
    e.state.groups.set("sg-db", { id: "sg-db", name: "db-sg", vpcId: "vpc-default", tags: {}, rules: [] });
    t.http.use(`POST ${EC2}/`, (req, next) => form(req).Action === "AuthorizeSecurityGroupIngress"
        ? { status: 400, body: "<Response><Errors><Error><Code>RulesPerSecurityGroupLimitExceeded</Code><Message>The maximum number of rules per security group has been reached.</Message></Error></Errors></Response>" }
        : next());
    const acl = t.entity(RDSAccessList, { region: "us-east-1", security_group_id: "sg-db", port: 5432, allowed_cidr_blocks: ["1.2.3.4"] });
    expect(() => acl.create()).toThrow(/AuthorizeSecurityGroupIngress failed: 400 RulesPerSecurityGroupLimitExceeded/);
});

// The adoption rule (doc/resilience.md): someone else's subnet group is
// refused without adopt: true, used as it is with it, and one whose create
// answer was lost is this entity's.
let contract: any;
adoptionContract("a DB subnet group", {
    entity: DBSubnetGroup,
    definition: GROUP,
    setup: (t) => { contract = setup(t); },
    foreign: (_t) => { contract.r.state.subnetGroups.set("shop-subnets", { name: "shop-subnets", description: "theirs", subnets: ["subnet-9", "subnet-8"], tags: {} }); },
    exists: (_t) => contract.r.state.subnetGroups.has("shop-subnets"),
    writes: (_t) => contract.r.state.changes.length,
    loseCreate: (t) => t.fault(`POST ${RDS}/`, "lost", { times: 1, when: (req) => form(req).Action === "CreateDBSubnetGroup" }),
});
