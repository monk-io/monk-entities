// End-to-end: a Neptune cluster run by Monk from e2e/graph.yaml against the
// cluster's AWS credentials: a subnet group, the cluster with the security
// group it makes, one db.t4g.medium instance, an access list, and a probe
// container given the endpoints through connections.
//
// Neptune is reachable only from inside its VPC, and the Monk cluster's
// containers aren't in it, so the probe can't query the graph: it prints
// the endpoints it was given, and the test checks them against the
// entities' state and calls their actions.
//
// Takes about 40 minutes and costs about $0.10. It needs two subnets in
// different availability zones of a VPC (the default VPC's will do):
//
//   NEPTUNE_TEST_SUBNET_IDS=subnet-...,subnet-... monk entity test --e2e src/aws-neptune
//
// With monk 4.0.2 the harness's session token expired during the
// 10-minute waits, failing the run and its cleanup while the stack itself
// came up (the probe printed the endpoints): if that happens, delete the
// run's runnables (probe, access-list, instance, cluster, subnet-group)
// with `monk delete --force`, in that order.
import { e2e, expect } from "monk/e2e";
import { Cluster } from "../cluster.ts";
import { Instance } from "../instance.ts";
import { SubnetGroup } from "../subnet-group.ts";
import { NeptuneAccessList } from "../access-list.ts";

const NS = "aws-neptune-e2e";

e2e("a cluster with an instance gives an app its endpoints", (c) => {
    const [subnetA, subnetB] = c.env("NEPTUNE_TEST_SUBNET_IDS").split(",");
    c.load("e2e/graph.yaml", { vars: { subnet_a: subnetA, subnet_b: subnetB } });
    // Run without waiting, so what was made is deleted even if it fails.
    for (const name of ["subnet-group", "cluster", "instance", "access-list", "probe"]) {
        c.run(`${NS}/${name}`, { wait: false });
    }
    c.waitReady(`${NS}/subnet-group`, { timeout: 300 });
    c.waitReady(`${NS}/cluster`, { timeout: 1800 });
    c.waitReady(`${NS}/access-list`, { timeout: 300 });
    c.waitReady(`${NS}/instance`, { timeout: 1800 });

    const name = `monk-entities-test-neptune-${c.id}`;
    const subnets = c.entity(SubnetGroup, `${NS}/subnet-group`);
    expect(subnets.state.db_subnet_group_name).toBe(name);
    expect(subnets.state.existing ?? false).toBe(false);

    const cluster = c.entity(Cluster, `${NS}/cluster`);
    expect(cluster.state.status).toBe("available");
    expect(cluster.state.existing ?? false).toBe(false);
    expect(cluster.state.vpc_id).toBe(subnets.state.vpc_id);
    const endpoint = cluster.state.endpoint ?? "";
    expect(endpoint).toMatch(new RegExp(`^${name}\\.cluster-[a-z0-9]+\\.us-east-1\\.neptune\\.amazonaws\\.com$`));

    const instance = c.entity(Instance, `${NS}/instance`);
    expect(instance.state.status).toBe("available");
    expect(instance.state.db_cluster_identifier).toBe(name);
    expect(instance.state.is_cluster_writer).toBe(true);

    const access = c.entity(NeptuneAccessList, `${NS}/access-list`);
    expect(access.state.allowed_cidrs).toEqual(["10.0.0.0/16"]);

    // The app gets the endpoints Monk wired to it.
    c.waitLogs(`${NS}/probe`, `neptune-endpoint ${endpoint}:8182 reader ${cluster.state.reader_endpoint} instance ${instance.state.endpoint_address}`, { timeout: 600 });

    c.do(`${NS}/cluster`, "get-info");
    c.do(`${NS}/cluster`, "list-instances");
    c.do(`${NS}/cluster`, "costs");
    c.do(`${NS}/instance`, "get-info");
    c.do(`${NS}/instance`, "costs");

    // Delete in order: what uses the cluster, the instance, then the cluster and its subnet group.
    c.delete(`${NS}/probe`);
    c.delete(`${NS}/access-list`);
    c.delete(`${NS}/instance`);
    c.delete(`${NS}/cluster`);
    c.delete(`${NS}/subnet-group`);
});
