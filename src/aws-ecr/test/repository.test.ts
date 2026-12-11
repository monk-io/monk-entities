// Tests for the aws-ecr repository, run by `monk entity test src/aws-ecr`,
// against the fakes in fake-ecr.ts and fake-pricing.ts.
import { test, expect, json, Test } from "monk/test";
import { adoptionContract } from "../../monkec/test/adoption.ts";
import { Repository, RepositoryDefinition } from "../repository.ts";
import { ecr, addRepository, pushImage, ECR } from "./fake-ecr.ts";
import { pricing, PRICING } from "./fake-pricing.ts";

const LIFECYCLE = {
    rules: [{
        rulePriority: 1,
        description: "expire untagged images after a day",
        selection: { tagStatus: "untagged", countType: "sinceImagePushed", countUnit: "days", countNumber: 1 },
        action: { type: "expire" },
    }],
};

const LAMBDA_PULL = {
    Version: "2012-10-17",
    Statement: [{
        Sid: "LambdaPull",
        Effect: "Allow",
        Principal: { Service: "lambda.amazonaws.com" },
        Action: ["ecr:BatchGetImage", "ecr:GetDownloadUrlForLayer"],
    }],
};

const REPO: RepositoryDefinition = {
    region: "us-east-1",
    repository_name: "shop/api",
    scan_on_push: true,
    lifecycle_policy: LIFECYCLE,
    repository_policy: LAMBDA_PULL,
    tags: { team: "shop" },
};

const GB = 1024 * 1024 * 1024;

/** The JSON the costs action printed last (retries may print before it). */
function printed(output: string[]): any {
    return JSON.parse(output[output.length - 1] ?? "");
}

function aws(t: Test) {
    t.provider("aws", { Access: "AKIAEXAMPLE", Secret: "secret" });
}

test("a repository is created with its lifecycle and repository policies", (t) => {
    aws(t);
    const api = t.use(ecr);
    const r = t.entity(Repository, REPO);
    r.create();
    r.waitReady();
    const live = api.state.repositories.get("shop/api");
    expect(live?.imageTagMutability).toBe("MUTABLE");
    expect(live?.scanOnPush).toBe(true);
    expect(live?.encryptionType).toBe("AES256");
    expect(live?.tags.team).toBe("shop");
    expect(live?.tags["monk.io/owner"]).toContain("repository");
    expect(JSON.parse(live?.lifecyclePolicy ?? "{}")).toEqual(LIFECYCLE);
    expect(JSON.parse(live?.policy ?? "{}")).toEqual(LAMBDA_PULL);
    expect(r.state.repository_name).toBe("shop/api");
    expect(r.state.repository_uri).toBe("123456789012.dkr.ecr.us-east-1.amazonaws.com/shop/api");
    expect(r.state.repository_arn).toBe("arn:aws:ecr:us-east-1:123456789012:repository/shop/api");
    expect(r.state.registry_id).toBe("123456789012");
    expect(r.state.existing).toBe(false);
    if (!t.exploring) {
        expect(api.state.changes).toEqual(["CreateRepository shop/api", "PutLifecyclePolicy shop/api", "SetRepositoryPolicy shop/api"]);
    }
});

test("an unchanged repository is left alone; changes converge", (t) => {
    aws(t);
    const api = t.use(ecr);
    const r = t.entity(Repository, REPO);
    r.create();
    const made = api.state.changes.length;

    // ECR hands policies back reformatted; that is no change.
    r.update();
    if (!t.exploring) expect(api.state.changes.length).toBe(made);

    // A change made outside Monk is put back on the next update.
    const drifted = api.state.repositories.get("shop/api");
    if (drifted) drifted.lifecyclePolicy = JSON.stringify({ rules: [] });
    r.update();
    expect(JSON.parse(api.state.repositories.get("shop/api")?.lifecyclePolicy ?? "{}")).toEqual(LIFECYCLE);

    const lifecycle = { rules: [{ ...LIFECYCLE.rules[0], selection: { tagStatus: "any", countType: "imageCountMoreThan", countNumber: 5 } }] };
    r.redefine({ ...REPO, image_tag_mutability: "IMMUTABLE", scan_on_push: false, lifecycle_policy: lifecycle, tags: { env: "prod" } });
    r.update();
    const live = api.state.repositories.get("shop/api");
    expect(live?.imageTagMutability).toBe("IMMUTABLE");
    expect(live?.scanOnPush).toBe(false);
    expect(JSON.parse(live?.lifecyclePolicy ?? "{}")).toEqual(lifecycle);
    expect(JSON.parse(live?.policy ?? "{}")).toEqual(LAMBDA_PULL);
    expect(live?.tags.env).toBe("prod");
    expect(live?.tags.team).toBe(undefined);
    expect(live?.tags["monk.io/owner"]).toContain("repository");
    if (!t.exploring) expect(api.state.changes.filter((c) => c === "SetRepositoryPolicy shop/api").length).toBe(1);
});

test("policies left out are removed, and added again as JSON strings", (t) => {
    aws(t);
    const api = t.use(ecr);
    const r = t.entity(Repository, REPO);
    r.create();
    r.redefine({ ...REPO, lifecycle_policy: undefined, repository_policy: undefined });
    r.update();
    let live = api.state.repositories.get("shop/api");
    expect(live?.lifecyclePolicy).toBe(undefined);
    expect(live?.policy).toBe(undefined);
    if (!t.exploring) expect(api.state.changes.slice(-2)).toEqual(["DeleteLifecyclePolicy shop/api", "DeleteRepositoryPolicy shop/api"]);

    // Nothing to remove: nothing is sent.
    const before = api.state.changes.length;
    r.update();
    if (!t.exploring) expect(api.state.changes.length).toBe(before);

    r.redefine({ ...REPO, lifecycle_policy: JSON.stringify(LIFECYCLE), repository_policy: JSON.stringify(LAMBDA_PULL) });
    r.update();
    live = api.state.repositories.get("shop/api");
    expect(JSON.parse(live?.lifecyclePolicy ?? "{}")).toEqual(LIFECYCLE);
    expect(JSON.parse(live?.policy ?? "{}")).toEqual(LAMBDA_PULL);
});

test("numbers given as strings in a lifecycle policy are sent as numbers", (t) => {
    aws(t);
    const api = t.use(ecr);
    const lifecycle = { rules: [{ rulePriority: "1", selection: { tagStatus: "any", countType: "imageCountMoreThan", countNumber: "10" }, action: { type: "expire" } }] };
    const r = t.entity(Repository, { ...REPO, lifecycle_policy: lifecycle });
    r.create();
    const sent = JSON.parse(api.state.repositories.get("shop/api")?.lifecyclePolicy ?? "{}");
    expect(sent.rules[0].rulePriority).toBe(1);
    expect(sent.rules[0].selection.countNumber).toBe(10);
});

test("a repository someone else made is used as it is and left in place, with adopt: true", (t) => {
    aws(t);
    const api = t.use(ecr);
    addRepository(api.state, "shop/api", { owner: "someone-else" });
    const r = t.entity(Repository, { ...REPO, force_delete: true, adopt: true });
    r.create();
    r.waitReady();
    expect(r.state.existing).toBe(true);
    expect(r.state.repository_uri).toBe("123456789012.dkr.ecr.us-east-1.amazonaws.com/shop/api");
    r.redefine({ ...REPO, image_tag_mutability: "IMMUTABLE", force_delete: true, adopt: true });
    r.update();
    r.waitDeleted();
    const live = api.state.repositories.get("shop/api");
    expect(live?.imageTagMutability).toBe("MUTABLE");
    expect(live?.lifecyclePolicy).toBe(undefined);
    expect(live?.policy).toBe(undefined);
    expect(live?.tags).toEqual({ owner: "someone-else" });
    if (!t.exploring) expect(api.state.changes).toEqual([]);
    r.do("costs");
    expect(printed(r.output).costs.month.amount).toBe("0.00");
});

test("a create that failed after making the repository is finished on its next run", (t) => {
    aws(t);
    const api = t.use(ecr);
    api.fault("POST /", 400, { times: 1, when: (req) => (req.headers["X-Amz-Target"] ?? "").indexOf("PutLifecyclePolicy") >= 0 });
    const r = t.entity(Repository, REPO);
    expect(() => r.create()).toThrow(/PutLifecyclePolicy/);
    expect(api.state.repositories.size).toBe(1);
    // Its owner tag says it is this entity's own.
    r.create();
    expect(r.state.existing).toBe(false);
    const live = api.state.repositories.get("shop/api");
    expect(JSON.parse(live?.lifecyclePolicy ?? "{}")).toEqual(LIFECYCLE);
    expect(JSON.parse(live?.policy ?? "{}")).toEqual(LAMBDA_PULL);
    expect(api.state.changes.filter((c) => c.startsWith("CreateRepository")).length).toBe(1);
}, { explore: false });

test("a repository whose create answer was lost is not created twice", (t) => {
    aws(t);
    const api = t.use(ecr);
    api.fault("POST /", "lost", { times: 1, when: (req) => (req.headers["X-Amz-Target"] ?? "").indexOf("CreateRepository") >= 0 });
    const r = t.entity(Repository, REPO);
    r.create();
    expect(api.state.repositories.size).toBe(1);
    expect(r.state.existing).toBe(false);
    expect(api.state.changes).toEqual(["CreateRepository shop/api", "PutLifecyclePolicy shop/api", "SetRepositoryPolicy shop/api"]);
    r.waitDeleted();
    expect(api.state.repositories.size).toBe(0);
}, { explore: false });

test("encryption can't change once the repository exists", (t) => {
    aws(t);
    const api = t.use(ecr);
    const r = t.entity(Repository, { ...REPO, encryption_type: "KMS", kms_key: "arn:aws:kms:us-east-1:123456789012:key/k1" });
    r.create();
    expect(api.state.repositories.get("shop/api")?.kmsKey).toBe("arn:aws:kms:us-east-1:123456789012:key/k1");
    r.redefine({ ...REPO, encryption_type: "KMS", kms_key: "arn:aws:kms:us-east-1:123456789012:key/k2" });
    expect(() => r.update()).toThrow(/encryption_type and kms_key can't change.*KMS with key arn:aws:kms:us-east-1:123456789012:key\/k1/);
    r.redefine({ ...REPO });
    expect(() => r.update()).toThrow(/can't change/);
});

test("bad definitions are refused before anything is sent", (t) => {
    aws(t);
    const api = t.use(ecr);
    expect(() => t.entity(Repository, { ...REPO, repository_name: "Shop/API" }).create()).toThrow(/not one ECR takes/);
    expect(() => t.entity(Repository, { ...REPO, kms_key: "k1" }).create()).toThrow(/kms_key needs encryption_type: KMS/);
    expect(api.state.repositories.size).toBe(0);
    if (!t.exploring) expect(t.http.requests().length).toBe(0);
});

test("the repository name can't change", (t) => {
    aws(t);
    t.use(ecr);
    const r = t.entity(Repository, REPO);
    r.create();
    r.redefine({ ...REPO, repository_name: "shop/web" });
    expect(() => r.update()).toThrow(/repository_name can't change/);
});

test("a repository deleted elsewhere is made again on update", (t) => {
    aws(t);
    const api = t.use(ecr);
    const r = t.entity(Repository, REPO);
    r.create();
    api.state.repositories.delete("shop/api");
    r.update();
    expect(api.state.repositories.get("shop/api")?.tags["monk.io/owner"]).toContain("repository");
    expect(r.state.existing).toBe(false);
});

test("a repository with images is not deleted unless force_delete is set", (t) => {
    aws(t);
    const api = t.use(ecr);
    const r = t.entity(Repository, REPO);
    r.create();
    pushImage(api.state, "shop/api", "v1", 1000);
    expect(() => r.delete()).toThrow(/still holds images; delete them first, or set force_delete: true/);
    expect(api.state.repositories.size).toBe(1);

    r.redefine({ ...REPO, force_delete: true });
    r.waitDeleted();
    expect(api.state.repositories.size).toBe(0);
    // Gone already: deleting again is done.
    r.delete();
});

test("list-images shows the images and counts them", (t) => {
    aws(t);
    const api = t.use(ecr);
    const r = t.entity(Repository, REPO);
    r.create();
    pushImage(api.state, "shop/api", "v1", 50 * 1024 * 1024);
    pushImage(api.state, "shop/api", "", 25 * 1024 * 1024);
    r.do("list-images");
    const out = r.output.join("\n");
    expect(out).toContain("2 image(s) in 123456789012.dkr.ecr.us-east-1.amazonaws.com/shop/api, 75.0 MB");
    expect(out).toContain("v1  sha256:");
    expect(out).toContain("<untagged>");
    expect(r.state.image_count).toBe(2);
});

test("costs are storage at the Price List price", (t) => {
    aws(t);
    const api = t.use(ecr);
    const prices = t.use(pricing);
    const r = t.entity(Repository, REPO);
    r.do("costs");
    expect(printed(r.output)).toEqual({ type: "aws-ecr-repository", costs: { month: { amount: "0.00", currency: "USD" } } });

    r.create();
    pushImage(api.state, "shop/api", "v1", 2 * GB);
    pushImage(api.state, "shop/api", "v2", 1 * GB);
    prices.state.storagePrice = "0.1100000000";
    r.do("costs");
    expect(printed(r.output)).toEqual({ type: "aws-ecr-repository", costs: { month: { amount: "0.33", currency: "USD" } } });
    r.do("get-cost-estimate");
    const out = r.output.join("\n");
    expect(out).toContain("Images:     2, 3.000 GB");
    expect(out).toContain("$0.1100 per GB-month (AWS Price List API)");
    expect(out).toContain("$0.33 per month");
    if (!t.exploring) expect(prices.state.requests).toContain("AmazonECR us-east-1");
});

test("costs fall back to the built-in price when the Price List API fails", (t) => {
    aws(t);
    const api = t.use(ecr);
    t.http.handle(`POST ${PRICING}/`, () => json(403, { __type: "AccessDeniedException", message: "not allowed" }));
    const r = t.entity(Repository, REPO);
    r.create();
    pushImage(api.state, "shop/api", "v1", 5 * GB);
    r.do("get-cost-estimate");
    const out = r.output.join("\n");
    expect(out).toContain("$0.1000 per GB-month (built-in price of 2026-12-10 (Price List API failed");
    expect(out).toContain("$0.50 per month");
    r.do("costs");
    expect(printed(r.output).costs.month.amount).toBe("0.50");
    if (!t.exploring) expect(t.http.requests().every((x) => x.indexOf(ECR) >= 0 || x.indexOf(PRICING) >= 0)).toBe(true);
});

test("docker-login writes the registry password to a Monk secret, never to state or output", (t) => {
    aws(t);
    t.use(ecr);
    const r = t.entity(Repository, { ...REPO, docker_password_secret: "shop-registry-password" });
    r.create();
    r.waitReady();
    r.do("docker-login");
    expect(r.state.docker_password_secret).toBe("shop-registry-password");
    expect(r.state.docker_password_expires_at).toBe("2025-12-11T12:00:00.000Z");
    expect(r.output.join("\n")).toContain("docker login --username AWS --password-stdin 123456789012.dkr.ecr.us-east-1.amazonaws.com");
    expect(r.output.join("\n")).not.toContain("fake-registry-password");
    expect(JSON.stringify(r.state)).not.toContain("fake-registry-password");

    // Another secret named by argument replaces the first.
    r.do("docker-login", { secret: "other-password" });
    expect(r.state.docker_password_secret).toBe("other-password");

    r.waitDeleted();
    expect(r.state.docker_password_secret).toBeFalsy();
});

test("docker-login needs a secret name", (t) => {
    aws(t);
    t.use(ecr);
    const r = t.entity(Repository, REPO);
    r.create();
    r.waitReady();
    expect(() => r.do("docker-login")).toThrow("which Monk secret");
});

// The adoption rule (doc/resilience.md): someone else's repository is refused
// without adopt: true, used as it is with it, and a repository whose create
// answer was lost is this entity's.
let contractApi: any;
adoptionContract("an ECR repository", {
    entity: Repository,
    definition: REPO,
    setup: (t) => { aws(t); contractApi = t.use(ecr); },
    foreign: (_t) => { addRepository(contractApi.state, "shop/api", { owner: "someone-else" }); },
    exists: (_t) => contractApi.state.repositories.has("shop/api"),
    writes: (_t) => contractApi.state.changes.length,
    loseCreate: (_t) => contractApi.fault("POST /", "lost", { times: 1, when: (req: any) => (req.headers["X-Amz-Target"] ?? "").indexOf("CreateRepository") >= 0 }),
});
