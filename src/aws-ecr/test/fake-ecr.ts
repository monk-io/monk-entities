// A fake ECR JSON API for the aws-ecr package's tests. Every call is a POST
// to / told apart by its X-Amz-Target header, and errors come back as ECR
// sends them: status 400 with the error type in __type.
import { fakeApi, json, Request, Response } from "monk/test";

export const ECR = "https://api.ecr.us-east-1.amazonaws.com";
const ACCOUNT = "123456789012";

export interface FakeImage {
    imageDigest: string;
    imageTags: string[];
    imageSizeInBytes: number;
    imagePushedAt: number;
}

export interface FakeRepository {
    repositoryName: string;
    repositoryArn: string;
    repositoryUri: string;
    imageTagMutability: string;
    scanOnPush: boolean;
    encryptionType: string;
    kmsKey?: string;
    lifecyclePolicy?: string;
    policy?: string;
    tags: Record<string, string>;
    images: FakeImage[];
}

export interface ECRState {
    repositories: Map<string, FakeRepository>;
    /** The calls that changed something, in order: "CreateRepository app", ... */
    changes: string[];
}

function error(type: string, message: string, status = 400): Response {
    return json(status, { __type: type, message });
}

function header(req: Request, name: string): string {
    for (const k of Object.keys(req.headers ?? {})) if (k.toLowerCase() === name) return req.headers[k];
    return "";
}

function view(r: FakeRepository): any {
    const enc: any = { encryptionType: r.encryptionType };
    if (r.kmsKey) enc.kmsKey = r.kmsKey;
    return {
        repositoryArn: r.repositoryArn,
        registryId: ACCOUNT,
        repositoryName: r.repositoryName,
        repositoryUri: r.repositoryUri,
        createdAt: 1765400000,
        imageTagMutability: r.imageTagMutability,
        imageScanningConfiguration: { scanOnPush: r.scanOnPush },
        encryptionConfiguration: enc,
    };
}

function byArn(s: ECRState, arn: string): FakeRepository | undefined {
    for (const r of s.repositories.values()) if (r.repositoryArn === arn) return r;
    return undefined;
}

/** A policy as ECR gives it back: reformatted, which says the same. */
function pretty(text: string): string {
    return JSON.stringify(JSON.parse(text), null, 2);
}

function call(s: ECRState, req: Request): Response {
    const action = header(req, "x-amz-target").replace(/^AmazonEC2ContainerRegistry_V20150921\./, "");
    const b = req.json();
    const r = s.repositories.get(b.repositoryName ?? "");
    const missing = () => error("RepositoryNotFoundException", `The repository with name '${b.repositoryName}' does not exist in the registry with id '${ACCOUNT}'`);
    switch (action) {
        case "CreateRepository": {
            if (r) return error("RepositoryAlreadyExistsException", `The repository with name '${b.repositoryName}' already exists in the registry with id '${ACCOUNT}'`);
            const name = b.repositoryName;
            const nr: FakeRepository = {
                repositoryName: name,
                repositoryArn: `arn:aws:ecr:us-east-1:${ACCOUNT}:repository/${name}`,
                repositoryUri: `${ACCOUNT}.dkr.ecr.us-east-1.amazonaws.com/${name}`,
                imageTagMutability: b.imageTagMutability ?? "MUTABLE",
                scanOnPush: b.imageScanningConfiguration?.scanOnPush ?? false,
                encryptionType: b.encryptionConfiguration?.encryptionType ?? "AES256",
                kmsKey: b.encryptionConfiguration?.encryptionType === "KMS"
                    ? (b.encryptionConfiguration?.kmsKey ?? `arn:aws:kms:us-east-1:${ACCOUNT}:key/aws-ecr`)
                    : undefined,
                tags: {},
                images: [],
            };
            for (const t of b.tags ?? []) nr.tags[t.Key] = t.Value;
            s.repositories.set(name, nr);
            s.changes.push(`CreateRepository ${name}`);
            return json(200, { repository: view(nr) });
        }
        case "DescribeRepositories": {
            const out = [];
            for (const n of b.repositoryNames ?? []) {
                const x = s.repositories.get(n);
                if (!x) return error("RepositoryNotFoundException", `The repository with name '${n}' does not exist in the registry with id '${ACCOUNT}'`);
                out.push(view(x));
            }
            return json(200, { repositories: out });
        }
        case "ListTagsForResource": {
            const x = byArn(s, b.resourceArn);
            if (!x) return error("RepositoryNotFoundException", "repository not found");
            return json(200, { tags: Object.entries(x.tags).map(([Key, Value]) => ({ Key, Value })) });
        }
        case "TagResource": {
            const x = byArn(s, b.resourceArn);
            if (!x) return error("RepositoryNotFoundException", "repository not found");
            for (const t of b.tags ?? []) x.tags[t.Key] = t.Value;
            s.changes.push(`TagResource ${x.repositoryName}`);
            return json(200, {});
        }
        case "UntagResource": {
            const x = byArn(s, b.resourceArn);
            if (!x) return error("RepositoryNotFoundException", "repository not found");
            for (const k of b.tagKeys ?? []) delete x.tags[k];
            s.changes.push(`UntagResource ${x.repositoryName}`);
            return json(200, {});
        }
        case "PutImageTagMutability":
            if (!r) return missing();
            r.imageTagMutability = b.imageTagMutability;
            s.changes.push(`PutImageTagMutability ${r.repositoryName} ${b.imageTagMutability}`);
            return json(200, { registryId: ACCOUNT, repositoryName: r.repositoryName, imageTagMutability: r.imageTagMutability });
        case "PutImageScanningConfiguration":
            if (!r) return missing();
            r.scanOnPush = !!b.imageScanningConfiguration?.scanOnPush;
            s.changes.push(`PutImageScanningConfiguration ${r.repositoryName} ${r.scanOnPush}`);
            return json(200, { registryId: ACCOUNT, repositoryName: r.repositoryName, imageScanningConfiguration: { scanOnPush: r.scanOnPush } });
        case "PutLifecyclePolicy":
            if (!r) return missing();
            try {
                JSON.parse(b.lifecyclePolicyText);
            } catch (_e) {
                return error("InvalidParameterException", "Invalid parameter at 'LifecyclePolicyText' failed to satisfy constraint: 'Lifecycle policy validation failure'");
            }
            r.lifecyclePolicy = b.lifecyclePolicyText;
            s.changes.push(`PutLifecyclePolicy ${r.repositoryName}`);
            return json(200, { registryId: ACCOUNT, repositoryName: r.repositoryName, lifecyclePolicyText: b.lifecyclePolicyText });
        case "GetLifecyclePolicy":
            if (!r) return missing();
            if (r.lifecyclePolicy === undefined) return error("LifecyclePolicyNotFoundException", "Lifecycle policy does not exist for the repository");
            return json(200, { registryId: ACCOUNT, repositoryName: r.repositoryName, lifecyclePolicyText: pretty(r.lifecyclePolicy) });
        case "DeleteLifecyclePolicy":
            if (!r) return missing();
            if (r.lifecyclePolicy === undefined) return error("LifecyclePolicyNotFoundException", "Lifecycle policy does not exist for the repository");
            delete r.lifecyclePolicy;
            s.changes.push(`DeleteLifecyclePolicy ${r.repositoryName}`);
            return json(200, { registryId: ACCOUNT, repositoryName: r.repositoryName });
        case "SetRepositoryPolicy":
            if (!r) return missing();
            r.policy = b.policyText;
            s.changes.push(`SetRepositoryPolicy ${r.repositoryName}`);
            return json(200, { registryId: ACCOUNT, repositoryName: r.repositoryName, policyText: b.policyText });
        case "GetRepositoryPolicy":
            if (!r) return missing();
            if (r.policy === undefined) return error("RepositoryPolicyNotFoundException", "Repository policy does not exist");
            return json(200, { registryId: ACCOUNT, repositoryName: r.repositoryName, policyText: pretty(r.policy) });
        case "DeleteRepositoryPolicy":
            if (!r) return missing();
            if (r.policy === undefined) return error("RepositoryPolicyNotFoundException", "Repository policy does not exist");
            delete r.policy;
            s.changes.push(`DeleteRepositoryPolicy ${r.repositoryName}`);
            return json(200, { registryId: ACCOUNT, repositoryName: r.repositoryName });
        case "DescribeImages": {
            if (!r) return missing();
            const start = b.nextToken ? Number(b.nextToken) : 0;
            const size = b.maxResults ?? 100;
            const page = r.images.slice(start, start + size).map((i) => ({ registryId: ACCOUNT, repositoryName: r.repositoryName, ...i }));
            const out: any = { imageDetails: page };
            if (start + size < r.images.length) out.nextToken = String(start + size);
            return json(200, out);
        }
        case "DeleteRepository":
            if (!r) return missing();
            if (r.images.length > 0 && !b.force) {
                return error("RepositoryNotEmptyException", `The repository with name '${r.repositoryName}' in registry with id '${ACCOUNT}' cannot be deleted because it still contains images`);
            }
            s.repositories.delete(r.repositoryName);
            s.changes.push(`DeleteRepository ${r.repositoryName}`);
            return json(200, { repository: view(r) });
        case "GetAuthorizationToken":
            s.changes.push("GetAuthorizationToken");
            return json(200, { authorizationData: [{
                authorizationToken: "QVdTOmZha2UtcmVnaXN0cnktcGFzc3dvcmQ=",
                expiresAt: 1765454400,
                proxyEndpoint: `https://${ACCOUNT}.dkr.ecr.us-east-1.amazonaws.com`,
            }] });
        default:
            return error("UnknownOperationException", `unknown operation ${action}`);
    }
}

/** Puts a repository in the fake, as made by someone else. */
export function addRepository(s: ECRState, name: string, tags: Record<string, string> = {}): FakeRepository {
    const r: FakeRepository = {
        repositoryName: name,
        repositoryArn: `arn:aws:ecr:us-east-1:${ACCOUNT}:repository/${name}`,
        repositoryUri: `${ACCOUNT}.dkr.ecr.us-east-1.amazonaws.com/${name}`,
        imageTagMutability: "MUTABLE",
        scanOnPush: false,
        encryptionType: "AES256",
        tags,
        images: [],
    };
    s.repositories.set(name, r);
    return r;
}

/** Pushes an image of size bytes to a repository in the fake. */
export function pushImage(s: ECRState, name: string, tag: string, bytes: number): void {
    const r = s.repositories.get(name);
    if (!r) throw new Error(`no repository ${name}`);
    const n = r.images.length + 1;
    r.images.push({ imageDigest: `sha256:${String(n).padStart(64, "0")}`, imageTags: tag ? [tag] : [], imageSizeInBytes: bytes, imagePushedAt: 1765400000 + n });
}

export const ecr = fakeApi<ECRState>(ECR, () => {
    const st: ECRState = { repositories: new Map(), changes: [] };
    return { state: st, routes: { "POST /": (req) => call(st, req) } };
});
