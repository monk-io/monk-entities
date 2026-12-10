// An EKS cluster's life against the real EKS API, replayed from
// test/recordings/ on plain runs: created, its kubeconfig written to a Monk
// secret, its logging and tags changed in place, an IAM role let in with an
// access entry, an add-on installed, its cost estimated, and deleted. No
// node groups: they are billed as EC2 and the rest needs none.
//
// Record it again (about 20 minutes and $0.05 of control plane time) with
// an IAM role for the cluster (trusting eks.amazonaws.com, with
// AmazonEKSClusterPolicy), a second role to let in, and two default-VPC
// subnets in us-east-1 in AZs EKS takes:
//   set -a; . <file with AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY>; set +a
//   EKS_ROLE_ARN=arn:aws:iam::<account>:role/... EKS_VIEWER_ARN=arn:aws:iam::<account>:role/... \
//   EKS_SUBNETS=subnet-...,subnet-... monk entity test --record --run recorded src/aws-eks
// then replace the account ID in test/recordings/ with 123456789012, and
// the certificate authority data with a placeholder, and delete the log
// group /aws/eks/monk-entities-test-eks-rec/cluster, which EKS leaves.
import { test, expect, Test } from "monk/test";
import { Cluster } from "../cluster.ts";
import { AccessEntry } from "../access-entry.ts";
import { Addon } from "../addon.ts";

const EKS = "https://eks.us-east-1.amazonaws.com";
const PRICING = "https://api.pricing.us-east-1.amazonaws.com";
const NAME = "monk-entities-test-eks-rec";

/**
 * Waits ms on a live run before EKS is asked again how something is
 * doing, as monkd waits between readiness checks, so the recording holds
 * a read every 20 seconds and not hundreds a minute. Test code can not
 * sleep, so it spins.
 */
function pace(t: Test, ms: number): void {
    if (!t.live) return;
    const end = Date.now() + ms;
    while (Date.now() < end) {
        // waiting
    }
}

function live(t: Test) {
    t.recorded(EKS);
    t.recorded(PRICING);
    t.provider("aws", {
        Access: t.env("AWS_ACCESS_KEY_ID", "AKIAEXAMPLE", { secret: true }),
        Secret: t.env("AWS_SECRET_ACCESS_KEY", "secret", { secret: true }),
    });
    t.http.use(`GET ${EKS}/clusters/:name`, (req, next) => {
        pace(t, 20000);
        return next();
    });
    t.http.use(`GET ${EKS}/clusters/:name/addons/:addon`, (req, next) => {
        pace(t, 10000);
        return next();
    });
}

/** The JSON object an action printed, among retry messages. */
function printed(output: string[]): any {
    const text = output.join("\n");
    return JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));
}

test("recorded: a cluster is created, changed, let into, priced and deleted", (t) => {
    live(t);
    const def = {
        region: "us-east-1",
        name: NAME,
        role_arn: t.env("EKS_ROLE_ARN", "arn:aws:iam::123456789012:role/monk-entities-test-eks-cluster"),
        subnet_ids: t.env("EKS_SUBNETS", "subnet-0aaaaaaaaaaaaaaa1,subnet-0bbbbbbbbbbbbbbb2").split(","),
        kubeconfig_secret: "monk-entities-test-eks-kubeconfig",
        tags: { purpose: "monk-entities-test" },
    };
    const viewer = t.env("EKS_VIEWER_ARN", "arn:aws:iam::123456789012:role/monk-entities-test-eks-viewer");

    const c = t.entity(Cluster, def);
    c.create();
    expect(c.state.adopted).toBe(false);
    c.waitReady(80);
    expect(c.state.status).toBe("ACTIVE");
    expect(c.state.endpoint).toContain(".eks.amazonaws.com");
    expect(c.state.ca).toBeTruthy();
    expect(c.state.kubeconfig_secret).toBe("monk-entities-test-eks-kubeconfig");
    expect(c.state.oidc_issuer).toContain("oidc.eks.us-east-1.amazonaws.com");

    // A second entity for the same cluster is refused.
    const other = t.entity(Cluster, def);
    expect(() => other.create()).toThrow(/already exists; set adopt: true/);

    c.redefine({ ...def, logging: ["api"], tags: { purpose: "monk-entities-test", stage: "updated" } });
    c.update();
    c.waitReady(40);
    c.do("status");
    if (!t.exploring) expect(c.output.join("\n")).toContain(`${NAME}: ACTIVE`);

    const a = t.entity(AccessEntry, { region: "us-east-1", cluster_name: NAME, principal_arn: viewer, policy: "AmazonEKSViewPolicy", namespaces: ["default"] });
    a.create();
    a.waitReady();
    // Replays hold no state: a retried read can be answered with a later one.
    if (!t.exploring) expect(a.state.adopted).toBe(false);
    expect(a.state.policy_arn).toBe("arn:aws:eks::aws:cluster-access-policy/AmazonEKSViewPolicy");
    a.redefine({ region: "us-east-1", cluster_name: NAME, principal_arn: viewer, policy: "AmazonEKSEditPolicy" });
    a.update();
    a.waitReady();
    a.waitDeleted();

    const addon = t.entity(Addon, { region: "us-east-1", cluster_name: NAME, name: "eks-pod-identity-agent" });
    addon.create();
    if (!t.exploring) expect(addon.state.adopted).toBe(false);
    // A DaemonSet add-on is ACTIVE without nodes: there is nothing to run yet.
    addon.waitReady(30);
    expect(addon.state.status).toBe("ACTIVE");
    addon.waitDeleted(40);

    c.do("get-cost-estimate");
    expect(c.output.join("\n")).toContain("Control plane: $0.10 per hour");
    c.do("costs");
    expect(printed(c.output).costs.month.currency).toBe("USD");

    c.waitDeleted(80);
    expect(c.state.kubeconfig_secret).toBeFalsy();
});
