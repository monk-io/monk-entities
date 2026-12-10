// End-to-end: IAM run by Monk from e2e/iam.yaml against the cluster's AWS
// credentials: a managed policy, a role with it attached, and a user with
// an access key written to Monk secrets, which a container then uses to ask
// STS who it is.
//
//   monk entity test --e2e src/aws-iam
import { e2e, expect } from "monk/e2e";
import { IAMPolicy } from "../policy.ts";
import { IAMRole } from "../role.ts";
import { IAMUser } from "../user.ts";

e2e("a role with a policy, and a user whose access key works from a container", (c) => {
    c.load("e2e/iam.yaml");
    c.run("aws-iam-e2e/stack", { wait: false });
    c.waitReady("aws-iam-e2e/stack", { timeout: 900 });

    const name = `monk-entities-test-e2e-${c.id}`;
    const policy = c.entity(IAMPolicy, "aws-iam-e2e/policy");
    expect(policy.ready).toBe(true);
    expect(policy.state.existing ?? false).toBe(false);
    const policyArn = policy.state.policy_arn ?? "";
    expect(policyArn).toContain(`:policy/monk-entities-test/${name}`);

    const role = c.entity(IAMRole, "aws-iam-e2e/role");
    expect(role.ready).toBe(true);
    expect(role.state.existing ?? false).toBe(false);
    expect(role.state.role_arn ?? "").toContain(`:role/${name}`);

    // The user's key is in Monk secrets; state has only its ID.
    const user = c.entity(IAMUser, "aws-iam-e2e/user");
    expect(user.ready).toBe(true);
    expect(user.state.existing ?? false).toBe(false);
    const userArn = user.state.user_arn ?? "";
    expect(userArn).toContain(`:user/${name}`);
    expect(user.state.access_key_id ?? "").toMatch(/^AKIA/);
    expect(user.state.attached_policies).toEqual([policyArn]);
    expect(JSON.stringify(user.state)).not.toContain("SecretAccessKey");

    // A container given the key from the secrets is that user to AWS.
    c.waitLogs("aws-iam-e2e/caller-probe", `caller-ok ${userArn}`, { timeout: 600 });

    c.do("aws-iam-e2e/policy", "get-info");
    c.do("aws-iam-e2e/role", "get-info");
    c.do("aws-iam-e2e/user", "get-user-info");
    c.do("aws-iam-e2e/user", "list-access-keys");
});
