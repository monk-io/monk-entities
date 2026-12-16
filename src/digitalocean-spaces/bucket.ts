import { DOSpacesS3Entity, DOSpacesS3DefinitionBase, DOSpacesS3StateBase } from "./do-s3-base.ts";
import cli from "cli";
import { action, Args } from "monkec/base";
import { ensureOwned, leaveAdopted } from "monkec/resilience";
import { createOnce, findPending, clearPending, CreateOnce, Created, FindCreated, PendingCreate } from "monkec/digitalocean";

// ownership: state-only, Spaces answers 501 Not Implemented to bucket
// tagging (PutBucketTagging, seen in the recorded lifecycle), and a Space
// has no other field to carry an owner marker; a Space found before the
// create is someone else's.

/**
 * Definition interface for DigitalOcean Spaces Bucket entity.
 * Configures bucket properties including versioning, access control, CORS, and lifecycle rules.
 * @interface SpacesBucketDefinition
 */
export interface SpacesBucketDefinition extends DOSpacesS3DefinitionBase {
    /** @description Space (bucket) name */
    bucket_name: string;
    /**
     * @description Use a Space someone else made, as it is: none of the
     * definition's settings are applied to it, and it is left in place on
     * delete. Without it, a Space with bucket_name that this entity didn't
     * make is refused
     */
    adopt?: boolean;
    /** @description Enable or disable bucket versioning (default: false) */
    versioning?: boolean;
    /**
     * @description Delete the Space's objects (all versions, and unfinished
     * multipart uploads) when the entity is deleted. Without it, deleting a
     * Space that isn't empty fails. Default: false
     */
    empty_on_delete?: boolean;
    /**
     * @description Not applied: DigitalOcean Spaces has no Public Access
     * Block. Setting it true only logs a warning; make objects public with
     * their ACL instead
     */
    public_read_access?: boolean;
    /** @description Not applied, like public_read_access; setting it true only logs a warning */
    public_write_access?: boolean;
    /** @description CORS configuration for the bucket */
    cors_configuration?: {
        cors_rules: Array<{
            allowed_headers?: string[];
            allowed_methods: string[];
            allowed_origins: string[];
            expose_headers?: string[];
            max_age_seconds?: number;
        }>;
    };
    /** @description Lifecycle rules (S3-compatible). Note: lifecycle entity removed; configure via bucket */
    lifecycle_configuration?: {
        rules: Array<{
            id: string;
            status: "Enabled" | "Disabled";
            filter?: { prefix?: string; tags?: Record<string, string>; };
            expiration?: { days?: number; date?: string; };
            transitions?: Array<{ days?: number; date?: string; storage_class: string; }>;
        }>;
    };
    /** @description Resource tags for the bucket */
    tags?: Record<string, string>;
}

/**
 * State interface for DigitalOcean Spaces Bucket entity.
 * Contains runtime information about the created bucket.
 * @interface SpacesBucketState
 */
export interface SpacesBucketState extends DOSpacesS3StateBase, PendingCreate {
    /** @description Bucket name */
    bucket_name?: string;
    /** @description DigitalOcean region where the bucket resides */
    region?: string;
    /**
     * @description Whether the entity created the bucket (false: it existed
     * before, and is left in place on delete; unset with a bucket_name: state
     * from an older version, which doesn't say, so delete neither empties it
     * nor deletes it while it has anything in it)
     */
    created?: boolean;
}

/**
 * What deleting a Space does, by what state says of it: leave it (it existed
 * before), empty it first (empty_on_delete, and this entity made it), or
 * only delete it, refusing to empty it when state is from an older version
 * (created unset: that version didn't record whether it made the Space or
 * adopted it), so a Space with anything in it is then not deleted.
 */
export function deletePlan(created: boolean | null | undefined, emptyOnDelete: boolean | undefined): "leave" | "empty" | "legacy" | "delete" {
    if (created === false) return "leave";
    if (created == null) return "legacy";
    return emptyOnDelete ? "empty" : "delete";
}

/**
 * Whether state is of a Space someone else made, adopted: one this version
 * recorded as not created. State from an older version has no created (and
 * `existing` set whether it made the Space or found it); it is this
 * entity's, as that version treated it (see deletePlan).
 */
export function isAdopted(state: { created?: boolean | null }): boolean {
    return state.created === false;
}

/**
 * createOnce under the adoption rule (ensureOwned): a resource found before
 * any create is sent is someone else's, refused unless rule.adopt (or
 * rule.ownedBefore); a create whose answer was lost is the entity's own,
 * found by createOnce (also across steps, while state.create_sent is set).
 */
export function createOwned<T>(
    state: PendingCreate,
    spec: CreateOnce<T>,
    rule: { owner: string; adopt?: boolean; ownedBefore?: boolean },
): { made: Created<T>; existing: boolean } {
    // The result's type is written out here: monkec refuses generic
    // interfaces and type aliases in an entity's file. existing: someone
    // else's resource, adopted (adopt: true), never changed or deleted.
    const create = () => createOnce(state, { ...spec, adopt: false });
    if (state.create_sent != null) return { made: create(), existing: false };
    const { resource, existing } = ensureOwned<Created<T>>({
        find: (): Created<T> | undefined => {
            const r = spec.find();
            const first: T | undefined | null = Array.isArray(r) ? r[0] : r;
            return first === undefined || first === null ? undefined : { resource: first as T, adopted: false, pending: false };
        },
        create,
        owner: rule.owner,
        adopt: rule.adopt,
        ownedBefore: rule.ownedBefore,
        what: spec.what,
    });
    return { made: resource, existing };
}

/**
 * @description DigitalOcean Spaces Bucket entity.
 * Creates and manages DigitalOcean Spaces buckets for S3-compatible object storage.
 * 
 * ## Secrets
 * - Reads: the Spaces access key ID and secret key, from the secrets named by
 *   `access_key_secret_ref` and `secret_key_secret_ref` (by default
 *   `do-spaces-access-key` and `do-spaces-secret-key`, which
 *   digitalocean-spaces/spaces-keys writes); list them in permitted-secrets
 * - Writes: none
 *
 * ## A Space that existed before
 * A Space with `bucket_name` that this entity didn't make is refused,
 * unless the definition sets `adopt: true`. Then it is adopted
 * (`state.existing` true, `state.created` false): none of the definition's
 * settings (versioning, CORS, lifecycle, tags) are applied to it, it is left
 * in place on delete, and it costs nothing. Spaces can't carry an owner
 * marker (bucket tagging answers 501), so only state tells this entity's
 * Space from someone else's. State from an older version (no `created`) is
 * this entity's, as that version treated it: its settings are applied, and
 * delete deletes it only while it is empty.
 *
 * ## A create whose answer is lost
 * S3 gives a Space no creation time, so a Space found while a create of it
 * is pending (state.create_sent) is taken to be that create's: the readiness
 * check and the next update look for it, and never take it for one that
 * existed before.
 * 
 * ## State Fields for Composition
 * - `state.bucket_name` - Bucket name for SDK/API operations
 * - `state.region` - DigitalOcean region where the bucket resides
 * - `state.endpoint` - S3-compatible endpoint URL
 * 
 * ## Composing with Other Entities
 * Works with `digitalocean-spaces/spaces-keys` to create access credentials for bucket operations.
 */
export class SpacesBucket extends DOSpacesS3Entity<SpacesBucketDefinition, SpacesBucketState> {

    protected getBucketName(): string {
        return this.definition.bucket_name;
    }

    /**
     * A Space stays in the region it was made in: requests go there (a
     * request to another region answers 404, and a delete would take that
     * for a Space already gone).
     */
    protected override before(): void {
        super.before();
        if (this.state.bucket_name && this.state.region) this.region = this.state.region;
    }

    /**
     * How a create is found: by HEAD (a failed HEAD throws, and is never
     * taken as "absent"). A Space has no creation time in S3, so one found
     * while a create of it is pending is that create's.
     */
    private lookup(bucketName: string): FindCreated<{ name: string }> {
        return {
            find: () => this.headBucket(bucketName).statusCode === 200 ? { name: bucketName } : undefined,
            owned: () => true,
        };
    }

    /** Records a Space: this entity's, or (existing) one someone else made, adopted. */
    private record(bucketName: string, existing: boolean): void {
        this.state.existing = existing || undefined;
        this.state.created = !existing;
        this.state.bucket_name = bucketName;
        this.state.region = this.region;
        this.state.endpoint = `${this.region}.digitaloceanspaces.com`;
    }

    /**
     * Updates aren't skipped while a create whose answer was lost is
     * pending: the update is what looks for it (and sends it again).
     */
    protected override isIdempotentUpdateEnabled(): boolean {
        return this.state.create_sent == null;
    }

    override create(): void {
        const bucketName = this.getBucketName();
        // A failed check fails the create: taking a Space that is there for
        // one this entity makes would delete it, and its objects, on delete.
        // A refusal (a 4xx, such as 409 for a name that is taken) made
        // nothing; a create whose answer is lost is looked for.
        // A Space that is there and isn't this entity's is refused unless
        // the definition adopts it.
        const { made, existing } = createOwned(this.state, {
            what: `Space '${bucketName}'`,
            ...this.lookup(bucketName),
            post: () => {
                this.createBucket(bucketName);
                return { name: bucketName };
            },
        }, {
            owner: this.path,
            adopt: this.definition.adopt,
            ownedBefore: !!this.state.bucket_name && this.state.created !== false,
        });
        if (made.pending) return;
        this.record(bucketName, existing);
        if (existing) {
            cli.output(`Space '${bucketName}' is adopted; it will be left in place on delete`);
            this.skipSettings(bucketName);
            return;
        }
        cli.output(`Created Space '${bucketName}' in region ${this.region}`);
        this.configureBucket();
    }

    /** Whether the Space was adopted (state from older versions, without created, is this entity's). */
    private adopted(): boolean {
        return isAdopted(this.state);
    }

    override update(): void {
        const bucketName = this.getBucketName();
        if (leaveAdopted(this.adopted(), `Space '${this.state.bucket_name}'`, "update")) {
            this.skipSettings(this.state.bucket_name!);
            return;
        }
        if (this.state.create_sent != null || !this.state.bucket_name) {
            this.create();
            return;
        }
        if (this.state.bucket_name !== bucketName) {
            // Settings would go to a Space this entity didn't make, and the
            // old one would be left behind.
            throw new Error(`A Space can't be renamed (${this.state.bucket_name} to ${bucketName}); ` +
                `delete this entity and make a new one`);
        }
        if (this.state.region && this.state.region !== this.definition.region) {
            throw new Error(`A Space can't be moved (${this.state.region} to ${this.definition.region}); ` +
                `delete this entity and make a new one`);
        }
        if (!this.state.endpoint) {
            this.state.endpoint = `${this.region}.digitaloceanspaces.com`;
        }
        this.configureBucket();
    }

    /** Says that a Space this entity didn't make keeps its own settings. */
    private skipSettings(bucketName: string): void {
        cli.output(`Settings (versioning, CORS, lifecycle, tags) are not applied to Space '${bucketName}': it existed before this entity`);
    }

    override delete(): void {
        // A Space that existed before the entity (adopted) is left as it is.
        if (leaveAdopted(this.adopted(), `Space '${this.state.bucket_name}'`, "delete")) {
            this.clear();
            return;
        }
        if (this.state.create_sent != null) {
            // A Space a create whose answer was lost made, looked for a while.
            const found = findPending(this.state, this.lookup(this.getBucketName()), { looks: 9, delayMs: 10000 });
            if (found.length > 0 && !this.state.bucket_name) this.record(found[0].name, false);
            clearPending(this.state);
        }
        const bucketName = this.state.bucket_name;
        if (!bucketName) {
            cli.output("No Space to delete");
            return;
        }
        const plan = deletePlan(this.state.created, this.definition.empty_on_delete);
        if (plan === "leave") {
            cli.output(`Leaving Space '${bucketName}' in place: it existed before`);
            this.clear();
            return;
        }
        // State from an older version has no created, and may be of a Space
        // that version adopted: it is deleted only if it is empty.
        const legacy = plan === "legacy";
        const why = `its state is from an older version of this entity, which didn't record whether it made the Space or found it`;
        if (legacy && this.definition.empty_on_delete) {
            cli.output(`Not emptying Space '${bucketName}': ${why}. If it is this entity's, run the empty-bucket action, then delete again`);
        } else if (plan === "empty" && this.headBucket(bucketName).statusCode === 200) {
            const emptied = this.emptyAll(bucketName);
            cli.output(`Emptied Space '${bucketName}': ${emptied.versions} object versions, ${emptied.uploads} unfinished uploads`);
        }
        try {
            this.deleteBucket(bucketName);
        } catch (e) {
            if (legacy && (e as any)?.notEmpty) {
                throw new Error(`Space '${bucketName}' is not empty, and is not deleted: ${why}, so its objects are not deleted with it. ` +
                    `If it is this entity's, run the empty-bucket action first`);
            }
            throw e;
        }
        this.clear();
        cli.output(`Deleted Space '${bucketName}'`);
    }

    private clear(): void {
        this.state.bucket_name = undefined;
        this.state.region = undefined;
        this.state.endpoint = undefined;
        this.state.existing = undefined;
        this.state.created = undefined;
        clearPending(this.state);
    }

    override checkReadiness(): boolean {
        if (this.state.create_sent != null) {
            // Only looks: a create is sent again only by an update.
            let found: Array<{ name: string }>;
            try {
                found = findPending(this.state, this.lookup(this.getBucketName()));
            } catch (_e) {
                return false;
            }
            if (found.length === 0) {
                cli.output(`Space '${this.getBucketName()}' isn't there yet; an update creates it again if it never is`);
                return false;
            }
            this.record(found[0].name, false);
            clearPending(this.state);
            cli.output(`Found Space '${found[0].name}', which a create whose answer was lost made`);
            // The settings the create would have applied; each failure is a warning.
            this.configureBucket();
            return true;
        }
        if (!this.getBucketName()) return false;
        try {
            return this.bucketExists(this.getBucketName());
        } catch (_e) {
            return false;
        }
    }

    checkLiveness(): boolean { return this.checkReadiness(); }

    private configureBucket(): void {
        const bucketName = this.getBucketName();

        // Versioning
        if (this.definition.versioning !== undefined) {
            try { this.setBucketVersioning(bucketName, !!this.definition.versioning); }
            catch (e) { cli.output(`Warning: failed to set versioning: ${(e as Error).message}`); }
        }

        // Public access: not on DigitalOcean; warns when it is asked for.
        this.warnPublicAccess(!!this.definition.public_read_access, !!this.definition.public_write_access);

        // CORS
        if (this.definition.cors_configuration?.cors_rules) {
            try { this.setBucketCors(bucketName, [...this.definition.cors_configuration.cors_rules]); }
            catch (e) { cli.output(`Warning: failed to set CORS: ${(e as Error).message}`); }
        }

        // Lifecycle
        if (this.definition.lifecycle_configuration?.rules) {
            try { this.setBucketLifecycle(bucketName, [...this.definition.lifecycle_configuration.rules]); }
            catch (e) { cli.output(`Warning: failed to set lifecycle: ${(e as Error).message}`); }
        }

        // Tags
        if (this.definition.tags) {
            try { this.setBucketTags(bucketName, this.definition.tags); }
            catch (e) { cli.output(`Warning: failed to set tags: ${(e as Error).message}`); }
        }
    }

    // =========================================================================
    // Cost Estimation
    // =========================================================================

    /**
     * DigitalOcean Spaces has fixed, published pricing with no dynamic pricing API.
     * This is a known limitation: DigitalOcean does not expose Spaces pricing
     * through an API endpoint, so these values are sourced from the official
     * pricing page (https://www.digitalocean.com/pricing/spaces).
     *
     * Pricing is per-account (not per-bucket), so per-bucket reporting is
     * inherently approximate when multiple buckets exist.
     *
     * - $5/month base: includes 250 GB storage + 1 TB outbound transfer
     * - $0.02/GB for additional storage beyond 250 GB
     * - $0.01/GB for additional outbound transfer beyond 1 TB
     */
    private getSpacesPricing(): {
        baseMonthly: number;
        includedStorageGb: number;
        includedTransferGb: number;
        additionalStoragePerGb: number;
        additionalTransferPerGb: number;
        source: string;
    } {
        return {
            baseMonthly: 5.00,
            includedStorageGb: 250,
            includedTransferGb: 1024, // 1 TB
            additionalStoragePerGb: 0.02,
            additionalTransferPerGb: 0.01,
            source: 'DigitalOcean Spaces fixed pricing'
        };
    }

    /**
     * Get current bucket storage usage
     */
    private getBucketStorageUsage(): { totalSizeBytes: number; objectCount: number } {
        try {
            return this.sumObjects();
        } catch {
            return { totalSizeBytes: 0, objectCount: 0 };
        }
    }

    /** The number and total size of the Space's objects, over every page of the listing; throws if listing fails. */
    private sumObjects(): { totalSizeBytes: number; objectCount: number } {
        const bucketName = this.getBucketName();
        let totalSize = 0;
        let totalObjects = 0;
        let continuationToken: string | undefined;
        do {
            let listUrl = this.getBucketUrl(bucketName, '?list-type=2&max-keys=1000');
            if (continuationToken) listUrl += `&continuation-token=${encodeURIComponent(continuationToken)}`;
            const listResponse = this.listBucketObjects(listUrl);
            const objectInfo = this.parseObjectInfoFromResponse(listResponse.body);
            totalObjects += objectInfo.length;
            totalSize += objectInfo.reduce((sum, obj) => sum + parseInt(obj.size, 10), 0);
            const nextTokenMatch = listResponse.body.match(/<NextContinuationToken>(.*?)<\/NextContinuationToken>/);
            continuationToken = nextTokenMatch ? nextTokenMatch[1] : undefined;
        } while (continuationToken);
        return { totalSizeBytes: totalSize, objectCount: totalObjects };
    }

    /**
     * Get detailed cost estimate for the Spaces bucket
     */
    @action()
    getCostEstimate(_args?: Args): void {
        const bucketName = this.getBucketName();
        if (this.adopted()) {
            cli.output(`Space ${bucketName} was adopted (adopt: true): it is someone else's, and costs this entity nothing`);
            return;
        }

        cli.output(`\nCost Estimate for DigitalOcean Spaces: ${bucketName}`);
        cli.output(`${'='.repeat(60)}`);

        cli.output(`\nBucket Configuration:`);
        cli.output(`   Bucket Name: ${bucketName}`);
        cli.output(`   Region: ${this.region}`);
        cli.output(`   Versioning: ${this.definition.versioning || false}`);

        const pricing = this.getSpacesPricing();

        cli.output(`\nPricing (${pricing.source}):`);
        cli.output(`   Base: $${pricing.baseMonthly.toFixed(2)}/month`);
        cli.output(`   Included Storage: ${pricing.includedStorageGb} GB`);
        cli.output(`   Included Transfer: ${pricing.includedTransferGb} GB (1 TB)`);
        cli.output(`   Additional Storage: $${pricing.additionalStoragePerGb.toFixed(2)}/GB`);
        cli.output(`   Additional Transfer: $${pricing.additionalTransferPerGb.toFixed(2)}/GB`);

        // Get actual storage usage
        const usage = this.getBucketStorageUsage();
        const storageSizeGb = usage.totalSizeBytes / (1024 * 1024 * 1024);

        cli.output(`\nCurrent Usage:`);
        cli.output(`   Objects: ${usage.objectCount}`);
        cli.output(`   Storage: ${storageSizeGb.toFixed(4)} GB (${usage.totalSizeBytes.toLocaleString()} bytes)`);

        // Calculate cost
        let totalMonthlyCost = pricing.baseMonthly;
        const additionalStorageGb = Math.max(0, storageSizeGb - pricing.includedStorageGb);
        if (additionalStorageGb > 0) {
            const additionalStorageCost = additionalStorageGb * pricing.additionalStoragePerGb;
            totalMonthlyCost += additionalStorageCost;
            cli.output(`   Additional Storage: ${additionalStorageGb.toFixed(2)} GB ($${additionalStorageCost.toFixed(2)})`);
        }

        cli.output(`\nCost Breakdown (Monthly):`);
        cli.output(`   Base Plan: $${pricing.baseMonthly.toFixed(2)}`);
        if (additionalStorageGb > 0) {
            cli.output(`   Additional Storage: $${(additionalStorageGb * pricing.additionalStoragePerGb).toFixed(2)}`);
        }
        cli.output(`   Transfer: Usage-based (not estimated)`);

        cli.output(`\n${'='.repeat(60)}`);
        cli.output(`ESTIMATED MONTHLY COST: $${totalMonthlyCost.toFixed(2)}`);
        cli.output(`${'='.repeat(60)}`);

        cli.output(`\nNotes:`);
        cli.output(`   - Base plan includes 250 GB storage and 1 TB outbound transfer`);
        cli.output(`   - Inbound transfer is always free`);
        cli.output(`   - CDN transfer is included in the outbound transfer allowance`);
        cli.output(`   - Spaces pricing is per-account, not per-bucket`);
    }

    /**
     * Returns cost information in standardized format for Monk's billing system.
     *
     * Spaces pricing is per-account ($5/month base), not per-bucket.  To avoid
     * N× overbilling when multiple buckets exist, each bucket only reports its
     * own additional-storage overage.  The per-account base cost is reported
     * separately so the billing system can de-duplicate it.
     */
    @action()
    costs(): void {
        if (this.adopted()) {
            // Someone else's Space: it is billed to them, not to this entity.
            cli.output(JSON.stringify({
                type: "digitalocean-spaces-bucket",
                costs: { month: { amount: "0.00", currency: "USD", account_base_monthly: "0.00", note: "Adopted Space: not this entity's" } },
            }));
            return;
        }
        try {
            const pricing = this.getSpacesPricing();
            const usage = this.getBucketStorageUsage();
            const storageSizeGb = usage.totalSizeBytes / (1024 * 1024 * 1024);

            // Only report this bucket's overage — the $5 base is per-account,
            // not per-bucket, and is surfaced via account_base_monthly so the
            // billing system can de-duplicate across buckets.
            const additionalStorageGb = Math.max(0, storageSizeGb - pricing.includedStorageGb);
            const overageCost = additionalStorageGb > 0
                ? additionalStorageGb * pricing.additionalStoragePerGb
                : 0;

            const result = {
                type: "digitalocean-spaces-bucket",
                costs: {
                    month: {
                        amount: overageCost.toFixed(2),
                        currency: "USD",
                        account_base_monthly: pricing.baseMonthly.toFixed(2),
                        note: "Base cost is per-account; only storage overage is per-bucket"
                    }
                }
            };
            cli.output(JSON.stringify(result));
        } catch (error) {
            const result = {
                type: "digitalocean-spaces-bucket",
                costs: {
                    month: {
                        amount: "0",
                        currency: "USD",
                        error: (error as Error).message
                    }
                }
            };
            cli.output(JSON.stringify(result));
        }
    }

    // --- Actions parity with aws-s3 ---

    /** Prints the Space's name, region, location and URL. */
    @action()
    getBucketInfo(_args?: Args): void {
        const bucketName = this.getBucketName();
        try {
            const location = this.getBucketLocation(bucketName);
            const info = {
                bucket_name: bucketName,
                region: this.region,
                location: location.LocationConstraint || this.region,
                url: this.getBucketUrl(bucketName)
            };
            cli.output(`Bucket Information:\n${JSON.stringify(info, null, 2)}`);
        } catch (e) {
            throw new Error(`Failed to get bucket info: ${(e as Error).message}`);
        }
    }

    /** Lists objects, up to --max_keys (default 1000), under --prefix if given. */
    @action()
    listObjects(args?: Args): void {
        const bucketName = this.getBucketName();
        const prefix = args?.prefix as string || '';
        const maxKeys = parseInt(args?.max_keys as string || '1000', 10);
        const url = this.getBucketUrl(bucketName, `?list-type=2&max-keys=${maxKeys}${prefix ? `&prefix=${encodeURIComponent(prefix)}` : ''}`);
        try {
            const listResponse = this.listBucketObjects(url);
            const objectInfo = this.parseObjectInfoFromResponse(listResponse.body);
            cli.output(`Found ${objectInfo.length} objects in bucket ${bucketName}:`);
            if (objectInfo.length > 0) {
                objectInfo.forEach(obj => cli.output(`  - ${obj.key} (${obj.size} bytes, modified: ${obj.lastModified})`));
            } else {
                cli.output("  (bucket is empty)");
            }
        } catch (e) {
            throw new Error(`Failed to list objects: ${(e as Error).message}`);
        }
    }

    /** Prints a presigned URL for --object_key (--method default GET, --expires seconds default 3600). */
    @action()
    generatePresignedUrl(args?: Args): void {
        const bucketName = this.getBucketName();
        const objectKey = args?.object_key as string;
        const method = args?.method as string || 'GET';
        const expires = parseInt(args?.expires as string || '3600', 10);
        if (!objectKey) throw new Error('object_key parameter is required');
        const url = this.getBucketUrl(bucketName, objectKey);
        try {
            const presigned = this.generatePresignedUrlForObject(url, method, expires);
            cli.output(`Presigned URL for ${method} ${objectKey}:`);
            cli.output(`URL: ${presigned.url}`);
            if (presigned.headers && Object.keys(presigned.headers).length > 0) {
                cli.output(`Headers: ${JSON.stringify(presigned.headers, null, 2)}`);
            }
        } catch (e) {
            throw new Error(`Failed to generate presigned URL: ${(e as Error).message}`);
        }
    }

    /** Deletes everything in the Space: object versions, delete markers and unfinished uploads. */
    @action()
    emptyBucket(_args?: Args): void {
        const bucketName = this.getBucketName();
        try {
            const emptied = this.emptyAll(bucketName);
            cli.output(`Emptied Space '${bucketName}': ${emptied.versions} object versions, ${emptied.uploads} unfinished uploads`);
        } catch (e) {
            throw new Error(`Failed to empty bucket: ${(e as Error).message}`);
        }
    }

    /** Prints the number and total size of the Space's objects. */
    @action()
    getBucketStatistics(_args?: Args): void {
        const bucketName = this.getBucketName();
        try {
            const { totalSizeBytes: totalSize, objectCount: totalObjects } = this.sumObjects();
            const stats = {
                bucket_name: bucketName,
                total_objects: totalObjects,
                total_size_bytes: totalSize,
                total_size_mb: Math.round(totalSize / (1024 * 1024) * 100) / 100,
                total_size_gb: Math.round(totalSize / (1024 * 1024 * 1024) * 100) / 100
            };
            cli.output(`Bucket Statistics:\n${JSON.stringify(stats, null, 2)}`);
        } catch (e) {
            throw new Error(`Failed to get bucket statistics: ${(e as Error).message}`);
        }
    }
}


