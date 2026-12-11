// End-to-end: an EKS cluster run by Monk from e2e/cluster.yaml against the
// cluster's AWS credentials, its kubeconfig written to a Monk secret, and a
// k8s/kube-namespace that reaches the new cluster with that kubeconfig. The
// cluster's IAM role and its VPC and subnets are made in the same stack by
// the aws-iam and aws-ec2 entities, from the catalog, as is the k8s package.
// Takes about 15 minutes and $0.03 of control plane time.
//
//   monk entity test --e2e src/aws-eks
//
// Everything the stack made is deleted when the test ends.
import { e2e, expect } from "monk/e2e";
import { Cluster } from "../cluster.ts";

e2e("a cluster's kubeconfig in a Monk secret lets a k8s entity make a namespace", (c) => {
    c.load("e2e/cluster.yaml");
    c.run("aws-eks-e2e/stack", { wait: false });
    c.waitReady("aws-eks-e2e/stack", { timeout: 2400, interval: 30 });

    const cluster = c.entity(Cluster, "aws-eks-e2e/cluster");
    expect(cluster.ready).toBe(true);
    expect(cluster.state.status).toBe("ACTIVE");
    expect(cluster.state.existing ?? false).toBe(false);
    expect(cluster.state.name).toBe(`monk-entities-test-eks-e2e-${c.id}`);
    expect(cluster.state.kubeconfig_secret).toBe(`monk-entities-test-eks-kubeconfig-${c.id}`);
    // The kubeconfig is in the secret only.
    expect(JSON.stringify(cluster.state)).not.toContain("get-token");

    // The namespace is ready only once the k8s entity made it in the new
    // cluster, through the kubeconfig.
    const ns = c.describe("aws-eks-e2e/stack").entities["aws-eks-e2e/ns"];
    expect(ns.ready).toBe(true);

    for (const action of ["status", "get-cost-estimate", "costs"]) c.do("aws-eks-e2e/cluster", action);
});
