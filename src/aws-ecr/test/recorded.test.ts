// A repository's life against the real ECR API, replayed from
// test/recordings/ on plain runs: created with a lifecycle policy and a
// policy letting Lambda pull, changed in place, updated again with nothing
// to change (ECR hands policies back reformatted, which must not count as a
// change), stripped of both policies, its images listed and its cost
// estimated, and deleted. No images are pushed: that needs a Docker client.
//
// Record it again with:
//   set -a; . <file with AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY>; set +a
//   monk entity test --record --run recorded src/aws-ecr
// then replace the account ID in test/recordings/ with 123456789012. The
// recorder redacts GetAuthorizationToken's authorizationToken; replace its
// placeholder with QVdTOmZha2UtcmVnaXN0cnktcGFzc3dvcmQ= ("AWS:fake-registry-password"),
// so docker-login can decode it on replay.
import { test, expect, Test } from "monk/test";
import { Repository, RepositoryDefinition } from "../repository.ts";

const ECR = "https://api.ecr.us-east-1.amazonaws.com";
const PRICING = "https://api.pricing.us-east-1.amazonaws.com";
const NAME = "monk-entities-test/ecr-recorded";

function live(t: Test) {
    t.recorded(ECR);
    t.recorded(PRICING);
    t.provider("aws", {
        Access: t.env("AWS_ACCESS_KEY_ID", "AKIAEXAMPLE", { secret: true }),
        Secret: t.env("AWS_SECRET_ACCESS_KEY", "secret", { secret: true }),
    });
}

const DEF: RepositoryDefinition = {
    region: "us-east-1",
    repository_name: NAME,
    scan_on_push: true,
    lifecycle_policy: {
        rules: [{
            rulePriority: 1,
            description: "expire untagged images after a day",
            selection: { tagStatus: "untagged", countType: "sinceImagePushed", countUnit: "days", countNumber: 1 },
            action: { type: "expire" },
        }],
    },
    repository_policy: {
        Version: "2012-10-17",
        Statement: [{
            Sid: "LambdaPull",
            Effect: "Allow",
            Principal: { Service: "lambda.amazonaws.com" },
            Action: ["ecr:BatchGetImage", "ecr:GetDownloadUrlForLayer"],
        }],
    },
    tags: { purpose: "monk-entities-test" },
};

/** Whether a step's output says it changed the repository. */
function changed(output: string[]): boolean {
    return /set |replaced|turned|updated tags|removed/.test(output.join("\n"));
}

test("recorded: a repository is created with policies, changed, listed, costed and deleted", (t) => {
    live(t);
    const r = t.entity(Repository, DEF);
    r.create();
    r.waitReady();
    expect(r.state.existing).toBe(false);
    expect(r.state.repository_uri).toContain(`.dkr.ecr.us-east-1.amazonaws.com/${NAME}`);
    expect(r.state.repository_arn).toContain(`:repository/${NAME}`);
    expect((r.state.registry_id ?? "").length).toBe(12);

    // Changed in place: mutability, scanning, the lifecycle rule and tags.
    const changedDef: RepositoryDefinition = {
        ...DEF,
        image_tag_mutability: "IMMUTABLE",
        scan_on_push: false,
        lifecycle_policy: {
            rules: [{
                rulePriority: 1,
                description: "keep the 10 newest images",
                selection: { tagStatus: "any", countType: "imageCountMoreThan", countNumber: 10 },
                action: { type: "expire" },
            }],
        },
        tags: { purpose: "monk-entities-test", step: "updated" },
    };
    r.redefine(changedDef);
    r.update();
    if (!t.exploring) expect(r.output.join("\n")).toContain("replaced the lifecycle policy");

    // Nothing to change: nothing is written.
    r.update();
    if (!t.exploring) expect(changed(r.output)).toBe(false);

    // Both policies left out: both removed.
    r.redefine({ ...changedDef, lifecycle_policy: undefined, repository_policy: undefined });
    r.update();
    if (!t.exploring) {
        expect(r.output.join("\n")).toContain("removed the lifecycle policy");
        expect(r.output.join("\n")).toContain("removed the repository policy");
    }

    // A registry password goes to a Monk secret, not to output or state.
    // The recording's token is replaced with a fake one after recording.
    r.do("docker-login", { secret: "monk-entities-test-ecr-password" });
    expect(r.state.docker_password_secret).toBe("monk-entities-test-ecr-password");
    expect(r.output.join("\n")).toContain("docker login --username AWS --password-stdin");

    r.do("list-images");
    expect(r.output.join("\n")).toContain("0 image(s)");
    expect(r.state.image_count).toBe(0);
    r.do("get-cost-estimate");
    expect(r.output.join("\n")).toContain("per GB-month (AWS Price List API)");
    r.do("costs");
    expect(JSON.parse(r.output[r.output.length - 1])).toEqual({ type: "aws-ecr-repository", costs: { month: { amount: "0.00", currency: "USD" } } });

    r.delete();
});
