// Tests for the aws-neptune entities, run by `monk entity test src/aws-neptune`,
// against the fake Neptune (RDS) and EC2 APIs in fake-neptune.ts.
import { test, expect, json, Test } from "monk/test";
import { adoptionContract } from "../../monkec/test/adoption.ts";
import { Cluster } from "../cluster.ts";
import { Instance } from "../instance.ts";
import { SubnetGroup } from "../subnet-group.ts";
import { ClusterParameterGroup } from "../cluster-parameter-group.ts";
import { NeptuneAccessList } from "../access-list.ts";
import { useNeptune, form, product, RDS, PRICING, CLOUDWATCH } from "./fake-neptune.ts";

const REGION = "us-east-1";

/** The last line an action printed: costs' JSON comes after any retry messages. */
function last(o: { output: string[] }): string {
    return o.output[o.output.length - 1] ?? "";
}
const OWNER = "monk.io/owner";

function cluster(t: Test, extra: Record<string, unknown> = {}) {
    return t.entity(Cluster, {
        region: REGION,
        db_cluster_identifier: "graph",
        engine_version: "1.4.8.0",
        backup_retention_period: 1,
        tags: { team: "data" },
        ...extra,
    });
}

function instance(t: Test, extra: Record<string, unknown> = {}) {
    return t.entity(Instance, {
        region: REGION,
        db_instance_identifier: "graph-1",
        db_cluster_identifier: "graph",
        db_instance_class: "db.t4g.medium",
        ...extra,
    });
}

/** Price List and CloudWatch answers for cost tests. */
function prices(t: Test, metrics: Record<string, number> = {}) {
    t.http.handle(`POST ${PRICING}/`, (req) => {
        const body = JSON.parse(req.body);
        const filter = (field: string) => body.Filters.find((f: any) => f.Field === field)?.Value;
        if (filter("instanceType") === "db.t4g.medium") {
            return json(200, { PriceList: [
                product("Database Instance", { instanceType: "db.t4g.medium", volumeType: "I/O Optimized", usagetype: "InstanceUsageIOOptimized:db.t4g.medium" }, "0.125", "Hrs"),
                product("Database Instance", { instanceType: "db.t4g.medium", volumeType: "Standard", usagetype: "InstanceUsage:db.t4g.medium" }, "0.093", "Hrs"),
            ] });
        }
        switch (filter("productFamily")) {
            case "Serverless": return json(200, { PriceList: [product("Serverless", { volumeType: "Standard", usagetype: "Neptune:ServerlessUsage" }, "0.1608", "NCU-hr")] });
            case "Database Storage": return json(200, { PriceList: [
                product("Database Storage", { volumeType: "General Purpose-Aurora", usagetype: "IO-OptimizedStorageUsage" }, "0.225", "GB-Mo"),
                product("Database Storage", { volumeType: "General Purpose", usagetype: "StorageUsage" }, "0.10", "GB-Mo"),
            ] });
            case "System Operation": return json(200, { PriceList: [product("System Operation", { usagetype: "StorageIOUsage" }, "0.0000002", "IOs")] });
            case "Storage Snapshot": return json(200, { PriceList: [product("Storage Snapshot", { usagetype: "BackupUsage" }, "0.021", "GB-Mo")] });
        }
        return json(200, { PriceList: [] });
    });
    t.http.handle(`POST ${CLOUDWATCH}/`, (req) => {
        const p = form(req);
        const value = metrics[p.MetricName];
        const stat = p["Statistics.member.1"];
        const points = value === undefined ? "" : `<member><Timestamp>2026-11-10T00:00:00Z</Timestamp><${stat}>${value}</${stat}><Unit>None</Unit></member>`;
        return { status: 200, headers: {}, body: `<GetMetricStatisticsResponse xmlns="http://monitoring.amazonaws.com/doc/2010-08-01/"><GetMetricStatisticsResult><Datapoints>${points}</Datapoints><Label>${p.MetricName}</Label></GetMetricStatisticsResult></GetMetricStatisticsResponse>` };
    });
}

test("a cluster is created with its own security group, updates, and deletes both", (t) => {
    const api = useNeptune(t);
    const c = cluster(t);
    c.create();
    expect(c.state.existing).toBe(false);
    expect(c.state.status).toBe("creating");
    const sg = c.state.created_security_group_id ?? "";
    expect(api.state.groups.get(sg)?.name).toBe("neptune-graph-sg");
    expect(api.state.groups.get(sg)?.vpc).toBe("vpc-default");
    expect(api.state.groups.get(sg)?.tags[OWNER]).toMatch(/./);
    expect(api.state.clusters.get("graph")?.securityGroups).toEqual([sg]);
    expect(api.state.tags.get(c.state.db_cluster_arn ?? "")?.team).toBe("data");
    expect(api.state.tags.get(c.state.db_cluster_arn ?? "")?.[OWNER]).toMatch(/./);

    c.waitReady();
    expect(c.state.status).toBe("available");
    expect(c.state.endpoint).toBe("graph.cluster-cxyz.us-east-1.neptune.amazonaws.com");
    expect(c.state.reader_endpoint).toBe("graph.cluster-ro-cxyz.us-east-1.neptune.amazonaws.com");
    expect(c.state.port).toBe(8182);

    c.redefine({ ...c.definition, backup_retention_period: 7, iam_database_authentication_enabled: true, tags: { team: "graph" } });
    c.update();
    const live = api.state.clusters.get("graph");
    expect(live?.backupRetention).toBe(7);
    expect(live?.iamAuth).toBe(true);
    expect(api.state.tags.get(c.state.db_cluster_arn ?? "")?.team).toBe("graph");
    expect(api.state.tags.get(c.state.db_cluster_arn ?? "")?.[OWNER]).toMatch(/./);

    // Nothing changed: nothing is modified.
    const before = api.state.changes.length;
    c.update();
    expect(api.state.changes.length).toBe(before);

    c.waitDeleted();
    expect(api.state.clusters.size).toBe(0);
    expect(api.state.groups.size).toBe(0);
});

test("a cluster's security group goes in its subnet group's VPC", (t) => {
    const api = useNeptune(t);
    api.state.subnetGroups.set("shop", { name: "shop", text: "x", subnets: ["subnet-a", "subnet-b"] });
    const c = cluster(t, { db_subnet_group_name: "shop" });
    c.create();
    expect(api.state.groups.get(c.state.created_security_group_id ?? "")?.vpc).toBe("vpc-shop");
    expect(c.state.vpc_id).toBe("vpc-shop");
    expect(api.state.clusters.get("graph")?.subnetGroup).toBe("shop");
});

test("a cluster given security groups makes none", (t) => {
    const api = useNeptune(t);
    const c = cluster(t, { vpc_security_group_ids: ["sg-given"] });
    c.create();
    expect(api.state.groups.size).toBe(0);
    expect(c.state.created_security_group_id).toBe(undefined);
    expect(api.state.clusters.get("graph")?.securityGroups).toEqual(["sg-given"]);
});

test("a cluster whose create answer was lost is found again, and is its own", (t) => {
    const api = useNeptune(t);
    t.fault(`POST ${RDS}/`, "lost", { when: (req) => form(req).Action === "CreateDBCluster" });
    const c = cluster(t);
    c.create();
    expect(c.state.existing).toBe(false);
    expect(api.state.changes.filter((x) => x.startsWith("CreateDBCluster")).length).toBe(1);
    c.waitReady();
    c.waitDeleted();
    expect(api.state.clusters.size).toBe(0);
    expect(api.state.groups.size).toBe(0);
}, { explore: false });

test("a cluster made elsewhere is refused, and with adopt: true is used as it is and left in place", (t) => {
    const api = useNeptune(t);
    const other = cluster(t, { auto_create_security_group: false });
    other.create();
    expect(() => cluster(t).create()).toThrow(/adopt: true/);
    const c = cluster(t, { adopt: true, backup_retention_period: 7 });
    c.create();
    expect(c.state.existing).toBe(true);
    // Its security group isn't made for a cluster that exists.
    expect(api.state.groups.size).toBe(0);
    const before = api.state.changes.length;
    c.update();
    expect(api.state.changes.length).toBe(before);
    c.do("costs");
    expect(JSON.parse(last(c)).costs.month.amount).toBe("0");
    c.waitDeleted();
    expect(api.state.clusters.has("graph")).toBe(true);
});

test("a security group of the cluster's name that someone else made is refused", (t) => {
    const api = useNeptune(t);
    const other = cluster(t, { db_cluster_identifier: "other", security_group_name: "neptune-graph-sg" });
    other.create();
    expect(api.state.groups.size).toBe(1);
    expect(() => cluster(t).create()).toThrow(/security group neptune-graph-sg.*adopt: true/);
    expect(api.state.clusters.has("graph")).toBe(false);
}, { explore: false });

test("an Aurora cluster of the same name is not adopted", (t) => {
    useNeptune(t);
    t.http.use(`POST ${RDS}/`, (req, next) => {
        const resp = next();
        if (form(req).Action !== "DescribeDBClusters" || resp.status !== 200) return resp;
        return { ...resp, body: (resp.body ?? "").replace("<Engine>neptune</Engine>", "<Engine>aurora-postgresql</Engine>") };
    });
    const other = cluster(t, { auto_create_security_group: false });
    other.create();
    const c = cluster(t);
    expect(() => c.create()).toThrow(/aurora-postgresql cluster, not a Neptune one/);
}, { explore: false });

test("deleting a protected cluster turns protection off, and can keep a final snapshot", (t) => {
    const api = useNeptune(t);
    const c = cluster(t, { deletion_protection: true, skip_final_snapshot: false, final_db_snapshot_identifier: "graph-final" });
    c.create();
    c.waitReady();
    expect(api.state.clusters.get("graph")?.deletionProtection).toBe(true);
    c.waitDeleted();
    expect(api.state.clusters.size).toBe(0);
    expect(api.state.snapshots.has("graph-final")).toBe(true);
});

test("a cluster is deleted only once its instances are", (t) => {
    const api = useNeptune(t);
    const c = cluster(t);
    c.create();
    c.waitReady();
    const i = instance(t, { tags: { team: "data" } });
    i.create();
    expect(api.state.tags.get(i.state.db_instance_arn ?? "")?.[OWNER]).toMatch(/./);
    i.waitReady();
    expect(i.state.status).toBe("available");
    expect(i.state.endpoint_address).toBe("graph-1.cxyz.us-east-1.neptune.amazonaws.com");
    expect(i.state.endpoint_port).toBe(8182);
    expect(i.state.is_cluster_writer).toBe(true);

    expect(() => c.delete()).toThrow(/still contains DB instances/);

    i.waitDeleted();
    expect(api.state.instances.size).toBe(0);
    c.waitDeleted();
    expect(api.state.clusters.size).toBe(0);
    expect(api.state.groups.size).toBe(0);
}, { explore: false });

test("an instance changes class at once, and only when it differs", (t) => {
    const api = useNeptune(t);
    const c = cluster(t);
    c.create();
    c.waitReady();
    const i = instance(t);
    i.create();
    i.waitReady();
    i.redefine({ ...i.definition, db_instance_class: "db.r6g.large", promotion_tier: 2 });
    i.update();
    expect(api.state.instances.get("graph-1")?.pendingClass).toBe("db.r6g.large");
    expect(api.state.instances.get("graph-1")?.promotionTier).toBe(2);
    // The change is pending: it isn't sent again.
    const before = api.state.changes.length;
    i.update();
    expect(api.state.changes.length).toBe(before);
    i.waitReady();
    expect(i.state.db_instance_class).toBe("db.r6g.large");
});

test("an instance of another cluster is not adopted", (t) => {
    const api = useNeptune(t);
    const c = cluster(t);
    c.create();
    instance(t).create();
    api.state.clusters.set("other", { ...api.state.clusters.get("graph")!, id: "other" });
    const i = instance(t, { db_cluster_identifier: "other" });
    expect(() => i.create()).toThrow(/exists in cluster graph, not other/);
}, { explore: false });

test("instance and cluster actions report on what AWS has", (t) => {
    const api = useNeptune(t);
    const c = cluster(t);
    c.create();
    c.waitReady();
    const i = instance(t);
    i.create();
    i.waitReady();

    c.do("get-info");
    expect(c.output.join("\n")).toContain("Writer: graph.cluster-cxyz.us-east-1.neptune.amazonaws.com");
    expect(c.output.join("\n")).toContain("Instances: graph-1 (writer)");
    c.do("list-instances");
    expect(c.output.join("\n")).toContain("graph-1");
    expect(c.output.join("\n")).toContain("Class: db.t4g.medium");
    c.do("create-snapshot", { snapshot_identifier: "snap-1" });
    c.do("list-snapshots");
    expect(c.output.join("\n")).toContain("snap-1");
    expect(() => c.do("create-snapshot")).toThrow(/snapshot_identifier is required/);
    c.do("stop");
    expect(api.state.clusters.get("graph")?.status).toBe("stopped");
    c.do("start");
    expect(api.state.clusters.get("graph")?.status).toBe("available");

    i.do("get-info");
    expect(i.output.join("\n")).toContain("Is Writer: true");
    i.do("reboot");
    i.do("promote");
    expect(i.output.join("\n")).toContain("already the cluster writer");
    i.do("get-logs");
    expect(i.output.join("\n")).toContain("exports no logs");
});

test("a subnet group is created, changes subnets, and is deleted once no cluster uses it", (t) => {
    const api = useNeptune(t);
    const g = t.entity(SubnetGroup, { region: REGION, db_subnet_group_name: "shop", subnet_ids: ["subnet-a", "subnet-b"], tags: { team: "data" } });
    g.create();
    expect(g.state.existing).toBe(false);
    expect(g.state.vpc_id).toBe("vpc-shop");
    expect(api.state.tags.get(g.state.db_subnet_group_arn ?? "")?.[OWNER]).toMatch(/./);
    g.waitReady();
    expect(g.state.subnet_group_status).toBe("Complete");

    g.redefine({ ...g.definition, subnet_ids: ["subnet-a", "subnet-c"] });
    g.update();
    expect(api.state.subnetGroups.get("shop")?.subnets).toEqual(["subnet-a", "subnet-c"]);
    expect(g.state.subnet_ids).toEqual(["subnet-a", "subnet-c"]);
    g.do("get-info");
    expect(g.output.join("\n")).toContain("subnet-c");
    g.do("list-subnet-groups");
    expect(g.output.join("\n")).toContain("shop (current)");

    expect(() => t.entity(SubnetGroup, { region: REGION, db_subnet_group_name: "x", subnet_ids: ["subnet-a"] }).create()).toThrow(/At least 2 subnet IDs/);

    g.delete();
    expect(api.state.subnetGroups.size).toBe(0);
    g.delete();
});

test("a cluster parameter group sets its parameters, lists and resets them", (t) => {
    const api = useNeptune(t);
    const g = t.entity(ClusterParameterGroup, {
        region: REGION,
        db_cluster_parameter_group_name: "graph-params",
        db_parameter_group_family: "neptune1.4",
        parameters: { neptune_query_timeout: "60000", neptune_lab_mode: "ReadWriteConflictDetection=enabled" },
    });
    g.create();
    expect(g.state.existing).toBe(false);
    expect(api.state.paramGroups.get("graph-params")?.params).toEqual({ neptune_query_timeout: "60000", neptune_lab_mode: "ReadWriteConflictDetection=enabled" });
    g.waitReady();

    // Parameters that already have their values aren't sent again.
    const before = api.state.changes.length;
    g.update();
    expect(api.state.changes.length).toBe(before);

    g.do("list-parameters");
    expect(g.output.join("\n")).toContain("neptune_enable_audit_log\n   Value: (default)");
    expect(g.output.join("\n")).toContain("neptune_lab_mode\n   Value: ReadWriteConflictDetection=enabled");

    g.do("reset-parameters", { parameter_names: "neptune_query_timeout" });
    expect(api.state.paramGroups.get("graph-params")?.params).toEqual({ neptune_lab_mode: "ReadWriteConflictDetection=enabled" });

    g.delete();
    expect(api.state.paramGroups.size).toBe(0);
});

test("a parameter group a cluster uses is deleted after the cluster", (t) => {
    const api = useNeptune(t);
    const g = t.entity(ClusterParameterGroup, { region: REGION, db_cluster_parameter_group_name: "graph-params", db_parameter_group_family: "neptune1.4" });
    g.create();
    const c = cluster(t, { db_cluster_parameter_group_name: "graph-params" });
    c.create();
    c.waitReady();
    expect(() => g.delete()).toThrow(/InvalidDBParameterGroupState/);
    c.waitDeleted();
    g.delete();
    expect(api.state.paramGroups.size).toBe(0);
}, { explore: false });

test("an access list owns the port's rules on the cluster's security group", (t) => {
    const api = useNeptune(t);
    const c = cluster(t);
    c.create();
    const sg = c.state.created_security_group_id ?? "";
    api.state.groups.set("sg-client", { id: "sg-client", name: "client-nodes", vpc: "vpc-default", tags: {}, rules: [] });
    // A rule for another port is not the access list's.
    api.state.groups.get(sg)!.rules.push({ cidr: "0.0.0.0/0", port: 22 });

    const a = t.entity(NeptuneAccessList, {
        region: REGION,
        security_group_id: sg,
        port: 8182,
        allowed_cidr_blocks: ["10.0.0.0/16", "192.168.1.10"],
        allowed_security_group_names: ["client-nodes"],
    });
    a.create();
    const rules = () => api.state.groups.get(sg)!.rules.filter((r) => r.port === 8182).map((r) => r.cidr ?? r.group).sort();
    expect(rules()).toEqual(["10.0.0.0/16", "192.168.1.10/32", "sg-client"]);
    expect(a.state.allowed_cidrs).toEqual(["10.0.0.0/16", "192.168.1.10/32"]);
    expect(a.state.allowed_security_group_ids).toEqual(["sg-client"]);
    a.waitReady();

    a.redefine({ ...a.definition, allowed_cidr_blocks: ["10.1.0.0/16"], allowed_security_group_names: [] });
    a.update();
    expect(rules()).toEqual(["10.1.0.0/16"]);

    a.delete();
    expect(rules()).toEqual([]);
    expect(api.state.groups.get(sg)!.rules.length).toBe(1);

    // A security group that is gone is fine on delete, and an error on create.
    api.state.groups.delete(sg);
    a.delete();
    expect(() => a.create()).toThrow(/not found/);
});

test("an access list fails when none of its security groups exist", (t) => {
    const api = useNeptune(t);
    api.state.groups.set("sg-db", { id: "sg-db", name: "db", vpc: "vpc-default", tags: {}, rules: [] });
    const a = t.entity(NeptuneAccessList, { region: REGION, security_group_id: "sg-db", port: 8182, allowed_security_group_names: ["nope"] });
    expect(() => a.create()).toThrow(/None of the security groups nope exists/);
}, { explore: false });

test("costs: an instance's compute and a cluster's storage and I/O", (t) => {
    useNeptune(t);
    prices(t, { VolumeBytesUsed: 10 * 1024 * 1024 * 1024, VolumeReadIOPs: 3_000_000, VolumeWriteIOPs: 2_000_000 });
    const c = cluster(t);
    c.create();
    c.waitReady();
    const i = instance(t);
    i.create();
    i.waitReady();

    i.do("costs");
    // $0.093 an hour, 730 hours.
    expect(JSON.parse(last(i))).toEqual({ type: "aws-neptune-instance", costs: { month: { amount: "67.89", currency: "USD" } } });
    i.do("get-cost-estimate");
    expect(i.output.join("\n")).toContain("$0.0930 per instance-hour");
    expect(i.output.join("\n")).toContain("Prices: AWS Price List API");

    c.do("costs");
    // 10 GB at $0.10, 5 million I/Os at $0.20 a million.
    expect(JSON.parse(last(c))).toEqual({ type: "aws-neptune-cluster", costs: { month: { amount: "2.00", currency: "USD" } } });
    c.do("get-cost-estimate");
    expect(c.output.join("\n")).toContain("10.00 GB used: $1.00/month");
    expect(c.output.join("\n")).toContain("5000000 I/O requests in the last 30 days: $1.00/month");
});

test("costs: I/O-Optimized clusters pay more for storage and nothing for I/O", (t) => {
    useNeptune(t);
    prices(t, { VolumeBytesUsed: 10 * 1024 * 1024 * 1024, VolumeReadIOPs: 3_000_000 });
    const c = cluster(t, { storage_type: "iopt1" });
    c.create();
    c.waitReady();
    const i = instance(t);
    i.create();
    i.waitReady();
    i.do("costs");
    expect(JSON.parse(last(i)).costs.month.amount).toBe("91.25");
    c.do("costs");
    expect(JSON.parse(last(c)).costs.month.amount).toBe("2.25");
});

test("costs: a serverless instance is priced by its capacity", (t) => {
    useNeptune(t);
    prices(t, { ServerlessDatabaseCapacity: 2 });
    const c = cluster(t, { serverless_v2_scaling_configuration: { min_capacity: 1, max_capacity: 8 } });
    c.create();
    c.waitReady();
    const i = instance(t, { db_instance_class: "db.serverless" });
    i.create();
    i.waitReady();
    i.do("costs");
    // 2 NCUs at $0.1608 an NCU-hour, 730 hours.
    expect(JSON.parse(last(i)).costs.month.amount).toBe("234.77");
});

test("costs fall back to list prices when the Price List API fails", (t) => {
    useNeptune(t);
    t.http.handle(`POST ${PRICING}/`, () => json(400, { message: "AccessDeniedException" }));
    prices(t);
    t.http.handle(`POST ${PRICING}/`, () => json(400, { message: "AccessDeniedException" }));
    const c = cluster(t);
    c.create();
    c.waitReady();
    const i = instance(t);
    i.create();
    i.waitReady();
    i.do("get-cost-estimate");
    expect(i.output.join("\n")).toContain("Prices: us-east-1 list prices (Price List API failed");
    i.do("costs");
    expect(JSON.parse(last(i)).costs.month.amount).toBe("67.89");
    c.do("costs");
    expect(JSON.parse(last(c)).costs.month.amount).toBe("0.00");

    // A class with neither an API price nor a list price says so.
    i.redefine({ ...i.definition, db_instance_class: "db.x2g.large" });
    i.update();
    i.waitReady();
    i.do("costs");
    expect(JSON.parse(last(i)).costs.month.error).toMatch(/No price for Neptune db.x2g.large/);
}, { explore: false });

// The adoption rule (doc/resilience.md): someone else's cluster, instance,
// subnet group or cluster parameter group is refused without adopt: true,
// used as it is with it, and one whose create answer was lost is this
// entity's. Someone else's is planted by another entity, so it carries that
// entity's owner tag.
let contractApi: any;
const writes = (_t: Test) => contractApi.state.changes.length;
const lose = (action: string) => (_t: Test) => contractApi.fault("POST /", "lost", { times: 1, when: (req: any) => form(req).Action === action });
const SUBNETS = { region: REGION, db_subnet_group_name: "shop", subnet_ids: ["subnet-a", "subnet-b"] };
const PARAMS = { region: REGION, db_cluster_parameter_group_name: "graph-params", db_parameter_group_family: "neptune1.4", parameters: { neptune_query_timeout: "60000" } };
adoptionContract("a Neptune cluster", {
    entity: Cluster,
    definition: { region: REGION, db_cluster_identifier: "graph", engine_version: "1.4.8.0", backup_retention_period: 1 },
    setup: (t) => { contractApi = useNeptune(t); },
    foreign: (t) => cluster(t, { auto_create_security_group: false }).create(),
    exists: (_t) => contractApi.state.clusters.has("graph"),
    writes,
    loseCreate: lose("CreateDBCluster"),
});
adoptionContract("a Neptune instance", {
    entity: Instance,
    definition: { region: REGION, db_instance_identifier: "graph-1", db_cluster_identifier: "graph", db_instance_class: "db.t4g.medium" },
    setup: (t) => { contractApi = useNeptune(t); cluster(t, { auto_create_security_group: false }).create(); },
    foreign: (t) => instance(t).create(),
    exists: (_t) => contractApi.state.instances.has("graph-1"),
    writes,
    loseCreate: lose("CreateDBInstance"),
});
adoptionContract("a Neptune subnet group", {
    entity: SubnetGroup,
    definition: SUBNETS,
    setup: (t) => { contractApi = useNeptune(t); },
    foreign: (t) => t.entity(SubnetGroup, SUBNETS).create(),
    exists: (_t) => contractApi.state.subnetGroups.has("shop"),
    writes,
    loseCreate: lose("CreateDBSubnetGroup"),
});
adoptionContract("a Neptune cluster parameter group", {
    entity: ClusterParameterGroup,
    definition: PARAMS,
    setup: (t) => { contractApi = useNeptune(t); },
    foreign: (t) => t.entity(ClusterParameterGroup, PARAMS).create(),
    exists: (_t) => contractApi.state.paramGroups.has("graph-params"),
    writes,
    loseCreate: lose("CreateDBClusterParameterGroup"),
});
