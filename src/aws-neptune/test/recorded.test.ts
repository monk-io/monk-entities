// A Neptune cluster with one instance, its subnet and parameter groups and
// an access list, against the real AWS APIs; replayed from
// test/recordings/ on plain runs.
//
// Recording takes about 40 minutes and costs about $0.10 (one db.t4g.medium
// for under an hour; Neptune has no free tier). It needs two subnets in
// different availability zones of a VPC (the default VPC's will do):
//
//   set -a; . <file with AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY>; set +a
//   NEPTUNE_TEST_SUBNET_IDS=subnet-...,subnet-... \
//     monk entity test --record --run recorded src/aws-neptune
//
// then replace the account ID in test/recordings/ with 123456789012, and
// check that nothing named monk-entities-test-neptune is left:
//   aws neptune describe-db-clusters --query 'DBClusters[].DBClusterIdentifier'
//   aws ec2 describe-security-groups --filters Name=group-name,Values='neptune-monk-entities-test-*'
import { test, expect, Test } from "monk/test";
import { Cluster } from "../cluster.ts";
import { Instance } from "../instance.ts";
import { SubnetGroup } from "../subnet-group.ts";
import { ClusterParameterGroup } from "../cluster-parameter-group.ts";
import { NeptuneAccessList } from "../access-list.ts";
import { form } from "./fake-neptune.ts";

const RDS = "https://rds.us-east-1.amazonaws.com";
const EC2 = "https://ec2.us-east-1.amazonaws.com";
const PRICING = "https://api.pricing.us-east-1.amazonaws.com";
const CLOUDWATCH = "https://monitoring.us-east-1.amazonaws.com";
const NAME = "monk-entities-test-neptune";
const LIFECYCLE = "recorded: a cluster with an instance goes through its lifecycle";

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

function out(o: { output: string[] }): string {
    return o.output.join("\n");
}

// Replays hold no state: a read retried after a fault gets the next
// recorded answer, so what the test checks holds on the normal run only.
test(LIFECYCLE, (t) => {
    live(t);
    // A read sent again after a lost answer gets the next recorded answer,
    // which may show a resource the test has yet to create. Until its create
    // is sent, it doesn't exist, as on AWS.
    const NAMES = ["DBInstanceIdentifier", "DBClusterIdentifier", "DBClusterParameterGroupName", "DBSubnetGroupName"];
    const created = new Set<string>();
    t.http.use(`POST ${RDS}/`, (req, next) => {
        const p = form(req);
        const key = NAMES.map((n) => p[n] ? `${n}=${p[n]}` : "").filter((k) => k)[0] ?? "";
        if (p.Action.startsWith("Create")) created.add(key);
        const resp = next();
        if (t.live || !p.Action.startsWith("Describe") || p.Action === "DescribeDBClusterParameters" || !key || created.has(key) || resp.status !== 200) return resp;
        return { status: 404, headers: { "Content-Type": "text/xml" }, body: `<ErrorResponse><Error><Type>Sender</Type><Code>NotFound</Code><Message>${key} not found (yet)</Message></Error><RequestId>r-1</RequestId></ErrorResponse>` };
    });
    const subnets = t.env("NEPTUNE_TEST_SUBNET_IDS", "subnet-0916670a4b4c5000f,subnet-007e53f7c49eadca4").split(",");
    const tags = { purpose: "monk-entities-test" };

    const subnetGroup = t.entity(SubnetGroup, { region: "us-east-1", db_subnet_group_name: NAME, subnet_ids: subnets, tags });
    subnetGroup.create();
    subnetGroup.waitReady();
    if (!t.exploring) expect(subnetGroup.state.existing).toBe(false);
    if (!t.exploring) expect(subnetGroup.state.vpc_id).toMatch(/^vpc-/);

    const params = t.entity(ClusterParameterGroup, {
        region: "us-east-1",
        db_cluster_parameter_group_name: NAME,
        db_parameter_group_family: "neptune1.4",
        parameters: { neptune_query_timeout: "60000" },
        tags,
    });
    params.create();
    params.waitReady();
    params.do("list-parameters");
    if (!t.exploring) expect(out(params)).toContain("neptune_query_timeout\n   Value: 60000");

    const cluster = t.entity(Cluster, {
        region: "us-east-1",
        db_cluster_identifier: NAME,
        engine_version: "1.4.8.0",
        db_subnet_group_name: NAME,
        db_cluster_parameter_group_name: NAME,
        backup_retention_period: 1,
        skip_final_snapshot: true,
        tags,
    });
    cluster.create();
    if (!t.exploring) expect(cluster.state.existing).toBe(false);
    if (!t.exploring) expect(cluster.state.created_security_group_id).toMatch(/^sg-/);
    if (!t.exploring) expect(cluster.state.vpc_id).toBe(subnetGroup.state.vpc_id);
    // Waits that sleep: the test's own waits don't when live.
    cluster.do("wait-status");
    cluster.waitReady(1);
    if (!t.exploring) expect(cluster.state.status).toBe("available");
    if (!t.exploring) expect(cluster.state.endpoint).toMatch(new RegExp(`^${NAME}\\.cluster-[a-z0-9]+\\.us-east-1\\.neptune\\.amazonaws\\.com$`));
    if (!t.exploring) expect(cluster.state.reader_endpoint).toMatch(/\.cluster-ro-/);
    if (!t.exploring) expect(cluster.state.port).toBe(8182);

    const access = t.entity(NeptuneAccessList, {
        region: "us-east-1",
        security_group_id: cluster.state.created_security_group_id ?? "",
        port: 8182,
        allowed_cidr_blocks: ["10.0.0.0/16"],
    });
    access.create();
    if (!t.exploring) expect(access.state.allowed_cidrs).toEqual(["10.0.0.0/16"]);
    access.redefine({ ...access.definition, allowed_cidr_blocks: ["10.1.0.0/16", "10.2.0.1"] });
    access.update();
    if (!t.exploring) expect([...(access.state.allowed_cidrs ?? [])].sort()).toEqual(["10.1.0.0/16", "10.2.0.1/32"]);

    const instance = t.entity(Instance, {
        region: "us-east-1",
        db_instance_identifier: `${NAME}-1`,
        db_cluster_identifier: NAME,
        db_instance_class: "db.t4g.medium",
        tags,
    });
    instance.create();
    if (!t.exploring) expect(instance.state.existing).toBe(false);
    instance.do("wait-status");
    instance.waitReady(1);
    if (!t.exploring) expect(instance.state.status).toBe("available");
    if (!t.exploring) expect(instance.state.endpoint_address).toMatch(new RegExp(`^${NAME}-1\\.[a-z0-9]+\\.us-east-1\\.neptune\\.amazonaws\\.com$`));
    if (!t.exploring) expect(instance.state.endpoint_port).toBe(8182);
    if (!t.exploring) expect(instance.state.is_cluster_writer).toBe(true);

    cluster.redefine({ ...cluster.definition, backup_retention_period: 2, tags: { ...tags, stage: "updated" } });
    cluster.update();
    if (!t.exploring) expect(out(cluster)).toContain("Modifying Neptune cluster");
    cluster.do("wait-status");

    cluster.do("get-info");
    if (!t.exploring) expect(out(cluster)).toContain(`Instances: ${NAME}-1 (writer)`);
    cluster.do("list-instances");
    if (!t.exploring) expect(out(cluster)).toContain("Class: db.t4g.medium");
    instance.do("get-info");
    if (!t.exploring) expect(out(instance)).toContain("Is Writer: true");
    instance.do("get-logs");

    instance.do("costs");
    // db.t4g.medium in us-east-1: $0.093 an hour.
    if (!t.exploring) expect(JSON.parse(instance.output[instance.output.length - 1])).toEqual({ type: "aws-neptune-instance", costs: { month: { amount: "67.89", currency: "USD" } } });
    instance.do("get-cost-estimate");
    if (!t.exploring) expect(out(instance)).toContain("Prices: AWS Price List API");
    cluster.do("costs");
    if (!t.exploring) expect(JSON.parse(cluster.output[cluster.output.length - 1]).costs.month.error).toBe(undefined);
    cluster.do("get-cost-estimate");
    if (!t.exploring) expect(out(cluster)).toContain("Storage: $0.100/GB-month");

    access.delete();
    if (!t.exploring) expect(access.state.allowed_cidrs).toEqual([]);

    instance.delete();
    instance.do("wait-status", { status: "deleted" });
    instance.waitDeleted(2);
    cluster.delete();
    cluster.do("wait-status", { status: "deleted" });
    cluster.waitDeleted(2);
    params.delete();
    subnetGroup.delete();
});

test("recorded: a cluster that can't start says so", (t) => {
    t.recorded(RDS, { from: LIFECYCLE });
    t.recorded(EC2, { from: LIFECYCLE });
    t.provider("aws", { Access: "AKIAEXAMPLE", Secret: "secret" });
    t.http.use(`POST ${RDS}/`, (req, next) => {
        const resp = next();
        if (form(req).Action !== "DescribeDBClusters" || resp.status !== 200) return resp;
        return { ...resp, body: (resp.body ?? "").replace(/<Status>creating<\/Status>/, "<Status>incompatible-parameters</Status>") };
    });
    const subnetGroup = t.entity(SubnetGroup, { region: "us-east-1", db_subnet_group_name: NAME, subnet_ids: ["subnet-0916670a4b4c5000f", "subnet-007e53f7c49eadca4"], tags: { purpose: "monk-entities-test" } });
    subnetGroup.create();
    subnetGroup.waitReady();
    const params = t.entity(ClusterParameterGroup, { region: "us-east-1", db_cluster_parameter_group_name: NAME, db_parameter_group_family: "neptune1.4", parameters: { neptune_query_timeout: "60000" }, tags: { purpose: "monk-entities-test" } });
    params.create();
    params.waitReady();
    params.do("list-parameters");
    const cluster = t.entity(Cluster, {
        region: "us-east-1",
        db_cluster_identifier: NAME,
        engine_version: "1.4.8.0",
        db_subnet_group_name: NAME,
        db_cluster_parameter_group_name: NAME,
        backup_retention_period: 1,
        skip_final_snapshot: true,
        tags: { purpose: "monk-entities-test" },
    });
    cluster.create();
    expect(() => cluster.checkReadiness()).toThrow(/is incompatible-parameters/);
}, { explore: false });
