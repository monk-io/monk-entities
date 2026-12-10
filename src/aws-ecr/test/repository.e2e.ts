// End-to-end: a repository for a container image Lambda function, run by
// Monk from e2e/repository.yaml against the cluster's AWS credentials, with
// a lifecycle policy, a policy letting Lambda pull, and an app wired to its
// URI; then changed in place.
//
//   monk entity test --e2e src/aws-ecr
//
// The repository is deleted (force_delete, with any images) when the test
// ends.
import { e2e, expect } from "monk/e2e";
import { Repository } from "../repository.ts";

const REPO = "aws-ecr-e2e/repository";
const STACK = "aws-ecr-e2e/stack";

const CREATED = { step: "created", mutability: "MUTABLE", scan: "true", days: "1" };
const UPDATED = { step: "updated", mutability: "IMMUTABLE", scan: "false", days: "7" };

e2e("a repository with lifecycle and Lambda pull policies serves an app, and changes in place", (c) => {
    c.load("e2e/repository.yaml", { vars: CREATED });
    c.run(STACK, { wait: false });
    c.waitReady(STACK, { timeout: 300 });

    const name = `monk-entities-test/e2e-${c.id}`;
    const r = c.entity(Repository, REPO);
    expect(r.ready).toBe(true);
    expect(r.state.existing ?? false).toBe(false);
    expect(r.state.repository_name).toBe(name);
    expect(r.state.repository_uri).toContain(`.dkr.ecr.us-east-1.amazonaws.com/${name}`);
    expect(r.state.repository_arn).toContain(`:repository/${name}`);
    expect((r.state.registry_id ?? "").length).toBe(12);

    c.waitLogs("aws-ecr-e2e/app", `repository-uri=${r.state.repository_uri} repository-arn=${r.state.repository_arn}`, { timeout: 300 });

    c.do(REPO, "list-images");
    c.do(REPO, "get-cost-estimate");
    c.do(REPO, "costs");

    // Immutable tags, no scanning, another lifecycle rule and tag: the same
    // repository, changed in place.
    c.load("e2e/repository.yaml", { vars: UPDATED });
    c.update("aws-ecr-e2e/stack");
    const after = c.entity(Repository, REPO);
    expect(after.state.repository_arn).toBe(r.state.repository_arn);
    expect(after.state.repository_uri).toBe(r.state.repository_uri);
    expect(after.state.existing ?? false).toBe(false);

    // Unchanged: another update changes nothing and keeps it.
    c.update("aws-ecr-e2e/stack");
    expect(c.entity(Repository, REPO).state.repository_arn).toBe(r.state.repository_arn);
});
