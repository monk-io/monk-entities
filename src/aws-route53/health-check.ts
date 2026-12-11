// adoption: none, it looks only for a health check carrying its own caller reference (made from its path), left by a create whose answer was lost; health checks have no name, so someone else's is never found or used
import { action, Args } from "monkec/base";
import { deleteIfExists, httpFailure } from "monkec/resilience";
import cli from "cli";
import {
    AWSRoute53Entity,
    AWSRoute53Definition,
    AWSRoute53State,
    malformed,
    paidPrice,
    priceTiers,
    route53ErrorCode,
    route53Send,
    syncTags,
} from "./route53-base.ts";
import { ROUTE53_XMLNS, escapeXml, flatTags, shortHash, xmlBlock, xmlBlocks, xmlText } from "./common.ts";

export interface HealthCheckDefinition extends AWSRoute53Definition {
    /** @description Health check protocol type (HTTP, HTTPS, TCP, HTTP_STR_MATCH, HTTPS_STR_MATCH) */
    check_type: string;

    /** @description IP address to check */
    ip_address?: string;

    /** @description Fully qualified domain name to check */
    fqdn?: string;

    /** @description Port number (default: 80 for HTTP, 443 for HTTPS) */
    port?: number;

    /** @description URL path for HTTP/HTTPS checks */
    resource_path?: string;

    /** @description Search string for STR_MATCH check types */
    search_string?: string;

    /** @description Request interval in seconds (10 or 30, default: 30); can't be changed after creation */
    request_interval?: number;

    /** @description Failure threshold (1-10, default: 3) */
    failure_threshold?: number;

    /** @description Whether to enable SNI for HTTPS (default: true) */
    enable_sni?: boolean;

    /** @description Whether to measure latency; can't be changed after creation */
    measure_latency?: boolean;

    /** @description Regions to check from (at least 3) */
    check_regions?: string[];

    /** @description Whether the checked endpoint runs in AWS, which makes the health check cheaper. Defaults to true for *.amazonaws.com and *.cloudfront.net names, false otherwise */
    endpoint_in_aws?: boolean;

    /** @description Resource tags */
    tags?: Record<string, string>;
}

export interface HealthCheckState extends AWSRoute53State {
    /** @description Route 53 health check ID */
    health_check_id?: string;

    /** @description Health check type */
    check_type?: string;

    /** @description Target being checked */
    target?: string;

    /** @description Current health status */
    health_status?: string;
}

/** A health check as Route 53 lists it. */
interface CheckInfo {
    id: string;
    callerReference: string;
    config: string;
}

/**
 * @description AWS Route 53 Health Check entity.
 * Creates and manages endpoint health checks for DNS failover routing.
 * Supports HTTP, HTTPS, TCP, and string-match check types with configurable
 * intervals, failure thresholds, and regional check locations. Creates use a
 * caller reference derived from the entity's path, so a create whose answer was
 * lost is found again rather than made twice.
 *
 * ## Required Permissions
 * - `route53:CreateHealthCheck` — create health checks
 * - `route53:ListHealthChecks` — find a health check an interrupted create made
 * - `route53:GetHealthCheck` — read health check configuration
 * - `route53:UpdateHealthCheck` — update check parameters
 * - `route53:DeleteHealthCheck` — delete health checks
 * - `route53:GetHealthCheckStatus` — get current health status from all regions
 * - `route53:GetHealthCheckLastFailureReason` — get last failure details
 * - `route53:ChangeTagsForResource`, `route53:ListTagsForResource` — manage health check tags
 * - `pricing:GetProducts` — cost actions
 *
 * ## Secrets
 * - Reads: none (authenticated via AWS provider)
 * - Writes: none
 *
 * ## State Fields for Composition
 * - `state.health_check_id` - Health check ID, used by `aws-route53/record` for failover routing
 * - `state.check_type` - Health check protocol type
 * - `state.target` - FQDN or IP being monitored
 *
 * ## Composing with Other Entities
 * Works with:
 * - `aws-route53/record` - Associate via health_check_id for failover/weighted routing
 */
export class HealthCheck extends AWSRoute53Entity<HealthCheckDefinition, HealthCheckState> {

    static readonly readiness = { period: 10, initialDelay: 2, attempts: 12 };

    override create(): void {
        const checkType = this.definition.check_type;
        if (!checkType) throw new Error("check_type is required");
        if (!this.definition.ip_address && !this.definition.fqdn) {
            throw new Error("Either ip_address or fqdn is required");
        }
        const target = this.definition.fqdn || this.definition.ip_address;

        // A health check an earlier, interrupted create made carries this
        // entity's caller reference: use it rather than make another.
        let check = this.findOwn();
        if (check) {
            cli.output(`Health check ${check.id} made by an earlier create; using it`);
            this.updateCheck(check.id);
        } else {
            cli.output(`Creating health check: ${checkType} for ${target}`);
            check = this.createCheck();
        }

        this.state.existing = false;
        this.state.health_check_id = check.id;
        this.state.check_type = checkType;
        this.state.target = target;

        const tags = flatTags(this.definition.tags);
        if (Object.keys(tags).length > 0) syncTags("healthcheck", check.id, tags, true);
        cli.output(`Health check created: ${check.id}`);
    }

    override update(): void {
        if (!this.state.health_check_id) {
            this.create();
            return;
        }
        const id = this.state.health_check_id;
        cli.output(`Updating health check: ${id}`);
        const current = this.getCheck(id);
        if (!current) {
            cli.output(`Health check ${id} no longer exists; creating a new one`);
            this.state.health_check_id = undefined;
            this.create();
            return;
        }
        this.warnImmutable(current.config);
        this.updateCheck(id);
        syncTags("healthcheck", id, flatTags(this.definition.tags), true);
        this.state.check_type = xmlText(current.config, "Type") ?? this.definition.check_type;
        this.state.target = this.definition.fqdn || this.definition.ip_address;
        cli.output(`Health check updated`);
    }

    override delete(): void {
        if (!this.state.health_check_id) return;
        if (this.state.existing) {
            cli.output(`Health check was pre-existing, leaving it in place: ${this.state.health_check_id}`);
            return;
        }
        const id = this.state.health_check_id;
        cli.output(`Deleting health check: ${id}`);
        try {
            const deleted = deleteIfExists(() => {
                route53Send("DeleteHealthCheck", "DELETE", `/healthcheck/${encodeURIComponent(id)}`);
            });
            cli.output(deleted ? `Health check deleted` : `Health check ${id} is already gone`);
        } catch (e) {
            if (route53ErrorCode(e) === "HealthCheckInUse") {
                throw new Error(`Health check ${id} is still in use (by a traffic policy or another service); remove that use first`);
            }
            throw e;
        }
    }

    override checkReadiness(): boolean {
        if (!this.state.health_check_id) return false;
        return this.getCheck(this.state.health_check_id) !== null;
    }

    checkLiveness(): boolean {
        return this.checkReadiness();
    }

    @action("get-status")
    getStatus(_args?: Args): void {
        if (!this.state.health_check_id) throw new Error("Health check not created yet");
        const answer = route53Send("GetHealthCheckStatus", "GET", `/healthcheck/${encodeURIComponent(this.state.health_check_id)}/status`);
        const observations = xmlBlocks(answer.body, "HealthCheckObservation");

        cli.output(`=== Health Check Status ===`);
        cli.output(`Health Check ID: ${this.state.health_check_id}`);
        cli.output(`Type: ${this.state.check_type}`);
        cli.output(`Target: ${this.state.target}`);
        cli.output(``);
        let healthy = 0;
        for (const block of observations) {
            const status = xmlText(xmlBlock(block, "StatusReport"), "Status") ?? "unknown";
            if (status.startsWith("Success")) healthy++;
            cli.output(`  ${xmlText(block, "Region") ?? "unknown"} (${xmlText(block, "IPAddress") ?? "unknown"}): ${status}`);
        }
        if (observations.length === 0) cli.output(`No observations yet.`);
        this.state.health_status = observations.length === 0 ? "Unknown" : healthy * 2 > observations.length ? "Healthy" : "Unhealthy";
        cli.output(``);
        cli.output(`Overall: ${this.state.health_status} (${healthy}/${observations.length} checkers report success)`);
    }

    @action("get-last-failure-reason")
    getLastFailureReason(_args?: Args): void {
        if (!this.state.health_check_id) throw new Error("Health check not created yet");
        const answer = route53Send("GetHealthCheckLastFailureReason", "GET", `/healthcheck/${encodeURIComponent(this.state.health_check_id)}/lastfailurereason`);
        const observations = xmlBlocks(answer.body, "HealthCheckObservation");

        cli.output(`=== Last Failure Reason ===`);
        cli.output(`Health Check ID: ${this.state.health_check_id}`);
        cli.output(``);
        if (observations.length === 0) {
            cli.output(`No failure observations found.`);
            return;
        }
        for (const block of observations) {
            const report = xmlBlock(block, "StatusReport");
            const status = xmlText(report, "Status") ?? "unknown";
            const at = xmlText(report, "CheckedTime");
            cli.output(`  ${xmlText(block, "Region") ?? "unknown"} (${xmlText(block, "IPAddress") ?? "unknown"}): ${status}${at ? ` at ${at}` : ""}`);
        }
    }

    @action("get-cost-estimate")
    getCostEstimate(_args?: Args): void {
        const c = this.monthlyCost();
        cli.output(`=== Route 53 Health Check Cost Estimate ===`);
        cli.output(`Health Check ID: ${this.state.health_check_id || "not created"}`);
        cli.output(`Type: ${this.definition.check_type}`);
        cli.output(`Target: ${this.definition.fqdn || this.definition.ip_address}`);
        cli.output(`Endpoint: ${c.inAws ? "in AWS" : "outside AWS"}`);
        cli.output(``);
        cli.output(`Pricing (${c.source}):`);
        cli.output(`  Health check: $${c.base.toFixed(2)}/month${c.inAws ? " (the first 50 of AWS endpoints in an account are free)" : ""}`);
        for (const f of c.features) cli.output(`  ${f}: +$${c.featurePrice.toFixed(2)}/month`);
        cli.output(``);
        cli.output(`Estimated Monthly Cost: $${c.total.toFixed(2)}`);
    }

    @action("costs")
    costs(): void {
        if (!this.state.health_check_id) {
            cli.output(JSON.stringify({ type: "aws-route53-health-check", costs: { month: { amount: "0", currency: "USD" } } }));
            return;
        }
        try {
            const c = this.monthlyCost();
            cli.output(JSON.stringify({ type: "aws-route53-health-check", costs: { month: { amount: c.total.toFixed(2), currency: "USD" } } }));
        } catch (error) {
            cli.output(JSON.stringify({
                type: "aws-route53-health-check",
                costs: { month: { amount: "0", currency: "USD", error: error instanceof Error ? error.message : "Unknown error" } },
            }));
        }
    }

    /**
     * What the health check costs a month: the base charge for its kind of
     * endpoint and one charge per optional feature (HTTPS, string matching,
     * a 10-second interval, latency measurement).
     */
    private monthlyCost(): { inAws: boolean; base: number; featurePrice: number; features: string[]; total: number; source: string } {
        const inAws = this.endpointInAws();
        const basePrices = priceTiers(inAws ? "Health-Check-AWS" : "Health-Check-Non-AWS");
        const optionPrices = priceTiers(inAws ? "Health-Check-Option-AWS" : "Health-Check-Option-Non-AWS");
        const base = paidPrice(basePrices.tiers);
        const featurePrice = paidPrice(optionPrices.tiers);
        const t = (this.definition.check_type || "").toUpperCase();
        const features: string[] = [];
        if (t === "HTTPS" || t === "HTTPS_STR_MATCH") features.push("HTTPS");
        if (t === "HTTP_STR_MATCH" || t === "HTTPS_STR_MATCH") features.push("String matching");
        if (this.definition.request_interval === 10) features.push("Fast interval (10s)");
        if (this.definition.measure_latency) features.push("Latency measurement");
        const source = basePrices.source === optionPrices.source ? basePrices.source : `${basePrices.source}; features: ${optionPrices.source}`;
        return { inAws, base, featurePrice, features, total: base + features.length * featurePrice, source };
    }

    private endpointInAws(): boolean {
        if (this.definition.endpoint_in_aws !== undefined) return this.definition.endpoint_in_aws;
        const name = (this.definition.fqdn || "").toLowerCase().replace(/\.$/, "");
        return /\.(amazonaws\.com|cloudfront\.net|awsglobalaccelerator\.com)$/.test(name);
    }

    /** The prefix of this entity's caller references; the n-th create uses prefix + n. */
    private referencePrefix(): string {
        return `monk-${shortHash(this.path || "health-check")}-`;
    }

    /**
     * A health check this entity made: one whose caller reference has this
     * entity's prefix, checking the same target.
     */
    private findOwn(): CheckInfo | null {
        const prefix = this.referencePrefix();
        let marker = "";
        for (let page = 0; page < 100; page++) {
            const path = `/healthcheck?maxitems=1000${marker ? `&marker=${encodeURIComponent(marker)}` : ""}`;
            const answer = route53Send("ListHealthChecks", "GET", path);
            if (!/<ListHealthChecksResponse[\s>]/.test(answer.body)) malformed("not a ListHealthChecks answer", "GET", path, answer);
            for (const block of xmlBlocks(answer.body, "HealthCheck")) {
                const check = checkFrom(block);
                if (check && check.callerReference.startsWith(prefix) && this.sameTarget(check.config)) return check;
            }
            if (xmlText(answer.body, "IsTruncated") !== "true") break;
            marker = xmlText(answer.body, "NextMarker") ?? "";
            if (!marker) break;
        }
        return null;
    }

    private sameTarget(config: string): boolean {
        const d = this.definition;
        return (xmlText(config, "Type") ?? "") === d.check_type &&
            (xmlText(config, "IPAddress") ?? "") === (d.ip_address ?? "") &&
            (xmlText(config, "FullyQualifiedDomainName") ?? "") === (d.fqdn ?? "");
    }

    /**
     * Creates the health check. Route 53 answers a create sent again with
     * the same caller reference and settings with the check it already
     * made, so it is resent when its answer is lost. A caller reference
     * stays taken after its health check is deleted; then the next one is
     * tried.
     */
    private createCheck(): CheckInfo {
        const prefix = this.referencePrefix();
        for (let n = 0; n < 100; n++) {
            const ref = `${prefix}${n}`;
            try {
                const answer = route53Send("CreateHealthCheck", "POST", "/healthcheck", this.createXml(ref), true);
                const check = checkFrom(xmlBlock(answer.body, "HealthCheck"));
                if (!check) malformed("CreateHealthCheck answer has no health check", "POST", "/healthcheck", answer);
                return check;
            } catch (e) {
                if (route53ErrorCode(e) !== "HealthCheckAlreadyExists") throw e;
            }
        }
        throw new Error(`No free caller reference for a health check under ${prefix}`);
    }

    /** The health check with ID id; null if there is none. */
    private getCheck(id: string): CheckInfo | null {
        try {
            const answer = route53Send("GetHealthCheck", "GET", `/healthcheck/${encodeURIComponent(id)}`);
            const check = checkFrom(xmlBlock(answer.body, "HealthCheck"));
            if (!check) malformed("GetHealthCheck answer has no health check", "GET", `/healthcheck/${id}`, answer);
            return check;
        } catch (e) {
            if (httpFailure(e)?.status === 404) return null;
            throw e;
        }
    }

    private warnImmutable(config: string): void {
        const d = this.definition;
        const changed: string[] = [];
        if ((xmlText(config, "Type") ?? "") !== d.check_type) changed.push("check_type");
        const interval = xmlText(config, "RequestInterval");
        if (d.request_interval !== undefined && interval !== undefined && String(d.request_interval) !== interval) changed.push("request_interval");
        const latency = xmlText(config, "MeasureLatency") === "true";
        if (d.measure_latency !== undefined && d.measure_latency !== latency) changed.push("measure_latency");
        if (changed.length > 0) {
            cli.output(`Warning: ${changed.join(", ")} can't be changed on an existing health check; delete and recreate the entity to change them`);
        }
    }

    /** Applies the definition's changeable settings to health check id. */
    private updateCheck(id: string): void {
        const d = this.definition;
        // Elements in the order Route 53's schema has them.
        const parts = [`<?xml version="1.0" encoding="UTF-8"?>`, `<UpdateHealthCheckRequest xmlns="${ROUTE53_XMLNS}">`];
        if (d.ip_address) parts.push(`  <IPAddress>${escapeXml(d.ip_address)}</IPAddress>`);
        if (d.port !== undefined) parts.push(`  <Port>${d.port}</Port>`);
        if (d.resource_path !== undefined) parts.push(`  <ResourcePath>${escapeXml(d.resource_path)}</ResourcePath>`);
        if (d.fqdn) parts.push(`  <FullyQualifiedDomainName>${escapeXml(d.fqdn)}</FullyQualifiedDomainName>`);
        if (d.search_string !== undefined) parts.push(`  <SearchString>${escapeXml(d.search_string)}</SearchString>`);
        if (d.failure_threshold !== undefined) parts.push(`  <FailureThreshold>${d.failure_threshold}</FailureThreshold>`);
        if (d.enable_sni !== undefined) parts.push(`  <EnableSNI>${d.enable_sni}</EnableSNI>`);
        if (d.check_regions && d.check_regions.length > 0) {
            parts.push(`  <Regions>`, ...d.check_regions.map((r) => `    <Region>${escapeXml(r)}</Region>`), `  </Regions>`);
        }
        parts.push(`</UpdateHealthCheckRequest>`);
        // Setting the same settings again changes nothing.
        route53Send("UpdateHealthCheck", "POST", `/healthcheck/${encodeURIComponent(id)}`, parts.join("\n"), true);
    }

    private createXml(callerReference: string): string {
        const d = this.definition;
        // Elements in the order Route 53's schema has them.
        const parts = [
            `<?xml version="1.0" encoding="UTF-8"?>`,
            `<CreateHealthCheckRequest xmlns="${ROUTE53_XMLNS}">`,
            `  <CallerReference>${escapeXml(callerReference)}</CallerReference>`,
            `  <HealthCheckConfig>`,
        ];
        if (d.ip_address) parts.push(`    <IPAddress>${escapeXml(d.ip_address)}</IPAddress>`);
        if (d.port !== undefined) parts.push(`    <Port>${d.port}</Port>`);
        parts.push(`    <Type>${escapeXml(d.check_type)}</Type>`);
        if (d.resource_path) parts.push(`    <ResourcePath>${escapeXml(d.resource_path)}</ResourcePath>`);
        if (d.fqdn) parts.push(`    <FullyQualifiedDomainName>${escapeXml(d.fqdn)}</FullyQualifiedDomainName>`);
        if (d.search_string) parts.push(`    <SearchString>${escapeXml(d.search_string)}</SearchString>`);
        if (d.request_interval !== undefined) parts.push(`    <RequestInterval>${d.request_interval}</RequestInterval>`);
        if (d.failure_threshold !== undefined) parts.push(`    <FailureThreshold>${d.failure_threshold}</FailureThreshold>`);
        if (d.measure_latency) parts.push(`    <MeasureLatency>true</MeasureLatency>`);
        if (d.enable_sni !== undefined) parts.push(`    <EnableSNI>${d.enable_sni}</EnableSNI>`);
        if (d.check_regions && d.check_regions.length > 0) {
            parts.push(`    <Regions>`, ...d.check_regions.map((r) => `      <Region>${escapeXml(r)}</Region>`), `    </Regions>`);
        }
        parts.push(`  </HealthCheckConfig>`, `</CreateHealthCheckRequest>`);
        return parts.join("\n");
    }
}

/** A health check from its <HealthCheck> block; null if it has no ID. */
function checkFrom(block: string): CheckInfo | null {
    const id = xmlText(block, "Id");
    if (!id) return null;
    return { id, callerReference: xmlText(block, "CallerReference") ?? "", config: xmlBlock(block, "HealthCheckConfig") };
}
