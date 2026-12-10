import { MonkEntity, action, Args } from "monkec/base";
import cli from "cli";
import crypto from "crypto";
import { BucketClient } from "./s3-objects.ts";
import { cloudFrontReadStatement } from "./site.ts";

/**
 * Definition of an S3 bucket policy.
 * @interface BucketPolicyDefinition
 */
export interface BucketPolicyDefinition {
    /** @description AWS region of the bucket */
    region: string;
    /** @description Name of the bucket the policy is set on */
    bucket_name: string;
    /**
     * @description Policy document as a JSON string. Statements generated from cloudfront_distribution_arn are added to it
     */
    policy?: string;
    /**
     * @description ARN of a CloudFront distribution that may read the bucket's objects through an origin access control (adds an s3:GetObject statement for cloudfront.amazonaws.com conditioned on AWS:SourceArn)
     */
    cloudfront_distribution_arn?: string;
    /**
     * @description Object keys the CloudFront distribution may read, as a pattern under the bucket ARN
     * @default *
     */
    cloudfront_key_pattern?: string;
}

/**
 * State of an S3 bucket policy.
 * @interface BucketPolicyState
 */
export interface BucketPolicyState {
    /** @description Whether this entity has set the policy */
    applied?: boolean;
    /** @description Bucket the policy was set on */
    bucket_name?: string;
    /** @description SHA-256 of the policy document last set */
    policy_hash?: string;
}

/**
 * @description S3 bucket policy.
 * Sets the policy of an existing bucket (PutBucketPolicy) and removes it when
 * deleted (DeleteBucketPolicy). Kept apart from aws-s3/s3-bucket so a policy
 * can name resources made after the bucket, such as the CloudFront
 * distribution that serves it, without a dependency cycle.
 *
 * ## Secrets
 * - Reads: none (authenticated via the AWS provider)
 * - Writes: none
 *
 * ## Composing with Other Entities
 * Works with:
 * - `aws-s3/s3-bucket` - the bucket the policy is set on
 * - `aws-cloudfront/cloud-front-distribution` - `cloudfront_distribution_arn` from its `state.distribution_arn`
 * - `aws-cloudfront/origin-access-control` - the OAC the distribution signs bucket requests with
 */
export class BucketPolicy extends MonkEntity<BucketPolicyDefinition, BucketPolicyState> {
    static readonly readiness = { period: 5, initialDelay: 1, attempts: 12 };

    private bucket(): BucketClient {
        if (!this.definition.region) throw new Error("region is required");
        if (!this.definition.bucket_name) throw new Error("bucket_name is required");
        return new BucketClient(this.definition.region, this.definition.bucket_name);
    }

    /** The policy document to set, as JSON. */
    private document(): string {
        let doc: any = { Version: "2012-10-17", Statement: [] as any[] };
        const raw = (this.definition.policy ?? "").trim();
        if (raw) {
            try {
                doc = JSON.parse(raw);
            } catch (e) {
                throw new Error(`policy is not valid JSON: ${(e as Error).message}`);
            }
            if (!doc || typeof doc !== "object" || Array.isArray(doc)) throw new Error("policy must be a JSON object");
            if (doc.Statement === undefined) doc.Statement = [];
            if (!Array.isArray(doc.Statement)) doc.Statement = [doc.Statement];
            if (!doc.Version) doc.Version = "2012-10-17";
        }
        const arn = (this.definition.cloudfront_distribution_arn ?? "").trim();
        if (arn) {
            if (!/^arn:aws[a-z-]*:cloudfront::\d{12}:distribution\/[A-Z0-9]+$/.test(arn)) {
                throw new Error(`cloudfront_distribution_arn must be a distribution ARN (arn:aws:cloudfront::<account>:distribution/<id>), got ${arn}`);
            }
            doc.Statement.push(cloudFrontReadStatement(this.definition.bucket_name, arn, this.definition.cloudfront_key_pattern || "*"));
        }
        if (doc.Statement.length === 0) {
            throw new Error("the policy has no statements: set policy, cloudfront_distribution_arn, or both");
        }
        return JSON.stringify(doc);
    }

    private apply(): void {
        const doc = this.document();
        const bucket = this.bucket();
        bucket.putPolicy(doc);
        this.state.applied = true;
        this.state.bucket_name = this.definition.bucket_name;
        this.state.policy_hash = crypto.sha256(doc);
        cli.output(`Set the policy of bucket ${this.definition.bucket_name}`);
    }

    override create(): void {
        this.apply();
    }

    override update(): void {
        if (this.state.applied && this.state.bucket_name && this.state.bucket_name !== this.definition.bucket_name) {
            new BucketClient(this.definition.region, this.state.bucket_name).deletePolicy();
        }
        this.apply();
    }

    override delete(): void {
        if (!this.state.applied) return;
        const name = this.state.bucket_name || this.definition.bucket_name;
        if (new BucketClient(this.definition.region, name).deletePolicy()) {
            cli.output(`Removed the policy of bucket ${name}`);
        } else {
            cli.output(`Bucket ${name} has no policy (or no longer exists)`);
        }
        this.state.applied = false;
        this.state.policy_hash = undefined;
    }

    override checkReadiness(): boolean {
        if (!this.state.applied) return false;
        return this.bucket().getPolicy() !== null;
    }

    @action("get-policy")
    getPolicy(_args?: Args): void {
        const policy = this.bucket().getPolicy();
        if (policy === null) {
            cli.output(`Bucket ${this.definition.bucket_name} has no policy`);
            return;
        }
        try {
            cli.output(JSON.stringify(JSON.parse(policy), null, 2));
        } catch (_e) {
            cli.output(policy);
        }
    }
}
