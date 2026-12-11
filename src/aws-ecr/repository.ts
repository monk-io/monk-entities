import { action, Args } from "monkec/base";
import { ensureCreated } from "monkec/resilience";
import cli from "cli";
import secret from "secret";
import { ECREntity, ECRDefinition, awsErrorType, flatStrings, tagList, tagMap } from "./ecr-base.ts";
import { storagePrice } from "./ecr-pricing.ts";

/** The tag that says which Monk entity made a repository. */
const OWNER_TAG = "monk.io/owner";

/** Repository names ECR takes: lowercase parts split by ., _, - and / (2 to 256 characters). */
const NAME_PATTERN = /^(?:[a-z0-9]+(?:[._-][a-z0-9]+)*\/)*[a-z0-9]+(?:[._-][a-z0-9]+)*$/;

/** Bytes in a GB, as AWS bills storage. */
const GB = 1024 * 1024 * 1024;

/**
 * An Amazon ECR private repository.
 * @interface RepositoryDefinition
 */
export interface RepositoryDefinition extends ECRDefinition {
    /**
     * @description Repository name, e.g. my-app or team/my-app (lowercase; fixed once created)
     * @minLength 2
     * @maxLength 256
     */
    repository_name: string;

    /**
     * @description MUTABLE (the default) lets a tag be pushed again; IMMUTABLE refuses to overwrite one
     */
    image_tag_mutability?: "MUTABLE" | "IMMUTABLE";

    /**
     * @description Scan images for vulnerabilities when pushed (basic scanning)
     */
    scan_on_push?: boolean;

    /**
     * @description AES256 (the default, S3-managed keys) or KMS; fixed once created
     */
    encryption_type?: "AES256" | "KMS";

    /**
     * @description KMS key ARN or ID, with encryption_type KMS (the aws/ecr key when left out); fixed once created
     */
    kms_key?: string;

    /**
     * @description Lifecycle policy, as YAML or a JSON string ({"rules": [...]}); removed from the repository when left out
     */
    lifecycle_policy?: any;

    /**
     * @description Repository policy, as YAML or a JSON string, e.g. to let lambda.amazonaws.com pull; removed when left out
     */
    repository_policy?: any;

    /**
     * @description Tags for the repository
     */
    tags?: Record<string, string>;

    /**
     * @description Delete the repository's images with it; without this, deleting a repository that holds images fails
     */
    force_delete?: boolean;

    /**
     * @description Name of a Monk secret the docker-login action writes the registry password to (valid 12 hours, as ECR passwords are); removed when the entity is deleted
     */
    docker_password_secret?: string;
}

/**
 * What the repository is in ECR.
 * @interface RepositoryState
 */
export interface RepositoryState {
    /** @description Repository name */
    repository_name?: string;

    /** @description The Monk secret docker-login last wrote the registry password to */
    docker_password_secret?: string;

    /** @description When that password expires (ISO 8601) */
    docker_password_expires_at?: string;
    /** @description URI to push and pull, e.g. 123456789012.dkr.ecr.us-east-1.amazonaws.com/my-app */
    repository_uri?: string;
    /** @description Repository ARN, for IAM policies */
    repository_arn?: string;
    /** @description AWS account ID of the registry */
    registry_id?: string;
    /** @description The repository existed and was not made by this entity; it is neither changed nor deleted */
    existing?: boolean;
    /** @description Encryption the repository was created with */
    encryption_type?: string;
    /** @description KMS key asked for at create, if any */
    kms_key?: string;
    /** @description Number of images, as last counted by list-images or the cost actions */
    image_count?: number;
}

/**
 * @description Amazon ECR private repository.
 * Creates a repository for container images, keeps its tag mutability,
 * scan-on-push setting, lifecycle policy, repository policy and tags as
 * defined, and deletes it (refusing while it holds images, unless
 * force_delete is set). A repository of that name that exists already and
 * was not made by this entity is used as it is and left in place.
 *
 * ## Secrets
 * - Reads: none (authenticated via AWS provider)
 * - Writes: none
 *
 * ## State Fields for Composition
 * - `state.repository_uri` - where to push and pull images, e.g. for a Lambda image_uri
 * - `state.repository_arn` - for IAM policies
 * - `state.registry_id` - the account ID of the registry
 *
 * ## Composing with Other Entities
 * Works with:
 * - `aws-lambda/lambda-function` - container image functions pull from `state.repository_uri` (let lambda.amazonaws.com pull in repository_policy)
 * - `aws-iam/iam-policy` - grant push or pull on `state.repository_arn`
 */
export class Repository extends ECREntity<RepositoryDefinition, RepositoryState> {
    static readonly readiness = { period: 5, initialDelay: 1, attempts: 12 };

    /** update() runs every time, so changes made outside Monk are put back too. */
    protected override isIdempotentUpdateEnabled(): boolean {
        return false;
    }

    override create(): void {
        const d = this.definition;
        this.validate();
        const encryption = this.encryption();
        const { resource, adopted } = ensureCreated<any>({
            find: () => this.describe(d.repository_name),
            create: () => this.send("CreateRepository", {
                repositoryName: d.repository_name,
                imageTagMutability: d.image_tag_mutability ?? "MUTABLE",
                imageScanningConfiguration: { scanOnPush: !!d.scan_on_push },
                encryptionConfiguration: encryption,
                tags: tagList({ ...flatStrings(d.tags), [OWNER_TAG]: this.path }),
            }, false).repository,
            what: `repository ${d.repository_name}`,
        });
        this.note(resource);
        // A repository found first is this entity's only if it carries its
        // owner tag: a create of its own whose step failed afterwards.
        const owned = !adopted || this.tags(resource.repositoryArn)[OWNER_TAG] === this.path;
        this.state.existing = !owned;
        if (!owned) {
            this.state.encryption_type = resource.encryptionConfiguration?.encryptionType;
            this.state.kms_key = resource.encryptionConfiguration?.kmsKey;
            cli.output(`repository ${d.repository_name} exists and was not made by this entity; using it as it is, and leaving it in place on delete`);
            return;
        }
        this.state.encryption_type = encryption.encryptionType;
        this.state.kms_key = encryption.kmsKey;
        if (!adopted) cli.output(`created repository ${resource.repositoryUri}`);
        this.converge(resource, !adopted);
    }

    override update(): void {
        const d = this.definition;
        if (!this.state.repository_arn) {
            this.create();
            return;
        }
        if (this.state.repository_name && d.repository_name !== this.state.repository_name) {
            throw new Error(`repository_name can't change (the repository is ${this.state.repository_name}); delete this entity and create it again for ${d.repository_name}`);
        }
        const live = this.describe(this.state.repository_name ?? d.repository_name);
        if (!live) {
            cli.output(`repository ${d.repository_name} is gone; creating it again`);
            this.state.repository_arn = undefined;
            this.create();
            return;
        }
        this.note(live);
        if (this.state.existing) {
            cli.output(`repository ${d.repository_name} was not made by this entity; leaving it as it is`);
            return;
        }
        this.validate();
        const want = this.encryption();
        if (want.encryptionType !== this.state.encryption_type || (want.kmsKey ?? "") !== (this.state.kms_key ?? "")) {
            const was = `${this.state.encryption_type ?? "AES256"}${this.state.kms_key ? ` with key ${this.state.kms_key}` : ""}`;
            throw new Error(`encryption_type and kms_key can't change once a repository exists (${d.repository_name} is encrypted with ${was}); delete this entity and create it again to change them`);
        }
        this.converge(live, false);
    }

    override delete(): void {
        this.dropDockerPassword();
        const name = this.state.repository_name;
        if (!name || !this.state.repository_arn) {
            cli.output("repository was never created; nothing to delete");
            return;
        }
        if (this.state.existing) {
            cli.output(`repository ${name} was not made by this entity; leaving it in place`);
            return;
        }
        try {
            this.send("DeleteRepository", { repositoryName: name, force: !!this.definition.force_delete }, true);
            cli.output(`deleted repository ${name}`);
        } catch (err) {
            const t = awsErrorType(err);
            if (t === "RepositoryNotFoundException") {
                cli.output(`repository ${name} is gone already`);
                return;
            }
            if (t === "RepositoryNotEmptyException") {
                throw new Error(`repository ${name} still holds images; delete them first, or set force_delete: true to delete them with the repository`);
            }
            throw err;
        }
    }

    override checkReadiness(): boolean {
        if (!this.state.repository_arn) return false;
        return this.describe(this.state.repository_name ?? this.definition.repository_name) !== null;
    }

    /**
     * Writes a password for pushing to and pulling from the repository's
     * registry to a Monk secret (args.secret, or docker_password_secret),
     * so Docker can log in with nothing but Monk:
     *   monk secrets get --global <secret> | docker login --username AWS --password-stdin <registry>
     * The password is never printed or put in state. ECR passwords last 12
     * hours; run the action again for a new one.
     */
    @action("docker-login")
    dockerLogin(args?: Args): void {
        const name = (args?.secret as string | undefined) || this.definition.docker_password_secret;
        if (!name) throw new Error("say which Monk secret to write the password to: docker_password_secret, or the secret argument");
        if (!this.state.repository_uri) throw new Error("the repository is not created yet");
        const out = this.send("GetAuthorizationToken", {}, true);
        const data = out?.authorizationData?.[0];
        if (!data?.authorizationToken) throw new Error("ECR returned no authorization token");
        const decoded = base64Decode(String(data.authorizationToken));
        const colon = decoded.indexOf(":");
        if (colon < 0) throw new Error("ECR returned an authorization token that is not user:password");
        if (this.state.docker_password_secret && this.state.docker_password_secret !== name) this.dropDockerPassword();
        secret.set(name, decoded.slice(colon + 1));
        const registry = this.state.repository_uri.split("/")[0];
        this.state.docker_password_secret = name;
        this.state.docker_password_expires_at = data.expiresAt ? new Date(Number(data.expiresAt) * 1000).toISOString() : undefined;
        cli.output(`wrote a password for ${registry} to secret ${name}, valid until ${this.state.docker_password_expires_at ?? "ECR's 12-hour limit"}`);
        cli.output(`log in with: docker login --username ${decoded.slice(0, colon)} --password-stdin ${registry}`);
    }

    /** Removes the password secret docker-login wrote. */
    private dropDockerPassword(): void {
        const name = this.state.docker_password_secret;
        if (!name) return;
        try {
            secret.remove(name);
        } catch (_e) {
            // Removed already.
        }
        this.state.docker_password_secret = undefined;
        this.state.docker_password_expires_at = undefined;
    }

    @action("list-images")
    listImagesAction(_args?: Args): void {
        if (!this.state.repository_arn) {
            cli.output("repository not created yet");
            return;
        }
        const images = this.images();
        this.state.image_count = images.length;
        let bytes = 0;
        for (const i of images) bytes += i.imageSizeInBytes ?? 0;
        cli.output(`${images.length} image(s) in ${this.state.repository_uri}, ${(bytes / (1024 * 1024)).toFixed(1)} MB`);
        images.sort((a, b) => String(b.imagePushedAt ?? "").localeCompare(String(a.imagePushedAt ?? "")));
        for (const i of images) {
            const tags = (i.imageTags ?? []).join(",") || "<untagged>";
            const size = `${((i.imageSizeInBytes ?? 0) / (1024 * 1024)).toFixed(1)} MB`;
            cli.output(`  ${tags}  ${i.imageDigest}  ${size}  pushed ${pushedAt(i.imagePushedAt)}`);
        }
    }

    @action("get-cost-estimate")
    getCostEstimate(_args?: Args): void {
        const d = this.definition;
        const images = this.state.repository_arn ? this.images() : [];
        this.state.image_count = images.length;
        let bytes = 0;
        for (const i of images) bytes += i.imageSizeInBytes ?? 0;
        const gb = bytes / GB;
        const price = storagePrice(d.region);
        const cost = gb * price.perGBMonth;
        cli.output("Amazon ECR repository cost estimate");
        cli.output(`  Repository: ${d.repository_name} (${d.region})${this.state.existing ? " - not made by this entity" : ""}`);
        cli.output(`  Images:     ${images.length}, ${gb.toFixed(3)} GB`);
        cli.output(`  Storage:    $${price.perGBMonth.toFixed(4)} per GB-month (${price.source})`);
        cli.output(`  Total:      $${cost.toFixed(2)} per month`);
        cli.output("Notes: image sizes are compressed sizes as ECR reports them; layers images share are counted once per image, so this can be more than ECR bills. Data transfer out of the region is not included; pulls from AWS services in the same region are free.");
    }

    @action("costs")
    costs(_args?: Args): void {
        let amount = 0;
        let error: string | undefined;
        if (this.state.repository_arn && !this.state.existing) {
            try {
                const images = this.images();
                this.state.image_count = images.length;
                let bytes = 0;
                for (const i of images) bytes += i.imageSizeInBytes ?? 0;
                amount = (bytes / GB) * storagePrice(this.definition.region).perGBMonth;
            } catch (err) {
                error = err instanceof Error ? err.message : String(err);
            }
        }
        const month: Record<string, string> = { amount: amount.toFixed(2), currency: "USD" };
        if (error) month.error = error;
        cli.output(JSON.stringify({ type: "aws-ecr-repository", costs: { month } }));
    }

    /** Brings the repository to the definition: mutability, scanning, lifecycle and repository policies, tags. */
    private converge(live: any, fresh: boolean): void {
        const d = this.definition;
        const name = live.repositoryName;

        const mutability = d.image_tag_mutability ?? "MUTABLE";
        if (live.imageTagMutability !== mutability) {
            this.send("PutImageTagMutability", { repositoryName: name, imageTagMutability: mutability }, true);
            cli.output(`set image tag mutability of ${name} to ${mutability}`);
        }
        const scan = !!d.scan_on_push;
        if ((live.imageScanningConfiguration?.scanOnPush ?? false) !== scan) {
            this.send("PutImageScanningConfiguration", { repositoryName: name, imageScanningConfiguration: { scanOnPush: scan } }, true);
            cli.output(`turned scan on push ${scan ? "on" : "off"} for ${name}`);
        }

        this.convergePolicy(name, fresh, "lifecycle policy", lifecycleJson(d.lifecycle_policy), {
            get: () => this.send("GetLifecyclePolicy", { repositoryName: name }, true).lifecyclePolicyText,
            put: (text) => this.send("PutLifecyclePolicy", { repositoryName: name, lifecyclePolicyText: text }, true),
            del: () => this.send("DeleteLifecyclePolicy", { repositoryName: name }, true),
            missing: "LifecyclePolicyNotFoundException",
        });
        this.convergePolicy(name, fresh, "repository policy", policyJson(d.repository_policy), {
            get: () => this.send("GetRepositoryPolicy", { repositoryName: name }, true).policyText,
            put: (text) => this.send("SetRepositoryPolicy", { repositoryName: name, policyText: text }, true),
            del: () => this.send("DeleteRepositoryPolicy", { repositoryName: name }, true),
            missing: "RepositoryPolicyNotFoundException",
        });

        if (!fresh) this.syncTags(live.repositoryArn);
    }

    /** Puts, replaces or deletes one of the repository's policies to match want (undefined: none). */
    private convergePolicy(name: string, fresh: boolean, what: string, want: string | undefined, ops: {
        get: () => string | undefined;
        put: (text: string) => void;
        del: () => void;
        missing: string;
    }): void {
        let have: string | undefined;
        if (!fresh) {
            try {
                have = ops.get();
            } catch (err) {
                if (awsErrorType(err) !== ops.missing) throw err;
            }
        }
        if (want !== undefined) {
            if (have === undefined || canonicalJson(have) !== canonicalJson(want)) {
                ops.put(want);
                cli.output(`${have === undefined ? "set" : "replaced"} the ${what} of ${name}`);
            }
        } else if (have !== undefined) {
            try {
                ops.del();
            } catch (err) {
                if (awsErrorType(err) !== ops.missing) throw err;
            }
            cli.output(`removed the ${what} of ${name}`);
        }
    }

    /** Brings the repository's tags to the definition's, keeping the owner tag. */
    private syncTags(arn: string): void {
        const want: Record<string, string> = { ...flatStrings(this.definition.tags), [OWNER_TAG]: this.path };
        const have = this.tags(arn);
        const remove = Object.keys(have).filter((k) => !(k in want));
        const set = Object.keys(want).filter((k) => have[k] !== want[k]);
        if (remove.length > 0) this.send("UntagResource", { resourceArn: arn, tagKeys: remove }, true);
        if (set.length > 0) {
            const tags: Record<string, string> = {};
            for (const k of set) tags[k] = want[k];
            this.send("TagResource", { resourceArn: arn, tags: tagList(tags) }, true);
        }
        if (remove.length > 0 || set.length > 0) cli.output(`updated tags of ${this.state.repository_name}`);
    }

    /** The repository's tags. */
    private tags(arn: string): Record<string, string> {
        return tagMap(this.send("ListTagsForResource", { resourceArn: arn }, true).tags);
    }

    /** The repository, or null when there is none of that name. */
    private describe(name: string): any | null {
        try {
            const res = this.send("DescribeRepositories", { repositoryNames: [name] }, true);
            return (res.repositories ?? [])[0] ?? null;
        } catch (err) {
            if (awsErrorType(err) === "RepositoryNotFoundException") return null;
            throw err;
        }
    }

    /** Every image in the repository (DescribeImages, page by page). */
    private images(): any[] {
        const out: any[] = [];
        let token: string | undefined;
        for (let page = 0; page < 100; page++) {
            const body: any = { repositoryName: this.state.repository_name, maxResults: 1000 };
            if (token) body.nextToken = token;
            const res = this.send("DescribeImages", body, true);
            out.push(...(res.imageDetails ?? []));
            token = res.nextToken;
            if (!token) break;
        }
        return out;
    }

    /** Keeps what the repository is in state. */
    private note(repo: any): void {
        this.state.repository_name = repo.repositoryName;
        this.state.repository_uri = repo.repositoryUri;
        this.state.repository_arn = repo.repositoryArn;
        this.state.registry_id = repo.registryId;
    }

    /** The encryption to create with. */
    private encryption(): { encryptionType: string; kmsKey?: string } {
        const d = this.definition;
        const t = d.encryption_type ?? "AES256";
        return d.kms_key ? { encryptionType: t, kmsKey: d.kms_key } : { encryptionType: t };
    }

    private validate(): void {
        const d = this.definition;
        if (!d.repository_name || d.repository_name.length < 2 || d.repository_name.length > 256 || !NAME_PATTERN.test(d.repository_name)) {
            throw new Error(`repository_name ${JSON.stringify(d.repository_name ?? "")} is not one ECR takes: 2 to 256 lowercase letters, digits and . _ - /, starting and ending with a letter or digit`);
        }
        if (d.image_tag_mutability !== undefined && d.image_tag_mutability !== "MUTABLE" && d.image_tag_mutability !== "IMMUTABLE") {
            throw new Error(`image_tag_mutability must be MUTABLE or IMMUTABLE, not ${d.image_tag_mutability}`);
        }
        if (d.encryption_type !== undefined && d.encryption_type !== "AES256" && d.encryption_type !== "KMS") {
            throw new Error(`encryption_type must be AES256 or KMS, not ${d.encryption_type}`);
        }
        if (d.kms_key && d.encryption_type !== "KMS") {
            throw new Error("kms_key needs encryption_type: KMS");
        }
    }
}

/** When an image was pushed, from ECR's epoch seconds. */
function pushedAt(t: unknown): string {
    if (typeof t === "number") return new Date(t * 1000).toISOString();
    return t ? String(t) : "?";
}

/** Whether a definition value says "none". */
function absent(v: unknown): boolean {
    return v === undefined || v === null || v === "";
}

/**
 * The JSON of a lifecycle policy given as a string or as YAML. Numbers given
 * as strings (rulePriority, countNumber) are made numbers, as ECR wants.
 */
export function lifecycleJson(doc: unknown): string | undefined {
    if (absent(doc)) return undefined;
    if (typeof doc === "string") return doc;
    const copy = JSON.parse(JSON.stringify(doc));
    for (const rule of Array.isArray(copy?.rules) ? copy.rules : []) {
        if (typeof rule?.rulePriority === "string" && /^\d+$/.test(rule.rulePriority)) rule.rulePriority = Number(rule.rulePriority);
        const sel = rule?.selection;
        if (sel && typeof sel.countNumber === "string" && /^\d+$/.test(sel.countNumber)) sel.countNumber = Number(sel.countNumber);
    }
    return JSON.stringify(copy);
}

/** Condition values as given: keys with slashes (aws:PrincipalTag/team) joined up again. */
function flatCondition(m: Record<string, any>, prefix = ""): Record<string, any> {
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(m ?? {})) {
        const key = prefix ? `${prefix}/${k}` : k;
        if (v !== null && typeof v === "object" && !Array.isArray(v)) Object.assign(out, flatCondition(v, key));
        else out[key] = v;
    }
    return out;
}

/**
 * The JSON of a repository policy given as a string or as YAML. Monk splits
 * map keys with slashes into nested maps; in a policy that can only happen
 * to condition keys, which are joined up again.
 */
export function policyJson(doc: unknown): string | undefined {
    if (absent(doc)) return undefined;
    if (typeof doc === "string") return doc;
    const copy = JSON.parse(JSON.stringify(doc));
    const statements = Array.isArray(copy.Statement) ? copy.Statement : (copy.Statement ? [copy.Statement] : []);
    for (const s of statements) {
        if (s && typeof s.Condition === "object" && s.Condition !== null) {
            for (const op of Object.keys(s.Condition)) {
                const c = s.Condition[op];
                if (c && typeof c === "object" && !Array.isArray(c)) s.Condition[op] = flatCondition(c);
            }
        }
    }
    return JSON.stringify(copy);
}

/** JSON with object keys sorted, for telling whether two documents say the same. */
export function canonicalJson(text: string): string {
    let v: unknown;
    try {
        v = JSON.parse(text);
    } catch (_e) {
        return text;
    }
    const sort = (x: any): any => {
        if (Array.isArray(x)) return x.map(sort);
        if (x && typeof x === "object") {
            const out: any = {};
            for (const k of Object.keys(x).sort()) out[k] = sort(x[k]);
            return out;
        }
        return x;
    };
    return JSON.stringify(sort(v));
}

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/** Decodes base64 to a string of byte values; the runtimes' atob differ. */
export function base64Decode(input: string): string {
    const clean = input.replace(/[^A-Za-z0-9+/]/g, "");
    let out = "";
    let bits = 0;
    let value = 0;
    for (let i = 0; i < clean.length; i++) {
        value = (value << 6) | B64.indexOf(clean.charAt(i));
        bits += 6;
        if (bits >= 8) {
            bits -= 8;
            out += String.fromCharCode((value >> bits) & 0xff);
        }
    }
    return out;
}
