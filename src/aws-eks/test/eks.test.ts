// Tests for the aws-eks entities, run by `monk entity test src/aws-eks`,
// against the fake EKS API in fake-eks.ts.
import { test, expect, Test } from "monk/test";
import { adoptionContract } from "../../monkec/test/adoption.ts";
import { Cluster, kubeconfig } from "../cluster.ts";
import { NodeGroup } from "../node-group.ts";
import { Addon } from "../addon.ts";
import { AccessEntry } from "../access-entry.ts";
import { eks, EKS } from "./fake-eks.ts";

const CLUSTER = {
    region: "us-east-1",
    name: "shop",
    role_arn: "arn:aws:iam::123456789012:role/shop-eks",
    subnet_ids: ["subnet-a", "subnet-b"],
    version: "1.32",
};

const NODES = {
    region: "us-east-1",
    cluster_name: "shop",
    name: "general",
    node_role_arn: "arn:aws:iam::123456789012:role/shop-nodes",
    subnet_ids: ["subnet-a", "subnet-b"],
    instance_types: ["t3.large"],
    desired_size: 3,
    max_size: 5,
    labels: { pool: "general", "node.kubernetes.io/lifecycle": "normal" },
};

function aws(t: Test) {
    t.provider("aws", { Access: "AKIAEXAMPLE", Secret: "secret" });
}

/** A cluster that is ACTIVE. */
function activeCluster(t: Test) {
    const c = t.entity(Cluster, CLUSTER);
    c.create();
    c.waitReady();
    return c;
}

test("a cluster is created, becomes active and reports how to reach it", (t) => {
    aws(t);
    const api = t.use(eks);
    const c = t.entity(Cluster, CLUSTER);
    c.create();
    expect(c.state.status).toBe("CREATING");
    const live = api.state.clusters.get("shop");
    expect(live.accessConfig).toEqual({ authenticationMode: "API", bootstrapClusterCreatorAdminPermissions: true });
    expect(live.resourcesVpcConfig.endpointPublicAccess).toBe(true);
    expect(live.tags["monk.io/owner"]).toContain("cluster");

    c.waitReady();
    expect(c.state.status).toBe("ACTIVE");
    expect(c.state.name).toBe("shop");
    expect(c.state.region).toBe("us-east-1");
    expect(c.state.endpoint).toBe("https://SHOP.gr7.us-east-1.eks.amazonaws.com");
    expect(c.state.oidc_issuer).toContain("oidc.eks.us-east-1.amazonaws.com");
    expect(c.state.cluster_security_group_id).toBe("sg-eks1");
    if (!t.exploring) {
        expect(t.http.requests()[0]).toBe(`GET ${EKS}/clusters/shop -> 404`);
    }
});

test("a cluster that exists is refused unless adopted, and an adopted one stays", (t) => {
    aws(t);
    const api = t.use(eks);
    activeCluster(t);
    const other = t.entity(Cluster, CLUSTER);
    expect(() => other.create()).toThrow(/adopt: true/);

    const adopter = t.entity(Cluster, { ...CLUSTER, adopt: true });
    adopter.create();
    expect(adopter.state.existing).toBe(true);
    adopter.waitDeleted(1);
    expect(api.state.clusters.has("shop")).toBe(true);
}, { explore: false });

test("an adopted cluster is left as it is, whatever its definition says", (t) => {
    aws(t);
    const api = t.use(eks);
    activeCluster(t);
    const before = JSON.stringify(api.state.clusters.get("shop"));
    let changes = 0;
    t.http.use(`POST ${EKS}/*`, (req, next) => {
        changes++;
        return next();
    });
    const changed = { ...CLUSTER, adopt: true, version: "1.33", endpoint_private_access: true, logging: ["api"], tags: { team: "shop" } };
    const adopter = t.entity(Cluster, changed);
    adopter.create();
    adopter.waitReady();
    adopter.update();
    adopter.waitReady();
    expect(changes).toBe(0);
    expect(api.state.updates).toEqual([]);
    expect(JSON.stringify(api.state.clusters.get("shop"))).toBe(before);
    expect(adopter.state.version).toBe("1.32");
    adopter.waitDeleted(1);
    expect(api.state.clusters.get("shop").status).toBe("ACTIVE");
});

test("the cluster's kubeconfig goes to a Monk secret, not to state or output", (t) => {
    aws(t);
    t.use(eks);
    const c = t.entity(Cluster, { ...CLUSTER, kubeconfig_secret: "shop-kubeconfig" });
    c.create();
    expect(c.state.kubeconfig_secret).toBeFalsy();
    c.waitReady();
    expect(c.state.kubeconfig_secret).toBe("shop-kubeconfig");
    expect(JSON.stringify(c.state)).not.toContain("get-token");
    expect(c.output.join("\n")).not.toContain("get-token");
    c.waitDeleted();
    expect(c.state.kubeconfig_secret).toBeFalsy();
});

test("a kubeconfig reaches the cluster through aws eks get-token, with no token in it", (_t) => {
    const config = kubeconfig("arn:aws:eks:us-east-1:123456789012:cluster/shop", "shop", "us-east-1", "https://SHOP.gr7.us-east-1.eks.amazonaws.com", "LS0tLS1CRUdJTi0=");
    expect(config).toContain('server: "https://SHOP.gr7.us-east-1.eks.amazonaws.com"');
    expect(config).toContain('certificate-authority-data: "LS0tLS1CRUdJTi0="');
    expect(config).toContain('current-context: "arn:aws:eks:us-east-1:123456789012:cluster/shop"');
    expect(config).toContain('args: ["--region", "us-east-1", "eks", "get-token", "--cluster-name", "shop", "--output", "json"]');
    expect(config).not.toContain("token:");
}, { explore: false });

test("a cluster whose create response was lost is not created twice", (t) => {
    aws(t);
    const api = t.use(eks);
    api.fault("POST /clusters", "lost", { times: 1 });
    const c = t.entity(Cluster, CLUSTER);
    // The retry sends the same request token, so AWS makes one cluster.
    c.create();
    expect(api.state.clusters.size).toBe(1);
    expect(c.state.existing).toBe(false);
}, { explore: false });

test("too few subnets are refused before anything is made", (t) => {
    aws(t);
    t.use(eks);
    const c = t.entity(Cluster, { ...CLUSTER, subnet_ids: ["subnet-a"] });
    expect(() => c.create()).toThrow(/at least two availability zones/);
}, { explore: false });

test("raising the version upgrades the cluster, and other changes wait for it", (t) => {
    aws(t);
    const api = t.use(eks);
    const c = activeCluster(t);
    c.redefine({ ...CLUSTER, version: "1.33", endpoint_private_access: true });
    c.update();
    expect(api.state.updates).toEqual(["cluster version 1.33"]);
    // Readiness starts the change the upgrade held back, and waits for it.
    c.waitReady();
    expect(api.state.updates).toEqual(["cluster version 1.33", "cluster config endpointPrivateAccess,endpointPublicAccess"]);
    expect(api.state.clusters.get("shop").resourcesVpcConfig.endpointPrivateAccess).toBe(true);

    c.redefine({ ...CLUSTER, version: "1.33", endpoint_private_access: true, logging: ["api", "audit"] });
    c.update();
    expect(api.state.updates[2]).toBe("cluster logging");
    c.waitReady();
    expect(api.state.updates.length).toBe(3);
    expect(api.state.clusters.get("shop").logging.clusterLogging).toEqual([
        { types: ["api", "audit"], enabled: true },
        { types: ["authenticator", "controllerManager", "scheduler"], enabled: false },
    ]);
});

test("a node group joins an active cluster and scales in place", (t) => {
    aws(t);
    const api = t.use(eks);
    activeCluster(t);
    const n = t.entity(NodeGroup, NODES);
    n.create();
    const live = api.state.nodegroups.get("shop/general");
    expect(live.scalingConfig).toEqual({ desiredSize: 3, minSize: 1, maxSize: 5 });
    expect(live.instanceTypes).toEqual(["t3.large"]);
    expect(live.labels).toEqual({ pool: "general", "node.kubernetes.io/lifecycle": "normal" });
    n.waitReady();
    expect(n.state.status).toBe("ACTIVE");
    expect(n.state.autoscaling_group).toBe("eks-general-x");

    n.redefine({ ...NODES, desired_size: 4, labels: { pool: "big", team: "shop" } });
    n.update();
    expect(api.state.nodegroups.get("shop/general").scalingConfig.desiredSize).toBe(4);
    expect(api.state.nodegroups.get("shop/general").labels).toEqual({ pool: "big", team: "shop" });
    n.waitReady();

    n.redefine({ ...NODES, desired_size: 4, labels: { team: "shop" } });
    n.update();
    expect(api.state.nodegroups.get("shop/general").labels).toEqual({ team: "shop" });
    n.waitReady();

    // An upgrade first; readiness then starts the resize it held back.
    n.redefine({ ...NODES, desired_size: 2, labels: { team: "shop" }, version: "1.33" });
    n.update();
    expect(api.state.nodegroups.get("shop/general").version).toBe("1.33");
    expect(api.state.nodegroups.get("shop/general").scalingConfig.desiredSize).toBe(4);
    n.waitReady();
    expect(api.state.nodegroups.get("shop/general").scalingConfig.desiredSize).toBe(2);
});

test("bad node group sizes are refused", (t) => {
    aws(t);
    t.use(eks);
    const n = t.entity(NodeGroup, { ...NODES, desired_size: 6 });
    expect(() => n.create()).toThrow(/min_size <= desired_size <= max_size/);
}, { explore: false });

test("a cluster with node groups is deleted after them", (t) => {
    aws(t);
    const api = t.use(eks);
    const c = activeCluster(t);
    const n = t.entity(NodeGroup, NODES);
    n.create();
    n.waitReady();
    expect(() => c.delete()).toThrow(/still has node groups/);
    n.delete();
    // The node group takes a while to go, and holds the cluster up until it has.
    if (!t.exploring) expect(() => n.checkDeleted()).toThrow(/not deleted yet/);
    expect(() => c.delete()).toThrow(/still has node groups/);
    // As Monk deletes them: the node group, then the cluster, each until it is gone.
    n.waitDeleted();
    expect(api.state.nodegroups.size).toBe(0);
    c.delete();
    expect(api.state.clusters.get("shop").status).toBe("DELETING");
    if (!t.exploring) expect(() => c.checkDeleted()).toThrow(/not deleted yet/);
    c.waitDeleted();
    expect(api.state.clusters.has("shop")).toBe(false);
});

test("deleting what is being deleted already is done, and a failed node group delete says why", (t) => {
    aws(t);
    const api = t.use(eks);
    activeCluster(t);
    const n = t.entity(NodeGroup, NODES);
    n.create();
    n.waitReady();
    n.delete();
    n.delete();
    expect(api.state.nodegroups.get("shop/general").status).toBe("DELETING");
    const live = api.state.nodegroups.get("shop/general");
    live.status = "DELETE_FAILED";
    live.health = { issues: [{ code: "Ec2SecurityGroupDeletionFailure", message: "the security group is in use" }] };
    expect(() => n.checkDeleted()).toThrow(/failed to delete: Ec2SecurityGroupDeletionFailure/);
}, { explore: false });

test("an add-on is installed, updated, and one that came with the cluster is adopted with adopt: true and stays", (t) => {
    aws(t);
    const api = t.use(eks);
    activeCluster(t);
    const ebs = t.entity(Addon, { region: "us-east-1", cluster_name: "shop", name: "aws-ebs-csi-driver" });
    ebs.create();
    ebs.waitReady();
    expect(ebs.state.status).toBe("ACTIVE");
    ebs.redefine({ region: "us-east-1", cluster_name: "shop", name: "aws-ebs-csi-driver", version: "v1.41.0-eksbuild.1" });
    ebs.update();
    expect(api.state.addons.get("shop/aws-ebs-csi-driver").addonVersion).toBe("v1.41.0-eksbuild.1");
    ebs.delete();
    expect(api.state.addons.get("shop/aws-ebs-csi-driver").status).toBe("DELETING");
    ebs.waitDeleted();
    expect(api.state.addons.has("shop/aws-ebs-csi-driver")).toBe(false);

    expect(() => t.entity(Addon, { region: "us-east-1", cluster_name: "shop", name: "vpc-cni" }).create()).toThrow(/adopt: true/);
    const cni = t.entity(Addon, { region: "us-east-1", cluster_name: "shop", name: "vpc-cni", version: "v1.99.0-eksbuild.1", adopt: true });
    cni.create();
    expect(cni.state.existing).toBe(true);
    cni.waitReady();
    cni.update();
    expect(api.state.addons.get("shop/vpc-cni").addonVersion).toBe("v1.0.0-eksbuild.1");
    cni.waitDeleted(1);
    expect(api.state.addons.has("shop/vpc-cni")).toBe(true);
});

test("an add-on's service accounts get their roles through Pod Identity", (t) => {
    aws(t);
    const api = t.use(eks);
    activeCluster(t);
    const role = (n: string) => `arn:aws:iam::123456789012:role/${n}`;
    const def = (roles?: Record<string, string>) => ({ region: "us-east-1", cluster_name: "shop", name: "aws-ebs-csi-driver", service_account_roles: roles });
    const ebs = t.entity(Addon, def({ "ebs-csi-controller-sa": role("ebs") }));
    ebs.create();
    const live = () => api.state.addons.get("shop/aws-ebs-csi-driver");
    expect(live().podIdentity).toEqual({ "ebs-csi-controller-sa": role("ebs") });
    ebs.waitReady();

    ebs.redefine(def({ "ebs-csi-controller-sa": role("ebs-2") }));
    ebs.update();
    ebs.waitReady();
    expect(live().podIdentity).toEqual({ "ebs-csi-controller-sa": role("ebs-2") });
    expect(live().status).toBe("ACTIVE");

    ebs.redefine(def());
    ebs.update();
    ebs.waitReady();
    expect(live().podIdentity).toEqual({});
});

test("a change to an add-on that is still being created follows once it is done", (t) => {
    aws(t);
    const api = t.use(eks);
    activeCluster(t);
    const ebs = t.entity(Addon, { region: "us-east-1", cluster_name: "shop", name: "aws-ebs-csi-driver" });
    ebs.create();
    // Created without roles, and failing for it.
    api.state.addons.get("shop/aws-ebs-csi-driver").status = "CREATE_FAILED";
    ebs.redefine({ region: "us-east-1", cluster_name: "shop", name: "aws-ebs-csi-driver", service_account_roles: { "ebs-csi-controller-sa": "arn:aws:iam::123456789012:role/ebs" } });
    ebs.update();
    ebs.waitReady();
    expect(api.state.addons.get("shop/aws-ebs-csi-driver").podIdentity).toEqual({ "ebs-csi-controller-sa": "arn:aws:iam::123456789012:role/ebs" });
    expect(ebs.state.status).toBe("ACTIVE");
});

test("an access entry grants one policy, scoped to namespaces", (t) => {
    aws(t);
    const api = t.use(eks);
    activeCluster(t);
    const role = "arn:aws:iam::123456789012:role/dev-team";
    const a = t.entity(AccessEntry, { region: "us-east-1", cluster_name: "shop", principal_arn: role, policy: "AmazonEKSEditPolicy", namespaces: ["shop"] });
    a.create();
    a.waitReady();
    const granted = (): Map<string, any> => api.state.policies.get(`shop ${role}`) ?? new Map<string, any>();
    const policies = Array.from(granted().values());
    expect(policies).toEqual([{ policyArn: "arn:aws:eks::aws:cluster-access-policy/AmazonEKSEditPolicy", accessScope: { type: "namespace", namespaces: ["shop"] } }]);

    a.redefine({ region: "us-east-1", cluster_name: "shop", principal_arn: role, policy: "AmazonEKSViewPolicy" });
    a.update();
    const now = Array.from(granted().keys());
    expect(now).toEqual(["arn:aws:eks::aws:cluster-access-policy/AmazonEKSViewPolicy"]);

    a.waitDeleted();
    expect(api.state.entries.size).toBe(0);
});

test("an access entry someone else made is refused, and with adopt: true is left as it is", (t) => {
    aws(t);
    const api = t.use(eks);
    activeCluster(t);
    const role = "arn:aws:iam::123456789012:role/admin";
    const admin = "arn:aws:eks::aws:cluster-access-policy/AmazonEKSClusterAdminPolicy";
    api.state.entries.set(`shop ${role}`, { principalArn: role, accessEntryArn: "arn:aws:eks:us-east-1:123456789012:access-entry/shop/y", kubernetesGroups: ["ops"], username: role });
    api.state.policies.set(`shop ${role}`, new Map([[admin, { policyArn: admin, accessScope: { type: "cluster" } }]]));

    const def = { region: "us-east-1", cluster_name: "shop", principal_arn: role, policy: "AmazonEKSViewPolicy" };
    expect(() => t.entity(AccessEntry, def).create()).toThrow(/adopt: true/);
    const a = t.entity(AccessEntry, { ...def, kubernetes_groups: [] as string[], adopt: true });
    a.create();
    a.waitReady();
    expect(a.state.existing).toBe(true);
    a.update();
    const granted = Array.from((api.state.policies.get(`shop ${role}`) as Map<string, any>).keys()).sort();
    expect(granted).toEqual([admin]);
    expect(api.state.entries.get(`shop ${role}`).kubernetesGroups).toEqual(["ops"]);

    a.waitDeleted(1);
    expect(api.state.entries.has(`shop ${role}`)).toBe(true);
}, { explore: false });

// The adoption rule (doc/resilience.md): someone else's cluster, node group,
// add-on or access entry is refused without adopt: true, used as it is with
// it, and one whose create answer was lost is this entity's.
const writes = (t: Test) => t.http.requests().filter((r) => !r.startsWith("GET ")).length;
let contractApi: any;
const ADDON = { region: "us-east-1", cluster_name: "shop", name: "aws-ebs-csi-driver" };
const VIEWER = "arn:aws:iam::123456789012:role/viewer";
const ENTRY = { region: "us-east-1", cluster_name: "shop", principal_arn: VIEWER, policy: "AmazonEKSViewPolicy" };
/** A cluster someone else made, ACTIVE, put straight into the fake. */
function theirCluster(api: any) {
    api.state.clusters.set("shop", {
        name: "shop", arn: "arn:aws:eks:us-east-1:123456789012:cluster/shop", version: "1.32", platformVersion: "eks.5", status: "ACTIVE",
        endpoint: "https://SHOP.gr7.us-east-1.eks.amazonaws.com", certificateAuthority: { data: "LS0t" },
        resourcesVpcConfig: { subnetIds: ["subnet-a", "subnet-b"], securityGroupIds: [], clusterSecurityGroupId: "sg-eks1", vpcId: "vpc-1", endpointPublicAccess: true, endpointPrivateAccess: false, publicAccessCidrs: ["0.0.0.0/0"] },
        logging: { clusterLogging: [{ types: ["api", "audit", "authenticator", "controllerManager", "scheduler"], enabled: false }] },
        tags: { "monk.io/owner": "someone-else" },
    });
}
adoptionContract("an EKS cluster", {
    entity: Cluster,
    definition: CLUSTER,
    setup: (t) => { aws(t); contractApi = t.use(eks); },
    foreign: (_t) => theirCluster(contractApi),
    exists: (_t) => contractApi.state.clusters.has("shop"),
    writes,
    loseCreate: (_t) => contractApi.fault("POST /clusters", "lost", { times: 1 }),
});
adoptionContract("an EKS node group", {
    entity: NodeGroup,
    definition: NODES,
    setup: (t) => { aws(t); contractApi = t.use(eks); theirCluster(contractApi); },
    foreign: (_t) => {
        contractApi.state.nodegroups.set("shop/general", {
            nodegroupName: "general", nodegroupArn: "arn:aws:eks:us-east-1:123456789012:nodegroup/shop/general/x", clusterName: "shop", version: "1.32",
            status: "ACTIVE", capacityType: "ON_DEMAND", scalingConfig: { minSize: 1, maxSize: 2, desiredSize: 1 }, instanceTypes: ["t3.small"],
            subnets: ["subnet-a"], nodeRole: "arn:aws:iam::123456789012:role/theirs", labels: {}, tags: {}, health: { issues: [] },
        });
    },
    exists: (_t) => contractApi.state.nodegroups.has("shop/general"),
    writes,
    loseCreate: (_t) => contractApi.fault("POST /clusters/shop/node-groups", "lost", { times: 1 }),
});
adoptionContract("an EKS add-on", {
    entity: Addon,
    definition: ADDON,
    setup: (t) => { aws(t); contractApi = t.use(eks); theirCluster(contractApi); },
    foreign: (_t) => {
        contractApi.state.addons.set("shop/aws-ebs-csi-driver", { addonName: "aws-ebs-csi-driver", clusterName: "shop", status: "ACTIVE", addonVersion: "v1.0.0-eksbuild.1" });
    },
    exists: (_t) => contractApi.state.addons.has("shop/aws-ebs-csi-driver"),
    writes,
    loseCreate: (_t) => contractApi.fault("POST /clusters/shop/addons", "lost", { times: 1 }),
});
adoptionContract("an EKS access entry", {
    entity: AccessEntry,
    definition: ENTRY,
    setup: (t) => { aws(t); contractApi = t.use(eks); theirCluster(contractApi); },
    foreign: (_t) => {
        contractApi.state.entries.set(`shop ${VIEWER}`, { principalArn: VIEWER, accessEntryArn: "arn:aws:eks:us-east-1:123456789012:access-entry/shop/z", kubernetesGroups: [], username: VIEWER });
    },
    exists: (_t) => contractApi.state.entries.has(`shop ${VIEWER}`),
    writes,
    loseCreate: (_t) => contractApi.fault("POST /clusters/shop/access-entries", "lost", { times: 1 }),
});
