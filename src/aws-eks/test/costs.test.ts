// Cost actions of aws-eks/cluster and aws-eks/node-group, against the fake
// EKS API and a fake AWS Price List API.
import { test, expect, Test } from "monk/test";
import { Cluster } from "../cluster.ts";
import { NodeGroup } from "../node-group.ts";
import { eks } from "./fake-eks.ts";
import { pricing, PRICING } from "./fake-pricing.ts";

const CLUSTER = {
    region: "us-east-1",
    name: "shop",
    role_arn: "arn:aws:iam::123456789012:role/shop-eks",
    subnet_ids: ["subnet-a", "subnet-b"],
    version: "1.35",
};

const NODES = {
    region: "us-east-1",
    cluster_name: "shop",
    name: "general",
    node_role_arn: "arn:aws:iam::123456789012:role/shop-nodes",
    subnet_ids: ["subnet-a", "subnet-b"],
    instance_types: ["t3.large"],
    desired_size: 3,
    disk_size: 50,
};

function aws(t: Test) {
    t.provider("aws", { Access: "AKIAEXAMPLE", Secret: "secret" });
}

/** The JSON object an action printed, among retry messages. */
function printed(output: string[]): any {
    const text = output.join("\n");
    return JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));
}

function activeCluster(t: Test, def = CLUSTER) {
    const c = t.entity(Cluster, def);
    c.create();
    c.waitReady();
    return c;
}

test("a cluster costs its control plane's hours", (t) => {
    aws(t);
    t.use(eks);
    t.use(pricing);
    const c = activeCluster(t);
    c.do("costs");
    expect(printed(c.output)).toEqual({ type: "aws-eks-cluster", costs: { month: { amount: "73.00", currency: "USD" } } });
    c.do("get-cost-estimate");
    const text = c.output.join("\n");
    if (!t.exploring) {
        expect(text).toContain("Prices: AWS Price List API");
        expect(text).toContain("Control plane: $0.10 per hour");
    }
    expect(text).toContain("ESTIMATED MONTHLY COST: $73.00");
    expect(text).not.toContain("Extended support:");
});

test("a cluster on a version past standard support costs extended support too", (t) => {
    aws(t);
    t.use(eks);
    t.use(pricing);
    const c = activeCluster(t, { ...CLUSTER, version: "1.33" });
    c.do("get-cost-estimate");
    const text = c.output.join("\n");
    expect(text).toContain("1.33 (extended support)");
    expect(text).toContain("Extended support: $0.50 per hour");
    expect(text).toContain("ESTIMATED MONTHLY COST: $438.00");
}, { explore: false });

test("without the Price List API a cluster is priced from built-in prices", (t) => {
    aws(t);
    t.use(eks);
    t.fault(`POST ${PRICING}/`, 403);
    const c = activeCluster(t);
    c.do("get-cost-estimate");
    const text = c.output.join("\n");
    expect(text).toContain("built-in us-east-1 price of 2026-12-10 (Price List API answered 403)");
    expect(text).toContain("ESTIMATED MONTHLY COST: $73.00");
    c.do("costs");
    expect(printed(c.output).costs.month.amount).toBe("73.00");
}, { explore: false });

test("a cluster that is not made yet costs nothing", (t) => {
    aws(t);
    t.use(eks);
    t.use(pricing);
    const c = t.entity(Cluster, CLUSTER);
    c.do("costs");
    expect(printed(c.output)).toEqual({ type: "aws-eks-cluster", costs: { month: { amount: "0", currency: "USD" } } });
}, { explore: false });

test("a node group costs its instances and root volumes", (t) => {
    aws(t);
    const api = t.use(eks);
    t.use(pricing);
    activeCluster(t);
    const n = t.entity(NodeGroup, NODES);
    n.create();
    n.waitReady();
    n.do("costs");
    // 3 x (0.0832 x 730 + 50 GiB x 0.08)
    expect(printed(n.output)).toEqual({ type: "aws-eks-node-group", costs: { month: { amount: "194.21", currency: "USD" } } });
    n.do("get-cost-estimate");
    const text = n.output.join("\n");
    expect(text).toContain("Nodes: 3 x t3.large, 50 GiB root volume each");
    expect(text).toContain("t3.large: $0.0832 per hour");
    expect(text).toContain("Root volumes: $0.080 per GiB-month");

    // What the group runs at now counts, not what it was made with.
    api.state.nodegroups.get("shop/general").scalingConfig.desiredSize = 1;
    n.do("costs");
    expect(printed(n.output).costs.month.amount).toBe("64.74");
});

test("a node group of a type with no price says so in costs", (t) => {
    aws(t);
    t.use(eks);
    t.use(pricing);
    activeCluster(t);
    const n = t.entity(NodeGroup, { ...NODES, instance_types: ["x9.huge"] });
    n.create();
    n.waitReady();
    n.do("costs");
    const out = printed(n.output);
    expect(out.costs.month.amount).toBe("0");
    expect(out.costs.month.error).toContain("no price for on-demand x9.huge price in us-east-1");
}, { explore: false });
