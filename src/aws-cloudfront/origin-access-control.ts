import { MonkEntity, action, Args } from "monkec/base";
import { ensureOwned, leaveAdopted, httpFailure, isRetryable, retry } from "monkec/resilience";
import cli from "cli";
import {
    CLOUDFRONT_XMLNS,
    CloudFrontAnswer,
    cloudFrontErrorCode,
    cloudFrontSend,
    escapeXml,
    malformed,
    xmlBlocks,
    xmlText,
} from "./cloudfront-api.ts";

/**
 * Definition of a CloudFront origin access control (OAC).
 * @interface OriginAccessControlDefinition
 */
export interface OriginAccessControlDefinition {
    /**
     * @description Name of the origin access control; unique within the AWS account (1-64 characters)
     */
    name: string;
    /**
     * @description Comment kept with the origin access control (CloudFront's Description field)
     */
    comment?: string;
    /**
     * @description Kind of origin the OAC signs requests to
     * @default s3
     */
    origin_type?: "s3" | "mediastore" | "mediapackagev2" | "lambda";
    /**
     * @description When CloudFront signs origin requests: always, never, or no-override (sign only requests without an Authorization header)
     * @default always
     */
    signing_behavior?: "always" | "never" | "no-override";
    /**
     * @description Signing protocol; sigv4 is the only one CloudFront supports
     * @default sigv4
     */
    signing_protocol?: "sigv4";
    /**
     * @description Use an origin access control of this name that someone else made, as it is: Monk never changes or deletes it. Without it, such an origin access control is refused
     */
    adopt?: boolean;
}

/**
 * State of a CloudFront origin access control.
 * @interface OriginAccessControlState
 */
export interface OriginAccessControlState {
    /** @description Origin access control ID, for a distribution origin's origin_access_control_id */
    id?: string;
    /** @description Name of the origin access control */
    name?: string;
    /** @description ETag of the current configuration */
    etag?: string;
    /** @description Someone else made the OAC and the definition adopts it: it is never changed, and left in place on delete */
    existing?: boolean;
}

interface OacConfig {
    name: string;
    comment: string;
    origin_type: string;
    signing_behavior: string;
    signing_protocol: string;
}

/**
 * @description CloudFront origin access control (OAC).
 * Lets a CloudFront distribution read from a private S3 bucket (or another
 * supported origin) by signing its origin requests with SigV4. It replaces the
 * legacy origin access identity (OAI). An OAC of the same name that someone
 * else made is refused unless adopt: true; then it is used as it is, never
 * changed or deleted.
 *
 * ## Secrets
 * - Reads: none (authenticated via the AWS provider)
 * - Writes: none
 *
 * ## State Fields for Composition
 * - `state.id` - OAC ID, for a distribution origin's `origin_access_control_id`
 *
 * ## Composing with Other Entities
 * Works with:
 * - `aws-cloudfront/cloud-front-distribution` - set `origin_access_control_id` on an S3 origin
 * - `aws-s3/bucket-policy` - allow `cloudfront.amazonaws.com` to read the bucket for that distribution
 */
export class OriginAccessControl extends MonkEntity<OriginAccessControlDefinition, OriginAccessControlState> {
    static readonly readiness = { period: 5, initialDelay: 1, attempts: 12 };

    private config(): OacConfig {
        const name = (this.definition.name ?? "").trim();
        if (name.length < 1 || name.length > 64) {
            throw new Error(`origin access control name must be 1-64 characters, got "${name}"`);
        }
        return {
            name,
            comment: this.definition.comment ?? "",
            origin_type: this.definition.origin_type ?? "s3",
            signing_behavior: this.definition.signing_behavior ?? "always",
            signing_protocol: this.definition.signing_protocol ?? "sigv4",
        };
    }

    private configXml(c: OacConfig): string {
        return [
            `<?xml version="1.0" encoding="UTF-8"?>`,
            `<OriginAccessControlConfig xmlns="${CLOUDFRONT_XMLNS}">`,
            `  <Name>${escapeXml(c.name)}</Name>`,
            `  <Description>${escapeXml(c.comment)}</Description>`,
            `  <SigningProtocol>${escapeXml(c.signing_protocol)}</SigningProtocol>`,
            `  <SigningBehavior>${escapeXml(c.signing_behavior)}</SigningBehavior>`,
            `  <OriginAccessControlOriginType>${escapeXml(c.origin_type)}</OriginAccessControlOriginType>`,
            `</OriginAccessControlConfig>`,
        ].join("\n");
    }

    /** The OAC with this name, from the account's list; null if there is none. */
    private findByName(name: string): { id: string } | null {
        let marker = "";
        for (let page = 0; page < 100; page++) {
            const path = `/origin-access-control?MaxItems=100${marker ? `&Marker=${encodeURIComponent(marker)}` : ""}`;
            const answer = cloudFrontSend("listing origin access controls", "GET", path);
            if (!/<OriginAccessControlList[\s>]/.test(answer.body)) malformed("no OriginAccessControlList in the answer", "GET", path, answer);
            for (const item of xmlBlocks(answer.body, "OriginAccessControlSummary")) {
                if (xmlText(item, "Name") === name) {
                    const id = xmlText(item, "Id");
                    if (id) return { id };
                }
            }
            if (xmlText(answer.body, "IsTruncated") !== "true") return null;
            marker = xmlText(answer.body, "NextMarker") ?? "";
            if (!marker) return null;
        }
        return null;
    }

    /** The OAC by ID with its ETag; null if it is gone. */
    private read(id: string): CloudFrontAnswer | null {
        try {
            const path = `/origin-access-control/${encodeURIComponent(id)}`;
            return retry(() => {
                const answer = cloudFrontSend(`reading origin access control ${id}`, "GET", path);
                if (!/<OriginAccessControlConfig[\s>]/.test(answer.body)) malformed("no OriginAccessControlConfig in the answer", "GET", path, answer);
                return answer;
            }, { when: (e) => isRetryable(e, "GET"), what: `reading origin access control ${id}`, budgetMs: 30000 });
        } catch (err) {
            if (httpFailure(err)?.status === 404) return null;
            throw err;
        }
    }

    private createOac(c: OacConfig): { id: string; etag?: string } {
        const path = "/origin-access-control";
        const answer = cloudFrontSend(`creating origin access control ${c.name}`, "POST", path, this.configXml(c));
        const id = xmlText(answer.body, "Id");
        if (!id) malformed("no Id in the answer", "POST", path, answer);
        return { id: id as string, etag: answer.etag };
    }

    override create(): void {
        const c = this.config();
        // ownership: state-only. An OAC can't be tagged and has no field to
        // mark it with, so one found by name before this entity creates it is
        // someone else's, unless state records it as this entity's; a create
        // whose answer was lost is found again by ensureOwned and is this entity's.
        const { resource, existing, created } = ensureOwned<{ id: string; etag?: string }>({
            find: () => this.findByName(c.name),
            create: () => this.createOac(c),
            owner: this.path,
            adopt: this.definition.adopt,
            ownedBefore: !!this.state.id && this.state.name === c.name && !this.state.existing,
            what: `origin access control ${c.name}`,
        });
        this.state.id = resource.id;
        this.state.name = c.name;
        this.state.existing = existing;
        this.state.etag = resource.etag;
        if (created) cli.output(`Created origin access control ${c.name} (${resource.id})`);
    }

    override update(): void {
        if (leaveAdopted(this.state.existing, `origin access control ${this.state.name ?? this.definition.name}`, "update")) return;
        if (!this.state.id) {
            this.create();
            return;
        }
        const c = this.config();
        const id = this.state.id;
        for (let attempt = 1; ; attempt++) {
            const current = this.read(id);
            if (!current) {
                cli.output(`Origin access control ${id} is gone; creating it again`);
                this.state.id = undefined;
                this.create();
                return;
            }
            try {
                const answer = cloudFrontSend(
                    `updating origin access control ${id}`,
                    "PUT",
                    `/origin-access-control/${encodeURIComponent(id)}/config`,
                    this.configXml(c),
                    { "If-Match": current.etag ?? "" },
                );
                this.state.etag = answer.etag;
                this.state.name = c.name;
                cli.output(`Updated origin access control ${c.name} (${id})`);
                return;
            } catch (err) {
                // Someone changed it between the read and the write: read it again.
                if (cloudFrontErrorCode(err) === "PreconditionFailed" && attempt < 3) continue;
                throw err;
            }
        }
    }

    override delete(): void {
        const id = this.state.id;
        if (!id) return;
        if (leaveAdopted(this.state.existing, `origin access control ${this.state.name ?? id}`, "delete")) {
            this.state.id = undefined;
            this.state.etag = undefined;
            return;
        }
        for (let attempt = 1; ; attempt++) {
            const current = this.read(id);
            if (!current) break;
            try {
                cloudFrontSend(
                    `deleting origin access control ${id}`,
                    "DELETE",
                    `/origin-access-control/${encodeURIComponent(id)}`,
                    undefined,
                    { "If-Match": current.etag ?? "" },
                );
                cli.output(`Deleted origin access control ${id}`);
                break;
            } catch (err) {
                const status = httpFailure(err)?.status;
                if (status === 404 || status === 410) break;
                const code = cloudFrontErrorCode(err);
                if (code === "PreconditionFailed" && attempt < 3) continue;
                if (code === "OriginAccessControlInUse") {
                    throw new Error(`origin access control ${id} is still used by a distribution; remove it from the distribution (or delete the distribution) first`);
                }
                throw err;
            }
        }
        this.state.id = undefined;
        this.state.etag = undefined;
    }

    override checkReadiness(): boolean {
        if (!this.state.id) return false;
        const current = this.read(this.state.id);
        if (!current) return false;
        this.state.etag = current.etag;
        return true;
    }

    checkLiveness(): boolean {
        return this.checkReadiness();
    }

    @action("get-info")
    getInfo(_args?: Args): void {
        if (!this.state.id) throw new Error("origin access control not created yet");
        const current = this.read(this.state.id);
        if (!current) throw new Error(`origin access control ${this.state.id} not found`);
        cli.output(JSON.stringify({
            id: this.state.id,
            name: xmlText(current.body, "Name"),
            comment: xmlText(current.body, "Description"),
            origin_type: xmlText(current.body, "OriginAccessControlOriginType"),
            signing_behavior: xmlText(current.body, "SigningBehavior"),
            signing_protocol: xmlText(current.body, "SigningProtocol"),
            etag: current.etag,
            existing: this.state.existing ?? false,
        }, null, 2));
    }
}
