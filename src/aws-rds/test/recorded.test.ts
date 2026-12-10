// An RDS instance and a subnet group against the real RDS, EC2, Price List
// and CloudWatch APIs, replayed from test/recordings/ on plain runs.
//
// The instance test creates a real db.t4g.micro PostgreSQL instance (20 GB
// gp3, single-AZ, no backups) and deletes it again: about 15 minutes and a
// few cents. Record again with:
//   set -a; . <file with AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY>; set +a
//   RDS_TEST_SUBNETS=<two default-VPC subnet IDs in different AZs, comma-separated> \
//     monk entity test --record --run recorded src/aws-rds
// then, in test/recordings/: replace the account ID with 123456789012, and
// the MasterUserPassword in the CreateDBInstance request body with REDACTED
// (the recorder keeps request bodies). Check that nothing is left:
//   aws rds describe-db-instances --db-instance-identifier monk-entities-test-rds-<suffix>
//   aws ec2 describe-security-groups --filters Name=group-name,Values=monk-entities-test-rds-<suffix>-sg
import { test, expect, Test } from "monk/test";
import { RDSInstance, RDSInstanceDefinition } from "../instance.ts";
import { DBSubnetGroup } from "../db-subnet-group.ts";

const RDS = "https://rds.us-east-1.amazonaws.com";
const EC2 = "https://ec2.us-east-1.amazonaws.com";
const PRICING = "https://api.pricing.us-east-1.amazonaws.com";
const CLOUDWATCH = "https://monitoring.us-east-1.amazonaws.com";

function live(t: Test) {
    t.recorded(RDS);
    t.recorded(EC2);
    t.recorded(PRICING);
    t.recorded(CLOUDWATCH);
    t.provider("aws", {
        Access: t.env("AWS_ACCESS_KEY_ID", "AKIAEXAMPLE", { secret: true }),
        Secret: t.env("AWS_SECRET_ACCESS_KEY", "secret", { secret: true }),
    });
}

/** A suffix for names: the time of a live run, the recorded one on replays. */
function suffix(t: Test): string {
    return t.env("RDS_TEST_SUFFIX", String(Date.now() % 100000000));
}

/** The JSON object an action printed, among other lines. */
function printed(output: string[]): any {
    const text = output.join("\n");
    return JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));
}

test("recorded: a PostgreSQL instance is created, changed, costed and deleted", (t) => {
    live(t);
    const id = `monk-entities-test-rds-${suffix(t)}`;
    const def: RDSInstanceDefinition = {
        region: "us-east-1",
        db_instance_identifier: id,
        db_instance_class: "db.t4g.micro",
        engine: "postgres",
        engine_version: "16",
        master_username: "monk",
        allocated_storage: 20,
        storage_type: "gp3",
        backup_retention_period: 0,
        multi_az: false,
        publicly_accessible: false,
        deletion_protection: false,
        auto_minor_version_upgrade: false,
        skip_final_snapshot: true,
        // A documentation range: the rules are made, nothing can use them.
        allowed_cidr_blocks: ["203.0.113.0/24"],
        tags: { purpose: "monk-entities-test" },
    };
    const db = t.entity(RDSInstance, def);
    db.create();
    expect(db.state.existing).toBe(false);
    expect(db.state.created_security_group_id ?? "").toMatch(/^sg-/);
    // Waits that sleep: the test's own waits don't when live.
    db.do("wait-status");
    db.waitReady(1);
    expect(db.state.db_instance_status).toBe("available");
    expect(db.state.endpoint_address ?? "").toContain(`${id}.`);
    expect(db.state.endpoint_port).toBe(5432);

    // One change made at once, and a tag.
    db.redefine({ ...def, auto_minor_version_upgrade: true, tags: { purpose: "monk-entities-test", stage: "updated" } });
    db.update();
    if (!t.exploring) expect(db.output.join("\n")).toContain("modifying RDS instance");
    db.do("wait-status");
    db.waitReady(1);

    db.do("get-instance-info");
    expect(db.output.join("\n")).toContain("Engine: postgres 16.");
    db.do("get-connection-info");
    expect(db.output.join("\n")).toContain(`PostgreSQL CLI: psql -h ${id}.`);

    db.do("costs");
    const amount = Number(printed(db.output).costs.month.amount);
    if (!t.exploring) {
        // 730 h of db.t4g.micro and 20 GB of gp3: about $14 a month.
        expect(amount > 10 && amount < 20).toBe(true);
    }
    db.do("get-cost-estimate");
    expect(db.output.join("\n")).toContain('"hourly_rate"');

    db.delete();
    db.do("wait-status", { status: "deleted" });
    db.waitDeleted(3);
    expect(!db.state.created_security_group_id).toBe(true);
});

test("recorded: a subnet group is created, changed and deleted", (t) => {
    live(t);
    const subnets = t.env("RDS_TEST_SUBNETS", "subnet-a,subnet-b,subnet-c").split(",");
    const name = `monk-entities-test-rds-subnets-${suffix(t)}`;
    const g = t.entity(DBSubnetGroup, { region: "us-east-1", db_subnet_group_name: name, subnet_ids: subnets.slice(0, 2), tags: { purpose: "monk-entities-test" } });
    g.create();
    g.waitReady();
    expect(g.state.existing).toBe(false);
    expect(g.state.vpc_id ?? "").toMatch(/^vpc-/);
    g.redefine({ region: "us-east-1", db_subnet_group_name: name, subnet_ids: subnets.slice(0, 3), db_subnet_group_description: "monk-entities test", tags: { purpose: "monk-entities-test" } });
    g.update();
    g.waitReady();
    g.waitDeleted();
});
