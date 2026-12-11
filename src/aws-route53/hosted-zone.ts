import { action, Args } from "monkec/base";
import { ensureOwned, leaveAdopted, deleteIfExists, retry, isRetryable, httpFailure } from "monkec/resilience";
import cli from "cli";
import {
    AWSRoute53Entity,
    AWSRoute53Definition,
    AWSRoute53State,
    changeInSync,
    cloudWatchSum,
    isRefused,
    malformed,
    priceTiers,
    route53Send,
    syncTags,
} from "./route53-base.ts";
import {
    ROUTE53_XMLNS,
    escapeXml,
    ensureTrailingDot,
    flatTags,
    normalizeName,
    shortHash,
    stripZoneIdPrefix,
    validateDomainName,
    xmlBlock,
    xmlBlocks,
    xmlText,
    xmlTexts,
} from "./common.ts";

export interface HostedZoneDefinition extends AWSRoute53Definition {
    /** @description Domain name for the hosted zone (e.g., example.com) */
    zone_name: string;

    /** @description Whether this is a private hosted zone (needs vpc_id) */
    is_private?: boolean;

    /** @description VPC ID for private hosted zones */
    vpc_id?: string;

    /** @description VPC region for private hosted zones (defaults to us-east-1) */
    vpc_region?: string;

    /** @description Comment for the hosted zone */
    zone_comment?: string;

    /** @description Resource tags */
    tags?: Record<string, string>;

    /**
     * @description Use a hosted zone of this name (and public or private kind) that someone else made, as it is: Monk never changes or deletes it. Without it, such a zone is refused
     */
    adopt?: boolean;
}

export interface HostedZoneState extends AWSRoute53State {
    /** @description Route 53 hosted zone ID (without /hostedzone/ prefix) */
    zone_id?: string;

    /** @description Fully qualified zone name */
    zone_name?: string;

    /** @description Assigned name servers */
    name_servers?: string[];

    /** @description Number of record sets in the zone */
    record_set_count?: number;

    /** @description ID of the zone's creation change; the zone is ready once it is INSYNC */
    change_id?: string;
}

/** A hosted zone as Route 53 lists it. */
interface ZoneInfo {
    zoneId: string;
    zoneName: string;
    callerReference: string;
    isPrivate: boolean;
    recordSetCount: number;
    nameServers: string[];
    changeId?: string;
}

/**
 * @description AWS Route 53 Hosted Zone entity.
 * Creates and manages DNS hosted zones (public and private) with tagging support.
 * Supports split-view DNS (same domain, public + private zones). A zone of the
 * same name (and public/private kind) that someone else made is refused unless
 * adopt: true; then it is used as it is, never changed or deleted. A zone this
 * entity made is deleted together with all its records except the default SOA and NS.
 *
 * ## Required Permissions
 * - `route53:CreateHostedZone` — create new hosted zones
 * - `route53:GetHostedZone` — read zone details and name servers
 * - `route53:ListHostedZonesByName` — find existing zones
 * - `route53:UpdateHostedZoneComment` — update zone comments
 * - `route53:DeleteHostedZone` — delete hosted zones
 * - `route53:ListResourceRecordSets` — list records (for cleanup and list-records action)
 * - `route53:ChangeResourceRecordSets` — delete non-default records before zone removal
 * - `route53:GetChange` — wait for the zone to reach INSYNC
 * - `route53:ChangeTagsForResource`, `route53:ListTagsForResource` — manage zone tags
 * - `ec2:DescribeVpcs`, `route53:AssociateVPCWithHostedZone` — private zones only
 * - `pricing:GetProducts`, `cloudwatch:GetMetricStatistics` — cost actions
 *
 * ## Secrets
 * - Reads: none (authenticated via AWS provider)
 * - Writes: none
 *
 * ## State Fields for Composition
 * - `state.zone_id` - Hosted zone ID (e.g., Z0308686QVIR0FTS2ODJ), used by `aws-route53/record` and `aws-acm/certificate` (hosted_zone_id)
 * - `state.zone_name` - FQDN with trailing dot (e.g., example.com.)
 * - `state.name_servers` - Array of assigned NS records
 * - `state.record_set_count` - Number of records in the zone
 *
 * ## Composing with Other Entities
 * Works with:
 * - `aws-route53/record` - DNS records within this zone (wire zone_id via connection-target)
 * - `aws-route53/health-check` - Health checks referenced by failover records
 * - `aws-acm/certificate` - DNS validation records written into this zone
 */
export class HostedZone extends AWSRoute53Entity<HostedZoneDefinition, HostedZoneState> {

    static readonly readiness = { period: 10, initialDelay: 2, attempts: 30 };

    override create(): void {
        const zoneName = this.definition.zone_name;
        if (!zoneName || !validateDomainName(zoneName)) {
            throw new Error(`Invalid domain name: ${zoneName}`);
        }
        if (this.definition.is_private && !this.definition.vpc_id) {
            throw new Error("A private hosted zone needs vpc_id");
        }
        const fqdn = normalizeName(zoneName);
        const ref = this.ownReferencePrefix() + Date.now().toString(36) + Math.floor(Math.random() * 0x100000).toString(36);

        // ownership: the caller reference, which starts with a prefix made from this entity's path.
        const { resource, existing } = ensureOwned<ZoneInfo>({
            find: () => this.findZone(fqdn),
            create: () => this.createZone(fqdn, ref),
            ownerOf: (z) => (z.callerReference.startsWith(this.ownReferencePrefix()) ? this.path : undefined),
            owner: this.path,
            adopt: this.definition.adopt,
            what: `hosted zone ${fqdn}`,
        });
        this.state.existing = existing;
        this.state.zone_id = resource.zoneId;
        this.state.zone_name = resource.zoneName;
        this.state.name_servers = resource.nameServers;
        this.state.record_set_count = resource.recordSetCount;
        this.state.change_id = resource.changeId;

        cli.output(`Hosted zone ${fqdn}: ${resource.zoneId}`);

        const tags = flatTags(this.definition.tags);
        if (Object.keys(tags).length > 0 && !this.state.existing) syncTags("hostedzone", resource.zoneId, tags, true);
        if (resource.nameServers.length > 0) cli.output(`Name servers: ${resource.nameServers.join(", ")}`);
    }

    override update(): void {
        if (leaveAdopted(this.state.existing, `hosted zone ${this.state.zone_name ?? this.definition.zone_name}`, "update")) return;
        if (!this.state.zone_id) {
            this.create();
            return;
        }
        const zoneId = this.state.zone_id;
        if (this.state.zone_name && normalizeName(this.definition.zone_name) !== this.state.zone_name) {
            cli.output(`Warning: zone_name changed to ${this.definition.zone_name}, but a hosted zone can't be renamed; still managing ${this.state.zone_name}. Delete and recreate the entity to move to the new name.`);
        }

        if (this.definition.zone_comment !== undefined) {
            const xml = [
                `<?xml version="1.0" encoding="UTF-8"?>`,
                `<UpdateHostedZoneCommentRequest xmlns="${ROUTE53_XMLNS}">`,
                `  <Comment>${escapeXml(this.definition.zone_comment)}</Comment>`,
                `</UpdateHostedZoneCommentRequest>`,
            ].join("\n");
            route53Send("UpdateHostedZoneComment", "POST", `/hostedzone/${zoneId}`, xml, true);
            cli.output(`Updated hosted zone comment`);
        }

        syncTags("hostedzone", zoneId, flatTags(this.definition.tags), true);

        const zone = this.getZone(zoneId);
        if (zone) this.setFromZone(zone);
    }

    override delete(): void {
        if (!this.state.zone_id) return;
        if (leaveAdopted(this.state.existing, `hosted zone ${this.state.zone_name ?? this.state.zone_id}`, "delete")) return;
        const zoneId = this.state.zone_id;
        cli.output(`Deleting hosted zone: ${zoneId}`);

        // A zone can't be deleted while it holds records other than its SOA and NS.
        const removed = retry(() => this.deleteNonDefaultRecords(zoneId), {
            when: (e) => isRefused(e) || isRetryable(e, "PUT"),
            what: `Route 53 emptying hosted zone ${zoneId}`,
            budgetMs: 60000,
        });
        if (removed < 0) {
            cli.output(`Hosted zone ${zoneId} is already gone`);
            return;
        }
        if (removed > 0) cli.output(`Deleted ${removed} record(s) from the zone`);

        const deleted = deleteIfExists(() => {
            route53Send("DeleteHostedZone", "DELETE", `/hostedzone/${zoneId}`);
        });
        cli.output(deleted ? `Hosted zone deleted: ${zoneId}` : `Hosted zone ${zoneId} is already gone`);
    }

    override checkReadiness(): boolean {
        const zoneId = this.state.zone_id;
        if (!zoneId) return false;
        if (this.state.change_id) {
            if (!changeInSync(this.state.change_id)) {
                cli.output(`Hosted zone ${zoneId}: change ${this.state.change_id} is still PENDING`);
                return false;
            }
        }
        return this.getZone(zoneId) !== null;
    }

    checkLiveness(): boolean {
        const zoneId = this.state.zone_id;
        if (!zoneId) return false;
        return this.getZone(zoneId) !== null;
    }

    @action("get-zone-info")
    getZoneInfo(_args?: Args): void {
        if (!this.state.zone_id) throw new Error("Zone not created yet");
        const zone = this.getZone(this.state.zone_id);
        if (!zone) throw new Error(`Hosted zone ${this.state.zone_id} no longer exists`);
        this.setFromZone(zone);

        cli.output(`=== Hosted Zone Info ===`);
        cli.output(`Zone ID: ${this.state.zone_id}`);
        cli.output(`Zone Name: ${this.state.zone_name}`);
        cli.output(`Private: ${zone.isPrivate}`);
        cli.output(`Record Sets: ${this.state.record_set_count}`);
        cli.output(`Name Servers:`);
        for (const ns of this.state.name_servers ?? []) cli.output(`  - ${ns}`);
        cli.output(`Pre-existing: ${this.state.existing ?? false}`);
    }

    @action("list-records")
    listRecords(_args?: Args): void {
        if (!this.state.zone_id) throw new Error("Zone not created yet");
        const records = this.listRecordSets(this.state.zone_id);
        if (records === null) throw new Error(`Hosted zone ${this.state.zone_id} no longer exists`);

        cli.output(`=== DNS Records in ${this.state.zone_name} ===`);
        for (const block of records) {
            const name = normalizeName(xmlText(block, "Name") ?? "unknown");
            const recordType = xmlText(block, "Type") ?? "unknown";
            const setId = xmlText(block, "SetIdentifier");
            const alias = xmlText(xmlBlock(block, "AliasTarget"), "DNSName");
            const suffix = setId ? ` [${setId}]` : "";
            if (alias !== undefined) {
                cli.output(`  ${name} ${recordType} ALIAS -> ${alias}${suffix}`);
            } else {
                cli.output(`  ${name} ${recordType} TTL=${xmlText(block, "TTL") ?? "N/A"} ${xmlTexts(block, "Value").join(", ")}${suffix}`);
            }
        }
    }

    @action("get-cost-estimate")
    getCostEstimate(_args?: Args): void {
        const c = this.monthlyCost();
        cli.output(`=== Route 53 Hosted Zone Cost Estimate ===`);
        cli.output(`Zone: ${this.state.zone_name || this.definition.zone_name}`);
        cli.output(`Zone ID: ${this.state.zone_id || "not created"}`);
        cli.output(``);
        cli.output(`Pricing (${c.source}):`);
        cli.output(`  Hosted zone: $${c.zonePrice.toFixed(2)}/month (first 25 zones in an account; $${c.zonePriceAfter25.toFixed(2)} after)`);
        cli.output(`  Standard queries: $${(c.queryPrice * 1e6).toFixed(2)} per million`);
        cli.output(``);
        if (c.queries === undefined) {
            cli.output(`Usage: DNS query count not available from CloudWatch${this.definition.is_private ? " (private zones publish no query metrics)" : ""}`);
        } else {
            cli.output(`Usage (last 30 days):`);
            cli.output(`  DNS queries: ${c.queries.toLocaleString()}`);
            cli.output(`  Query cost: $${c.queryCost.toFixed(2)}`);
        }
        cli.output(``);
        cli.output(`Estimated Monthly Cost: $${c.total.toFixed(2)}`);
        cli.output(``);
        cli.output(`Notes: a zone deleted within 12 hours of being created is not charged.`);
        cli.output(`Queries for alias records that point to AWS resources are free; latency-based`);
        cli.output(`and geo queries cost more than standard ones. Health checks, traffic policies`);
        cli.output(`and domain registration are billed separately.`);
    }

    @action("costs")
    costs(): void {
        if (!this.state.zone_id || this.state.existing) {
            cli.output(JSON.stringify({ type: "aws-route53-hosted-zone", costs: { month: { amount: "0", currency: "USD" } } }));
            return;
        }
        try {
            const c = this.monthlyCost();
            cli.output(JSON.stringify({ type: "aws-route53-hosted-zone", costs: { month: { amount: c.total.toFixed(2), currency: "USD" } } }));
        } catch (error) {
            cli.output(JSON.stringify({
                type: "aws-route53-hosted-zone",
                costs: { month: { amount: "0", currency: "USD", error: error instanceof Error ? error.message : "Unknown error" } },
            }));
        }
    }

    /** What the zone costs a month: its monthly charge and last 30 days' standard queries. */
    private monthlyCost(): { zonePrice: number; zonePriceAfter25: number; queryPrice: number; queries?: number; queryCost: number; total: number; source: string } {
        const zone = priceTiers("HostedZone");
        const query = priceTiers("DNS-Queries");
        const zonePrice = zone.tiers[0]?.price ?? 0.5;
        const zonePriceAfter25 = zone.tiers[zone.tiers.length - 1]?.price ?? 0.1;
        const queryPrice = query.tiers[0]?.price ?? 0.0000004;
        let queries: number | undefined;
        if (this.state.zone_id && !this.definition.is_private) {
            queries = cloudWatchSum("AWS/Route53", "DNSQueries", [{ Name: "HostedZoneId", Value: this.state.zone_id as string }]);
        }
        const queryCost = queries === undefined ? 0 : queries * queryPrice;
        const sources = zone.source === query.source ? zone.source : `${zone.source}; queries: ${query.source}`;
        return { zonePrice, zonePriceAfter25, queryPrice, queries, queryCost, total: zonePrice + queryCost, source: sources };
    }

    /** The prefix of caller references this entity's creates use. */
    private ownReferencePrefix(): string {
        return `monk-${shortHash(this.path || this.definition.zone_name)}-`;
    }

    /** The zone named fqdn, of the kind (public or private) the definition asks for. */
    private findZone(fqdn: string): ZoneInfo | null {
        const wantPrivate = this.definition.is_private ?? false;
        let dnsname: string | undefined = fqdn;
        let zoneId: string | undefined;
        for (let page = 0; page < 20 && dnsname !== undefined; page++) {
            let path = `/hostedzonesbyname?dnsname=${encodeURIComponent(dnsname)}&maxitems=100`;
            if (zoneId) path += `&hostedzoneid=${encodeURIComponent(zoneId)}`;
            const answer = route53Send("ListHostedZonesByName", "GET", path);
            if (!/<ListHostedZonesByNameResponse[\s>]/.test(answer.body)) malformed("not a ListHostedZonesByName answer", "GET", path, answer);
            for (const block of xmlBlocks(xmlBlock(answer.body, "HostedZones"), "HostedZone")) {
                const name = normalizeName(xmlText(block, "Name") ?? "");
                // Zones are listed in name order, from fqdn on: past it, there are no more.
                if (name !== fqdn) return null;
                const isPrivate = xmlText(xmlBlock(block, "Config"), "PrivateZone") === "true";
                if (isPrivate !== wantPrivate) continue;
                const id = stripZoneIdPrefix(xmlText(block, "Id") ?? "");
                const zone = this.getZone(id);
                if (zone) return zone;
            }
            if (xmlText(answer.body, "IsTruncated") !== "true") return null;
            dnsname = xmlText(answer.body, "NextDNSName");
            zoneId = xmlText(answer.body, "NextHostedZoneId");
        }
        return null;
    }

    /** The zone with ID zoneId; null if there is none. */
    private getZone(zoneId: string): ZoneInfo | null {
        try {
            const answer = route53Send("GetHostedZone", "GET", `/hostedzone/${encodeURIComponent(zoneId)}`);
            const zone = this.zoneFrom(answer.body);
            if (!zone) malformed("GetHostedZone answer has no zone", "GET", `/hostedzone/${zoneId}`, answer);
            return zone;
        } catch (e) {
            if (httpFailure(e)?.status === 404) return null;
            throw e;
        }
    }

    /** The zone in a CreateHostedZone or GetHostedZone answer. */
    private zoneFrom(body: string): ZoneInfo | null {
        const block = xmlBlock(body, "HostedZone");
        const rawId = xmlText(block, "Id");
        if (!rawId) return null;
        const changeId = xmlText(xmlBlock(body, "ChangeInfo"), "Id");
        return {
            zoneId: stripZoneIdPrefix(rawId),
            zoneName: normalizeName(xmlText(block, "Name") ?? ""),
            callerReference: xmlText(block, "CallerReference") ?? "",
            isPrivate: xmlText(xmlBlock(block, "Config"), "PrivateZone") === "true",
            recordSetCount: parseInt(xmlText(block, "ResourceRecordSetCount") ?? "0", 10),
            nameServers: xmlTexts(xmlBlock(body, "DelegationSet"), "NameServer"),
            changeId,
        };
    }

    private createZone(fqdn: string, callerReference: string): ZoneInfo {
        cli.output(`Creating hosted zone: ${fqdn}`);
        const parts = [
            `<?xml version="1.0" encoding="UTF-8"?>`,
            `<CreateHostedZoneRequest xmlns="${ROUTE53_XMLNS}">`,
            `  <Name>${escapeXml(fqdn)}</Name>`,
        ];
        if (this.definition.is_private) {
            parts.push(
                `  <VPC>`,
                `    <VPCRegion>${escapeXml(this.definition.vpc_region || this.definition.region || "us-east-1")}</VPCRegion>`,
                `    <VPCId>${escapeXml(this.definition.vpc_id ?? "")}</VPCId>`,
                `  </VPC>`,
            );
        }
        parts.push(`  <CallerReference>${escapeXml(callerReference)}</CallerReference>`);
        if (this.definition.zone_comment !== undefined || this.definition.is_private) {
            parts.push(`  <HostedZoneConfig>`);
            if (this.definition.zone_comment !== undefined) parts.push(`    <Comment>${escapeXml(this.definition.zone_comment)}</Comment>`);
            if (this.definition.is_private) parts.push(`    <PrivateZone>true</PrivateZone>`);
            parts.push(`  </HostedZoneConfig>`);
        }
        parts.push(`</CreateHostedZoneRequest>`);
        // Not resent when its answer is lost: ensureOwned looks the zone up instead.
        const answer = route53Send("CreateHostedZone", "POST", "/hostedzone", parts.join("\n"));
        const zone = this.zoneFrom(answer.body);
        if (!zone) malformed("CreateHostedZone answer has no zone", "POST", "/hostedzone", answer);
        return zone;
    }

    private setFromZone(zone: ZoneInfo): void {
        this.state.zone_name = zone.zoneName;
        this.state.record_set_count = zone.recordSetCount;
        this.state.name_servers = zone.nameServers;
    }

    /** Every record set in the zone, as XML blocks; null if the zone is gone. */
    private listRecordSets(zoneId: string): string[] | null {
        const out: string[] = [];
        let next = "";
        for (let page = 0; page < 1000; page++) {
            const path = `/hostedzone/${encodeURIComponent(zoneId)}/rrset?maxitems=300${next}`;
            let answer;
            try {
                answer = route53Send("ListResourceRecordSets", "GET", path);
            } catch (e) {
                if (httpFailure(e)?.status === 404) return null;
                throw e;
            }
            if (!/<ListResourceRecordSetsResponse[\s>]/.test(answer.body)) malformed("not a ListResourceRecordSets answer", "GET", path, answer);
            out.push(...xmlBlocks(answer.body, "ResourceRecordSet"));
            if (xmlText(answer.body, "IsTruncated") !== "true") break;
            const name = xmlText(answer.body, "NextRecordName");
            const type = xmlText(answer.body, "NextRecordType");
            const id = xmlText(answer.body, "NextRecordIdentifier");
            if (!name || !type) break;
            next = `&name=${encodeURIComponent(name)}&type=${encodeURIComponent(type)}${id ? `&identifier=${encodeURIComponent(id)}` : ""}`;
        }
        return out;
    }

    /**
     * Deletes every record in the zone but its SOA and apex NS. Returns how
     * many it deleted, or -1 if the zone is gone. Each call lists the zone
     * afresh, so calling it again after a failure deletes only what is left.
     */
    private deleteNonDefaultRecords(zoneId: string): number {
        const records = this.listRecordSets(zoneId);
        if (records === null) return -1;
        const zoneName = this.state.zone_name || ensureTrailingDot(this.definition.zone_name);
        const doomed = records.filter((block) => {
            const recordType = xmlText(block, "Type");
            if (recordType === "SOA") return false;
            return !(recordType === "NS" && normalizeName(xmlText(block, "Name") ?? "") === normalizeName(zoneName));
        });
        for (let i = 0; i < doomed.length; i += 100) {
            const batch = doomed.slice(i, i + 100);
            const xml = [
                `<?xml version="1.0" encoding="UTF-8"?>`,
                `<ChangeResourceRecordSetsRequest xmlns="${ROUTE53_XMLNS}">`,
                `  <ChangeBatch>`,
                `    <Changes>`,
                ...batch.map((block) => `      <Change><Action>DELETE</Action><ResourceRecordSet>${block}</ResourceRecordSet></Change>`),
                `    </Changes>`,
                `  </ChangeBatch>`,
                `</ChangeResourceRecordSetsRequest>`,
            ].join("\n");
            try {
                route53Send("ChangeResourceRecordSets", "POST", `/hostedzone/${encodeURIComponent(zoneId)}/rrset`, xml);
            } catch (e) {
                if (httpFailure(e)?.status === 404) return -1;
                throw e;
            }
        }
        return doomed.length;
    }
}
