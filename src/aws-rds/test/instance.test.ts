// Tests for the aws-rds instance, run by `monk entity test src/aws-rds`,
// against the fakes in fake-rds.ts.
import { test, expect, Test, dropped } from "monk/test";
import { adoptionContract } from "../../monkec/test/adoption.ts";
import { RDSInstance, RDSInstanceDefinition } from "../instance.ts";
import { RDSAccessList } from "../access-list.ts";
import { rds, ec2, link, pricing, cloudwatch, RDS, EC2, form, rdsFail } from "./fake-rds.ts";

const DB: RDSInstanceDefinition = {
    region: "us-east-1",
    db_instance_identifier: "shop-db",
    db_instance_class: "db.t4g.micro",
    engine: "postgres",
    engine_version: "16",
    master_username: "shop",
    allocated_storage: 20,
    storage_type: "gp3",
    backup_retention_period: 0,
    publicly_accessible: false,
    deletion_protection: false,
    tags: { team: "shop" },
};

function setup(t: Test) {
    t.provider("aws", { Access: "AKIAEXAMPLE", Secret: "secret" });
    const r = t.use(rds);
    const e = t.use(ec2);
    link(r.state, e.state);
    return { r, e };
}

test("an instance is created with its own security group and a generated password, and is ready once available", (t) => {
    const { r, e } = setup(t);
    const db = t.entity(RDSInstance, DB);
    db.create();
    expect(db.state.existing).toBe(false);
    expect(db.state.db_instance_status).toBe("creating");
    db.waitReady(20);
    expect(db.state.db_instance_status).toBe("available");
    expect(db.state.endpoint_address).toBe("shop-db.abc123.us-east-1.rds.amazonaws.com");
    expect(db.state.endpoint_port).toBe(5432);
    expect(db.state.db_instance_arn).toBe("arn:aws:rds:us-east-1:123456789012:db:shop-db");

    const inst = r.state.instances.get("shop-db")!;
    expect(inst.engine).toBe("postgres");
    expect(inst.tags.team).toBe("shop");
    expect(inst.tags["monk.io/owner"]).toContain("rds-instance");
    // The password is generated, fit for RDS, and in neither state nor output.
    expect(inst.password).toMatch(/^[A-Za-z0-9]{20}$/);
    expect(JSON.stringify(db.state)).not.toContain(inst.password);
    expect(db.output.join("\n")).not.toContain(inst.password);

    // Its security group is its own, named after it, tagged, and holds no rules.
    const sg = e.state.groups.get(db.state.created_security_group_id!)!;
    expect(sg.name).toBe("shop-db-sg");
    expect(sg.tags["monk.io/owner"]).toBe(inst.tags["monk.io/owner"]);
    expect(sg.rules).toEqual([]);
    expect(db.state.created_security_group_existing).toBe(false);
    expect(inst.securityGroups).toEqual([sg.id]);
    if (!t.exploring) expect(r.state.changes).toEqual(["CreateDBInstance shop-db"]);
});

test("the master password comes from the Monk secret when it holds one", (t) => {
    const { r } = setup(t);
    const db = t.entity(RDSInstance, { ...DB, password_secret_ref: "shop-db-password" });
    db.secret("shop-db-password", "given-Passw0rd");
    db.create();
    expect(r.state.instances.get("shop-db")!.password).toBe("given-Passw0rd");
});

test("a bad identifier or too little storage fails before any call", (t) => {
    const { r } = setup(t);
    expect(() => t.entity(RDSInstance, { ...DB, db_instance_identifier: "1db" }).create()).toThrow(/Invalid DB instance identifier/);
    expect(() => t.entity(RDSInstance, { ...DB, db_instance_identifier: "a--b" }).create()).toThrow(/Invalid DB instance identifier/);
    expect(() => t.entity(RDSInstance, { ...DB, allocated_storage: 10 }).create()).toThrow(/at least 20GB/);
    expect(r.state.instances.size).toBe(0);
});

test("an instance someone else made is refused, and with adopt: true is never modified, its password never reset, never deleted", (t) => {
    const { r } = setup(t);
    const other = t.entity(RDSInstance, { ...DB, password_secret_ref: "theirs" });
    other.secret("theirs", "their-Passw0rd");
    other.create();
    other.waitReady(20);
    // Someone else's: not tagged as this entity's.
    const inst = r.state.instances.get("shop-db")!;
    inst.tags = { owner: "someone-else" };
    const before = r.state.changes.length;

    expect(() => t.entity(RDSInstance, DB).create()).toThrow(/adopt: true/);
    const db = t.entity(RDSInstance, { ...DB, db_instance_class: "db.m5.large", allocated_storage: 100, tags: { team: "mine" }, adopt: true });
    db.create();
    expect(db.state.existing).toBe(true);
    db.do("costs");
    expect(JSON.parse(db.output[db.output.length - 1]).costs.month.amount).toBe("0");
    expect(db.state.endpoint_address).toBe("shop-db.abc123.us-east-1.rds.amazonaws.com");
    expect(db.state.created_security_group_id).toBe(undefined);
    db.waitReady(5);
    db.update();
    expect(() => db.do("update-password")).toThrow(/existed before/);
    db.waitDeleted();
    expect(r.state.changes.slice(before)).toEqual([]);
    expect(inst.password).toBe("their-Passw0rd");
    expect(inst.instanceClass).toBe("db.t4g.micro");
    expect(inst.tags).toEqual({ owner: "someone-else" });
    expect(r.state.instances.has("shop-db")).toBe(true);
});

// The adoption rule (doc/resilience.md): someone else's instance is refused
// without adopt: true, used as it is with it, and one whose create answer
// was lost is this entity's.
let contract: any;
adoptionContract("an RDS instance", {
    entity: RDSInstance,
    definition: DB,
    setup: (t) => { contract = setup(t); },
    foreign: (t) => {
        const other = t.entity(RDSInstance, { ...DB, password_secret_ref: "theirs", auto_create_security_group: false });
        other.secret("theirs", "their-Passw0rd");
        other.create();
        contract.r.state.instances.get("shop-db")!.tags = { owner: "someone-else" };
    },
    exists: (_t) => contract.r.state.instances.has("shop-db"),
    writes: (_t) => contract.r.state.changes.length + contract.e.state.changes.length,
    loseCreate: (t) => t.fault(`POST ${RDS}/`, "lost", { times: 1, when: (req) => form(req).Action === "CreateDBInstance" }),
});

test("an instance whose create answer was lost is this entity's own, not adopted", (t) => {
    const { r } = setup(t);
    t.fault(`POST ${RDS}/`, "lost", { times: 1, when: (req) => form(req).Action === "CreateDBInstance" });
    const db = t.entity(RDSInstance, DB);
    db.create();
    expect(db.state.existing).toBe(false);
    expect(!!db.state.created_security_group_id).toBe(true);
    if (!t.exploring) expect(r.state.changes).toEqual(["CreateDBInstance shop-db"]);
    db.waitReady(20);
    db.waitDeleted();
    expect(r.state.instances.size).toBe(0);
});

test("create run again after a failed step finds its own instance and security group", (t) => {
    const { r, e } = setup(t);
    // The create's answer is lost, and RDS can't be asked for a while: the step fails and keeps no state.
    let down = false;
    t.http.use(`POST ${RDS}/`, (req, next) => {
        const action = form(req).Action;
        if (action === "CreateDBInstance") {
            next();
            down = true;
            return dropped("lost");
        }
        if (down && action === "DescribeDBInstances") return rdsFail(400, "InternalFailure", "try later");
        return next();
    });
    const db = t.entity(RDSInstance, DB);
    expect(() => db.create()).toThrow();
    expect(!!db.state.created_security_group_id).toBe(false);
    down = false;
    // The next run finds both by name and owner tag: they are its own.
    db.create();
    expect(db.state.existing).toBe(false);
    expect(db.state.created_security_group_id).toBe("sg-0001");
    expect(db.state.created_security_group_existing).toBe(false);
    expect(e.state.groups.size).toBe(1);
    expect(r.state.instances.size).toBe(1);
    db.waitReady(20);
    db.waitDeleted(20);
    expect(e.state.groups.size).toBe(0);
});

test("update changes only what differs, once the instance is available, and brings tags to the definition", (t) => {
    const { r } = setup(t);
    const db = t.entity(RDSInstance, DB);
    db.create();
    // Nothing differs: engine_version 16 matches 16.4.
    db.update();
    const inst = r.state.instances.get("shop-db")!;
    expect(inst.engineVersion).toBe("16.4");
    expect(r.state.changes.filter((c) => c.startsWith("ModifyDBInstance"))).toEqual([]);

    db.redefine({ ...DB, db_instance_class: "db.m5.large", allocated_storage: 50, backup_retention_period: 1, preferred_maintenance_window: "Mon:03:00-Mon:04:00", tags: { env: "prod" } });
    db.update();
    if (!t.exploring) {
        expect(r.state.changes.filter((c) => c.startsWith("ModifyDBInstance"))).toEqual([
            "ModifyDBInstance shop-db DBInstanceClass,AllocatedStorage,BackupRetentionPeriod,PreferredMaintenanceWindow",
        ]);
    }
    expect(db.state.db_instance_status).toBe("modifying");
    // Changes waiting to be applied count as made: no second modify.
    db.update();
    expect(r.state.changes.filter((c) => c.startsWith("ModifyDBInstance")).length).toBe(1);
    db.waitReady(20);
    expect(inst.instanceClass).toBe("db.m5.large");
    expect(inst.storage).toBe(50);
    expect(inst.tags.env).toBe("prod");
    expect("team" in inst.tags).toBe(false);
    expect(inst.tags["monk.io/owner"]).toContain("rds-instance");
    expect(db.output.join("\n")).not.toContain(inst.password);
});

test("storage is never shrunk, and a new major version is allowed explicitly", (t) => {
    const { r } = setup(t);
    const db = t.entity(RDSInstance, { ...DB, allocated_storage: 50 });
    db.create();
    db.waitReady(20);
    db.redefine({ ...DB, allocated_storage: 30, engine_version: "17" });
    db.update();
    const inst = r.state.instances.get("shop-db")!;
    expect(db.output.join("\n")).toContain("can't shrink storage");
    db.waitReady(20);
    expect(inst.storage).toBe(50);
    expect(inst.engineVersion).toBe("17");
});

test("an instance deleted behind Monk's back is made again on update", (t) => {
    const { r } = setup(t);
    const db = t.entity(RDSInstance, DB);
    db.create();
    r.state.instances.delete("shop-db");
    // (update runs when the definition changed)
    db.redefine({ ...DB, tags: { team: "shop", v: "2" } });
    db.update();
    expect(r.state.instances.has("shop-db")).toBe(true);
    db.waitReady(20);
});

test("delete removes the instance, then its security group once nothing holds it", (t) => {
    const { r, e } = setup(t);
    const db = t.entity(RDSInstance, DB);
    db.create();
    db.waitReady(20);
    const sg = db.state.created_security_group_id!;
    db.delete();
    expect(r.state.instances.get("shop-db")!.status).toBe("deleting");
    // Not deleted while the instance is going, nor while its group is held.
    if (!t.exploring) expect(() => db.checkDeleted()).toThrow();
    db.waitDeleted(20);
    expect(r.state.instances.size).toBe(0);
    expect(e.state.groups.has(sg)).toBe(false);
    expect(!db.state.created_security_group_id).toBe(true);
    expect(r.state.snapshots.size).toBe(0);
    if (!t.exploring) expect(r.state.changes).toEqual(["CreateDBInstance shop-db", "DeleteDBInstance shop-db"]);
});

test("delete with skip_final_snapshot false leaves a final snapshot", (t) => {
    const { r } = setup(t);
    const db = t.entity(RDSInstance, { ...DB, skip_final_snapshot: false, final_db_snapshot_identifier: "shop-db-last" });
    db.create();
    db.waitReady(20);
    db.waitDeleted(20);
    expect(r.state.snapshots.has("shop-db-last")).toBe(true);
});

test("an instance with deletion protection says how to delete it", (t) => {
    setup(t);
    const db = t.entity(RDSInstance, { ...DB, deletion_protection: true });
    db.create();
    db.waitReady(20);
    expect(() => db.delete()).toThrow(/deletion_protection: false/);
});

test("a delete resent after its answer was lost counts as done", (t) => {
    const { r } = setup(t);
    const db = t.entity(RDSInstance, DB);
    db.create();
    db.waitReady(20);
    t.fault(`POST ${RDS}/`, "lost", { times: 1, when: (req) => form(req).Action === "DeleteDBInstance" });
    db.waitDeleted(20);
    expect(r.state.instances.size).toBe(0);
});

test("given security groups are used as they are and no group is made", (t) => {
    const { r, e } = setup(t);
    e.state.groups.set("sg-app", { id: "sg-app", name: "app", vpcId: "vpc-default", tags: {}, rules: [] });
    const db = t.entity(RDSInstance, { ...DB, vpc_security_group_ids: ["sg-app"] });
    db.create();
    db.waitReady(20);
    expect(r.state.instances.get("shop-db")!.securityGroups).toEqual(["sg-app"]);
    expect(db.state.created_security_group_id).toBe(undefined);
    db.update();
    db.waitDeleted(20);
    expect(e.state.groups.has("sg-app")).toBe(true);
});

test("a security group of the same name made by someone else is refused, and with adopt: true used but not changed or deleted", (t) => {
    const { e } = setup(t);
    e.state.groups.set("sg-theirs", { id: "sg-theirs", name: "shop-db-sg", vpcId: "vpc-default", tags: {}, rules: [{ port: 5432, cidrs: ["10.0.0.0/8"], groups: [] }] });
    expect(() => t.entity(RDSInstance, { ...DB, allowed_cidr_blocks: ["1.2.3.4"] }).create()).toThrow(/security group shop-db-sg.*adopt: true/);
    expect(e.state.groups.size).toBe(1);
    const db = t.entity(RDSInstance, { ...DB, allowed_cidr_blocks: ["1.2.3.4"], adopt: true });
    db.create();
    expect(db.state.existing).toBe(false);
    expect(db.state.created_security_group_id).toBe("sg-theirs");
    expect(db.state.created_security_group_existing).toBe(true);
    db.waitReady(20);
    db.waitDeleted(20);
    expect(e.state.groups.get("sg-theirs")!.rules).toEqual([{ port: 5432, cidrs: ["10.0.0.0/8"], groups: [] }]);
});

test("allowed_cidr_blocks keeps the group's rules on the port; without it the rules are left to an access list", (t) => {
    const { e } = setup(t);
    const db = t.entity(RDSInstance, { ...DB, allowed_cidr_blocks: ["1.2.3.4", "10.0.0.0/16"] });
    db.create();
    const sg = db.state.created_security_group_id!;
    expect(e.state.groups.get(sg)!.rules).toEqual([{ port: 5432, cidrs: ["1.2.3.4/32", "10.0.0.0/16"], groups: [] }]);
    db.waitReady(20);
    db.redefine({ ...DB, allowed_cidr_blocks: ["10.0.0.0/16"] });
    db.update();
    expect(e.state.groups.get(sg)!.rules).toEqual([{ port: 5432, cidrs: ["10.0.0.0/16"], groups: [] }]);

    // Without allowed_*, an access list keeps the rules, and the instance leaves them alone.
    db.redefine(DB);
    db.update();
    const acl = t.entity(RDSAccessList, { region: "us-east-1", security_group_id: sg, port: 5432, allowed_cidr_blocks: ["5.6.7.8/32"] });
    acl.create();
    acl.waitReady(5);
    expect(e.state.groups.get(sg)!.rules).toEqual([{ port: 5432, cidrs: ["5.6.7.8/32"], groups: [] }]);
    db.redefine({ ...DB, tags: { team: "other" } });
    db.update();
    expect(e.state.groups.get(sg)!.rules).toEqual([{ port: 5432, cidrs: ["5.6.7.8/32"], groups: [] }]);
});

test("wait-status waits for a status, or for the instance to be gone", (t) => {
    const { r } = setup(t);
    r.state.ticks = 5;
    const db = t.entity(RDSInstance, DB);
    db.create();
    db.do("wait-status");
    expect(db.state.db_instance_status).toBe("available");
    expect(db.output.join("\n")).toContain("RDS instance shop-db: available");
    db.delete();
    db.do("wait-status", { status: "deleted" });
    expect(r.state.instances.size).toBe(0);
    db.waitDeleted(3);
    expect(() => db.do("wait-status")).toThrow(/not found/);
});

test("wait-status gives up after its timeout", (t) => {
    const { r } = setup(t);
    r.state.ticks = 1000;
    const db = t.entity(RDSInstance, DB);
    db.create();
    expect(() => db.do("wait-status", { timeout: "1" })).toThrow(/still creating after 1 minutes/);
}, { explore: false });

test("an instance that fails to come up fails readiness", (t) => {
    const { r } = setup(t);
    const db = t.entity(RDSInstance, DB);
    db.create();
    r.state.instances.get("shop-db")!.status = "incompatible-network";
    r.state.instances.get("shop-db")!.busy = 100;
    expect(() => db.checkReadiness()).toThrow(/incompatible-network/);
});

test("update waits for a busy instance before changing it", (t) => {
    const { r } = setup(t);
    r.state.ticks = 4;
    const db = t.entity(RDSInstance, DB);
    db.create();
    db.redefine({ ...DB, deletion_protection: true });
    db.update();
    expect(r.state.instances.get("shop-db")!.deletionProtection).toBe(true);
    expect(db.output.join("\n")).toContain("waiting for it to be available");
});

test("update-password sets the password from the secret, and rotate=true makes a new one", (t) => {
    const { r } = setup(t);
    const db = t.entity(RDSInstance, DB);
    db.create();
    db.waitReady(20);
    const first = r.state.instances.get("shop-db")!.password;
    db.do("update-password");
    expect(r.state.instances.get("shop-db")!.password).toBe(first);
    db.waitReady(20);
    db.do("update-password", { rotate: "true" });
    const second = r.state.instances.get("shop-db")!.password;
    expect(second).not.toBe(first);
    expect(second).toMatch(/^[A-Za-z0-9]{20}$/);
    expect(db.output.join("\n")).not.toContain(second);
});

test("info actions print the instance and how to connect, never the password", (t) => {
    const { r } = setup(t);
    const db = t.entity(RDSInstance, { ...DB, db_name: "shop" });
    db.create();
    db.waitReady(20);
    const password = r.state.instances.get("shop-db")!.password;
    db.do("get-instance-info");
    let out = db.output.join("\n");
    expect(out).toContain("Status: available");
    expect(out).toContain("Engine: postgres 16.4");
    expect(out).toContain("Storage: 20GB (gp3)");
    db.do("get-connection-info");
    out = db.output.join("\n");
    expect(out).toContain("Host: shop-db.abc123.us-east-1.rds.amazonaws.com");
    expect(out).toContain("psql -h shop-db.abc123.us-east-1.rds.amazonaws.com -p 5432 -U shop -d shop");
    expect(out).toContain("Monk secret shop-db-master-password");
    expect(out).not.toContain(password);
    db.do("get-backup-info");
    expect(db.output.join("\n")).toContain("Automated Backups: Disabled");
});

test("snapshots are created, listed, described, restored from and deleted", (t) => {
    const { r } = setup(t);
    const db = t.entity(RDSInstance, DB);
    db.create();
    db.waitReady(20);
    db.do("create-snapshot", { snapshot_id: "shop-db-before" });
    if (!t.exploring) expect(r.state.snapshots.get("shop-db-before")!.status).toBe("creating");
    expect(() => db.do("create-snapshot", { snapshot_id: "shop-db-before" })).toThrow(/already exists/);
    db.do("describe-snapshot", { snapshot_id: "shop-db-before" });
    expect(db.output.join("\n")).toContain("Status: available");
    db.do("list-snapshots");
    expect(db.output.join("\n")).toContain("- shop-db-before: available");

    db.do("restore", { snapshot_id: "shop-db-before", target_id: "shop-db-copy" });
    expect(r.state.instances.get("shop-db-copy")!.tags.RestoredFrom).toBe("shop-db-before");
    expect(() => db.do("restore", { snapshot_id: "shop-db-before", target_id: "shop-db-copy" })).toThrow(/already exists/);
    db.do("get-restore-status", { instance_id: "shop-db-copy" });
    expect(db.output.join("\n")).toContain("Instance shop-db-copy:");

    db.do("delete-snapshot", { snapshot_id: "shop-db-before" });
    expect(r.state.snapshots.has("shop-db-before")).toBe(false);
    expect(() => db.do("delete-snapshot", { snapshot_id: "shop-db-before" })).toThrow(/not found/);
    expect(() => db.do("describe-snapshot")).toThrow(/snapshot_id/);
});

test("automated snapshots can't be deleted", (t) => {
    const { r } = setup(t);
    const db = t.entity(RDSInstance, DB);
    db.create();
    r.state.snapshots.set("rds:shop-db-2026-12-10", { id: "rds:shop-db-2026-12-10", instance: "shop-db", status: "available", type: "automated", created: "2026-12-10T05:00:00Z" });
    expect(() => db.do("delete-snapshot", { snapshot_id: "rds:shop-db-2026-12-10" })).toThrow(/Automated snapshots/);
});

/** The amount the costs action reported. */
function monthly(output: string[]): { amount: string; currency: string; error?: string } {
    const line = output.find((l) => l.trim().startsWith("{"));
    if (!line) throw new Error(`costs printed no JSON: ${output.join("\n")}`);
    return JSON.parse(line).costs.month;
}

test("costs: instance hours and storage from the Price List API", (t) => {
    setup(t);
    const prices = t.use(pricing);
    t.use(cloudwatch);
    const db = t.entity(RDSInstance, DB);
    db.do("costs");
    expect(monthly(db.output)).toEqual({ amount: "0", currency: "USD" });
    db.create();
    db.waitReady(20);
    db.do("costs");
    // 730 h at $0.016 + 20 GB gp3 at $0.115
    expect(monthly(db.output)).toEqual({ amount: "13.98", currency: "USD" });
    if (!t.exploring) {
        expect(prices.state.requests[0]).toEqual({ regionCode: "us-east-1", instanceType: "db.t4g.micro", deploymentOption: "Single-AZ", databaseEngine: "PostgreSQL" });
        expect(prices.state.requests[1]).toEqual({ regionCode: "us-east-1", productFamily: "Database Storage", volumeType: "General Purpose-GP3", deploymentOption: "Single-AZ", databaseEngine: "PostgreSQL" });
    }
    db.do("get-cost-estimate");
    const est = JSON.parse(db.output.join("\n").replace(/^[\s\S]*?RDS Cost Estimate:\n/, ""));
    expect(est.summary.estimated_monthly_cost_usd).toBe(13.98);
    expect(est.instance_costs.hourly_rate).toBe(0.016);
    expect(est.storage_costs.rate_per_gb_month).toBe(0.115);
});

test("costs: Multi-AZ prices, and billed backup storage from CloudWatch", (t) => {
    setup(t);
    t.use(pricing);
    const cw = t.use(cloudwatch);
    cw.state.averages.TotalBackupStorageBilled = 10 * 1073741824;
    const db = t.entity(RDSInstance, { ...DB, multi_az: true, backup_retention_period: 7 });
    db.create();
    db.waitReady(20);
    db.do("costs");
    // 730 h at $0.032 + 20 GB at $0.23 + 10 GB backups at $0.095
    expect(monthly(db.output)).toEqual({ amount: "28.91", currency: "USD" });
});

test("costs: no instance price says so with amount 0; storage falls back to list prices", (t) => {
    setup(t);
    t.use(pricing);
    t.use(cloudwatch);
    const db = t.entity(RDSInstance, { ...DB, db_instance_class: "db.x9.huge" });
    db.create();
    db.waitReady(20);
    db.do("costs");
    const m = monthly(db.output);
    expect(m.amount).toBe("0");
    expect(m.error).toContain("no price for db.x9.huge");
    expect(() => db.do("get-cost-estimate")).toThrow(/no instance price/);
});

test("an RDS error says what failed", (t) => {
    setup(t);
    t.http.use(`POST ${RDS}/`, (req, next) => form(req).Action === "CreateDBInstance" ? rdsFail(400, "InvalidParameterCombination", "RDS does not support creating a DB instance with the following combination") : next());
    const db = t.entity(RDSInstance, DB);
    expect(() => db.create()).toThrow(/CreateDBInstance failed: 400 InvalidParameterCombination: RDS does not support/);
});

test("EC2 is asked in the instance's region", (t) => {
    setup(t);
    const db = t.entity(RDSInstance, DB);
    db.create();
    expect(t.http.requests().some((r) => r.includes(EC2))).toBe(true);
});

test("a generated password's secret is removed with the instance, unless a final snapshot keeps it", (t) => {
    setup(t);
    const db = t.entity(RDSInstance, DB);
    db.create();
    db.waitReady(20);
    expect(db.state.password_generated).toBe(true);
    db.waitDeleted(20);
    expect(db.output.join("\n")).toContain("removed Monk secret");
    expect(db.state.password_generated).toBeFalsy();

    const kept = t.entity(RDSInstance, { ...DB, db_instance_identifier: "shop-db-2", skip_final_snapshot: false });
    kept.create();
    kept.waitReady(20);
    kept.waitDeleted(20);
    expect(kept.output.join("\n")).toContain("kept Monk secret");
});

test("a password the user put in the secret stays when the instance is deleted", (t) => {
    setup(t);
    const db = t.entity(RDSInstance, { ...DB, password_secret_ref: "shop-db-password" });
    db.secret("shop-db-password", "given-Passw0rd");
    db.create();
    db.waitReady(20);
    expect(db.state.password_generated).toBeFalsy();
    db.waitDeleted(20);
    expect(db.output.join("\n")).not.toContain("removed Monk secret");
});
