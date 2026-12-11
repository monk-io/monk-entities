// adoption: none, it uploads files into a bucket made elsewhere and never looks for a resource of its own; it deletes only the files its own deployments uploaded, as recorded in its state
import { MonkEntity, action, Args } from "monkec/base";
import cli from "cli";
import crypto from "crypto";
import { BucketClient } from "./s3-objects.ts";
import {
    SiteFile,
    deleteStale,
    invalidateDistribution,
    normalizePath,
    readBlobFiles,
    uploadFiles,
    utf8Bytes,
} from "./site.ts";

/**
 * Definition of a static site deployment to an S3 bucket.
 * @interface SiteDeploymentDefinition
 */
export interface SiteDeploymentDefinition {
    /** @description AWS region of the bucket */
    region: string;
    /** @description Bucket to upload the site to */
    bucket_name: string;
    /**
     * @description Blob holding the built site, stored with `monk blobs store <build-dir> --name <blob>`; its files are uploaded with their paths relative to the directory
     */
    blob_name?: string;
    /**
     * @description Extra text files to upload, e.g. a runtime config.json made from other entities' state; they replace blob files of the same path
     */
    files?: Array<{
        /** @description Path in the site, e.g. config.json or assets/env.js */
        path: string;
        /** @description File content (text) */
        content: string;
        /** @description Content-Type; guessed from the extension when not set */
        content_type?: string;
    }>;
    /**
     * @description Key prefix the site is uploaded under (e.g. "app/"); the bucket root when empty
     */
    prefix?: string;
    /**
     * @description Cache-Control for HTML files, so viewers pick up new builds
     * @default no-cache
     */
    html_cache_control?: string;
    /**
     * @description Cache-Control for all other files (e.g. "public, max-age=31536000, immutable" for hashed assets); none when not set
     */
    cache_control?: string;
    /**
     * @description Delete files the previous deployment uploaded that the new one no longer has
     * @default true
     */
    prune?: boolean;
    /**
     * @description Delete the uploaded files when this entity is deleted
     * @default true
     */
    delete_files_on_delete?: boolean;
    /**
     * @description CloudFront distribution to invalidate after each deployment (e.g. from aws-cloudfront/cloud-front-distribution state.distribution_id)
     */
    cloudfront_distribution_id?: string;
    /**
     * @description Paths to invalidate after each deployment
     * @default ["/*"]
     */
    invalidation_paths?: string[];
}

/**
 * State of a static site deployment.
 * @interface SiteDeploymentState
 */
export interface SiteDeploymentState {
    /** @description Hash of what was deployed last: the blob's content and the settings */
    deployed_hash?: string;
    /** @description Hash of the blob deployed last */
    blob_hash?: string;
    /** @description Bucket the files were uploaded to */
    bucket_name?: string;
    /** @description Keys of the uploaded files */
    keys?: string[];
    /** @description Number of files deployed */
    file_count?: number;
    /** @description Bytes deployed */
    total_bytes?: number;
    /** @description Number of deployments made */
    deployments?: number;
    /** @description ID of the last CloudFront invalidation */
    invalidation_id?: string;
    /** @description When the last deployment finished (ISO 8601) */
    deployed_at?: string;
}

/**
 * @description Static site deployment to an S3 bucket.
 * Uploads a built static site (a blob, plus optional generated files) to a
 * bucket with the right Content-Type per file, removes files the previous
 * deployment had and the new one doesn't, and invalidates a CloudFront
 * distribution. Each create or update deploys again when the blob's content
 * or the settings changed, so `monk blobs store` followed by `monk update`
 * ships a new build.
 *
 * ## Secrets
 * - Reads: none (authenticated via the AWS provider)
 * - Writes: none
 *
 * ## Composing with Other Entities
 * Works with:
 * - `aws-s3/s3-bucket` - the bucket the site is uploaded to
 * - `aws-cloudfront/cloud-front-distribution` - invalidated after each deployment
 */
export class SiteDeployment extends MonkEntity<SiteDeploymentDefinition, SiteDeploymentState> {
    static readonly readiness = { period: 5, initialDelay: 1, attempts: 12 };

    /** Every update compares the blob's hash: its content changes while the definition stays the same. */
    protected override isIdempotentUpdateEnabled(): boolean {
        return false;
    }

    private bucket(): BucketClient {
        if (!this.definition.region) throw new Error("region is required");
        if (!this.definition.bucket_name) throw new Error("bucket_name is required");
        return new BucketClient(this.definition.region, this.definition.bucket_name);
    }

    /** The site's files and what identifies their content. */
    private source(): { files: SiteFile[]; blobHash: string } {
        let files: SiteFile[] = [];
        let blobHash = "";
        if (this.definition.blob_name) {
            const blob = readBlobFiles(this.definition.blob_name);
            files = blob.files;
            blobHash = blob.hash;
        }
        const extra = this.definition.files ?? [];
        for (const f of extra) {
            const path = normalizePath(f.path ?? "");
            if (!path) throw new Error("every entry of files needs a path");
            files = files.filter((x) => x.path !== path);
            files.push({ path, data: utf8Bytes(f.content ?? ""), content_type: f.content_type });
        }
        if (files.length === 0) {
            throw new Error(this.definition.blob_name ? `blob ${this.definition.blob_name} holds no files` : "nothing to deploy: set blob_name, files, or both");
        }
        return { files, blobHash };
    }

    private settingsHash(blobHash: string): string {
        return crypto.sha256(JSON.stringify({
            blob: blobHash,
            files: this.definition.files ?? [],
            bucket: this.definition.bucket_name,
            prefix: this.definition.prefix ?? "",
            html: this.definition.html_cache_control ?? "no-cache",
            other: this.definition.cache_control ?? "",
        }));
    }

    private deploy(force: boolean): void {
        const { files, blobHash } = this.source();
        const hash = this.settingsHash(blobHash);
        if (!force && hash === this.state.deployed_hash) {
            cli.output(`Site is up to date (${this.state.file_count ?? files.length} files); nothing to deploy`);
            return;
        }
        const bucket = this.bucket();
        cli.output(`Deploying ${files.length} files to s3://${this.definition.bucket_name}/${normalizePath(this.definition.prefix ?? "")}`);
        const uploaded = uploadFiles(bucket, files, {
            prefix: this.definition.prefix ?? "",
            html_cache_control: this.definition.html_cache_control ?? "no-cache",
            cache_control: this.definition.cache_control,
        });

        const previous = this.state.bucket_name === this.definition.bucket_name ? (this.state.keys ?? []) : [];
        if (this.definition.prune !== false && previous.length > 0) {
            const deleted = deleteStale(bucket, previous, uploaded.keys);
            if (deleted > 0) cli.output(`Deleted ${deleted} files the previous deployment had`);
        }

        const deployments = (this.state.deployments ?? 0) + 1;
        if (this.definition.cloudfront_distribution_id) {
            const paths = (this.definition.invalidation_paths ?? []).length > 0 ? (this.definition.invalidation_paths as string[]) : ["/*"];
            // The same reference on a retry of this deployment gets the same invalidation.
            const ref = `monk-${hash.slice(0, 32)}-${deployments}`;
            this.state.invalidation_id = invalidateDistribution(this.definition.cloudfront_distribution_id, paths, ref);
        }

        this.state.deployed_hash = hash;
        this.state.blob_hash = blobHash || undefined;
        this.state.bucket_name = this.definition.bucket_name;
        this.state.keys = uploaded.keys;
        this.state.file_count = uploaded.keys.length;
        this.state.total_bytes = uploaded.bytes;
        this.state.deployments = deployments;
        this.state.deployed_at = new Date().toISOString();
        cli.output(`Deployed ${uploaded.keys.length} files (${uploaded.bytes} bytes)`);
    }

    override create(): void {
        this.deploy(false);
    }

    override update(): void {
        this.deploy(false);
    }

    override delete(): void {
        const keys = this.state.keys ?? [];
        if (this.definition.delete_files_on_delete !== false && keys.length > 0 && this.state.bucket_name) {
            const bucket = new BucketClient(this.definition.region, this.state.bucket_name);
            for (const key of keys) bucket.deleteObject(key);
            cli.output(`Deleted ${keys.length} files from s3://${this.state.bucket_name}`);
        }
        this.state.keys = [];
        this.state.deployed_hash = undefined;
        this.state.file_count = 0;
    }

    override checkReadiness(): boolean {
        return !!this.state.deployed_hash;
    }

    /** Deploys again even when nothing changed, e.g. after files were changed by hand. */
    @action("redeploy")
    redeploy(_args?: Args): void {
        this.deploy(true);
    }

    /** Invalidates the distribution without uploading. Args: paths (comma-separated, default the invalidation_paths). */
    @action("invalidate")
    invalidate(args?: Args): void {
        const id = (args?.distribution_id as string) || this.definition.cloudfront_distribution_id;
        if (!id) throw new Error("no distribution: set cloudfront_distribution_id or pass distribution_id");
        let paths = typeof args?.paths === "string" ? (args.paths as string).split(",").map((p) => p.trim()).filter((p) => p) : [];
        if (paths.length === 0) paths = (this.definition.invalidation_paths ?? []).length > 0 ? (this.definition.invalidation_paths as string[]) : ["/*"];
        paths = paths.map((p) => (p.startsWith("/") ? p : `/${p}`));
        this.state.invalidation_id = invalidateDistribution(id, paths, `monk-manual-${Date.now()}`);
    }

    @action("get-info")
    getInfo(_args?: Args): void {
        cli.output(JSON.stringify({
            bucket: this.state.bucket_name,
            prefix: this.definition.prefix ?? "",
            blob: this.definition.blob_name,
            blob_hash: this.state.blob_hash,
            files: this.state.file_count ?? 0,
            bytes: this.state.total_bytes ?? 0,
            deployments: this.state.deployments ?? 0,
            deployed_at: this.state.deployed_at,
            invalidation_id: this.state.invalidation_id,
        }, null, 2));
    }
}
