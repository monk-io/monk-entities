import { action, Args } from "monkec/base";
import { ensureOwned, leaveAdopted, retry, isRetryable, httpFailure } from "monkec/resilience";
import cli from "cli";
import {
    AWSRoute53Entity,
    AWSRoute53Definition,
    AWSRoute53State,
    changeInSync,
    changeStatus,
    isRefused,
    malformed,
    route53ErrorCode,
    route53Send,
} from "./route53-base.ts";
import {
    ROUTE53_XMLNS,
    escapeXml,
    normalizeName,
    quoteTxt,
    stripZoneIdPrefix,
    xmlBlock,
    xmlBlocks,
    xmlText,
    xmlTexts,
} from "./common.ts";

export interface RecordDefinition extends AWSRoute53Definition {
    /** @description Hosted zone ID (with or without the /hostedzone/ prefix) */
    zone_id: string;

    /** @description Record name (FQDN, e.g., www.example.com; *.example.com for a wildcard) */
    record_name: string;

    /** @description DNS record type (A, AAAA, CNAME, MX, TXT, etc.) */
    record_type: string;

    /** @description TTL in seconds for non-alias records (default: 300) */
    ttl?: number;

    /** @description Record values (e.g., IP addresses, CNAME targets). TXT and SPF values are put in double quotes unless they already start with one */
    record_values?: string[];

    /** @description Alias target DNS name (for alias records) */
    alias_dns_name?: string;

    /** @description Alias target hosted zone ID (for alias records) */
    alias_hosted_zone_id?: string;

    /** @description Whether to evaluate target health for alias records */
    alias_evaluate_target_health?: boolean;

    /** @description Routing policy weight (for weighted routing) */
    weight?: number;

    /** @description Set identifier (required for weighted/latency/failover/geo routing) */
    set_identifier?: string;

    /** @description Failover type: PRIMARY or SECONDARY */
    failover?: string;

    /** @description Region for latency-based routing */
    latency_region?: string;

    /** @description Health check ID to associate */
    health_check_id?: string;

    /** @description Whether this is a multi-value answer record */
    multi_value_answer?: boolean;

    /**
     * @description Use a record set with this name, type and set identifier that is in the zone already (made by someone else, or by hand), as it is: Monk never changes or deletes it. Without it, such a record set is refused, even when its values are the same
     */
    adopt?: boolean;
}

export interface RecordState extends AWSRoute53State {
    /** @description Hosted zone ID */
    zone_id?: string;

    /** @description Fully qualified record name */
    record_name?: string;

    /** @description Record type */
    record_type?: string;

    /** @description Current record values */
    record_values?: string[];

    /** @description Set identifier for routing policies */
    set_identifier?: string;

    /** @description Current TTL */
    ttl?: number;

    /** @description Whether this is an alias record */
    is_alias?: boolean;

    /** @description ID of the last change this entity made; the record is ready once it is INSYNC */
    change_id?: string;
}

/** Where a record set is: zone, name, type and set identifier. */
interface RecordKey {
    zoneId: string;
    name: string;
    recordType: string;
    setId?: string;
}

/** Whether a and b name the same record set. */
function sameKey(a: RecordKey, b: RecordKey): boolean {
    return a.zoneId === b.zoneId && a.name === b.name && a.recordType === b.recordType && (a.setId ?? "") === (b.setId ?? "");
}

/** A record set as Route 53 lists it. */
interface Found {
    block: string;
    changeId?: string;
}

/**
 * @description AWS Route 53 DNS Record entity.
 * Creates and manages DNS record sets within a hosted zone. Supports all standard
 * record types (A, AAAA, CNAME, MX, TXT, etc.), alias records, and routing policies
 * (weighted, latency, failover, multi-value answer). Writes use UPSERT; the record
 * is ready once Route 53 reports the change INSYNC. A record set that is in the zone
 * already under the same name, type and set identifier is refused unless adopt: true;
 * then it is used as it is, never changed or deleted.
 *
 * ## Required Permissions
 * - `route53:ChangeResourceRecordSets` — create, update (UPSERT), and delete records
 * - `route53:ListResourceRecordSets` — check if record exists, fetch for delete
 * - `route53:GetChange` — wait for changes to reach INSYNC
 *
 * ## Secrets
 * - Reads: none (authenticated via AWS provider)
 * - Writes: none
 *
 * ## State Fields for Composition
 * - `state.zone_id` - Hosted zone ID containing this record
 * - `state.record_name` - FQDN with trailing dot
 * - `state.record_type` - Record type (A, CNAME, etc.)
 * - `state.record_values` - Current record values
 * - `state.set_identifier` - Set identifier for routing policies
 *
 * ## Composing with Other Entities
 * Works with:
 * - `aws-route53/hosted-zone` - Parent zone (wire zone_id via connection-target)
 * - `aws-route53/health-check` - Associate health check for failover routing
 */
export class Record extends AWSRoute53Entity<RecordDefinition, RecordState> {

    static readonly readiness = { period: 10, initialDelay: 2, attempts: 30 };

    override create(): void {
        const key = this.wantedKey();
        this.validate();

        // ownership: state-only. Record sets can't be tagged, so one that is
        // in the zone before this entity writes it is someone else's (unless
        // state already records it as this entity's); a write whose answer
        // was lost is found again by ensureOwned and is this entity's.
        const before = this.stateKey();
        const { resource, existing, created } = ensureOwned<Found>({
            find: () => this.findRecord(key),
            create: () => ({ block: "", changeId: this.upsert(key) }),
            owner: this.path,
            adopt: this.definition.adopt,
            ownedBefore: !!before && sameKey(before, key) && !this.state.existing,
            what: `record set ${key.name} ${key.recordType}${key.setId ? ` [${key.setId}]` : ""} in hosted zone ${key.zoneId}`,
        });

        this.state.existing = existing;
        this.state.zone_id = key.zoneId;
        this.state.record_name = key.name;
        this.state.record_type = key.recordType;
        this.state.set_identifier = key.setId;
        if (existing) {
            const values = xmlTexts(resource.block, "Value");
            this.state.record_values = values;
            this.state.ttl = parseInt(xmlText(resource.block, "TTL") ?? "0", 10) || undefined;
            this.state.is_alias = resource.block.indexOf("<AliasTarget>") >= 0;
            this.state.change_id = undefined;
            return;
        }
        // Found as this entity's own from an earlier run: bring it to the definition.
        const changeId = created ? resource.changeId : this.upsert(key);
        this.setFromDefinition(changeId);
        cli.output(`Record created: ${key.name} ${key.recordType}`);
    }

    override update(): void {
        if (leaveAdopted(this.state.existing, `record set ${this.state.record_name} ${this.state.record_type}`, "update")) return;
        if (!this.state.zone_id || !this.state.record_name || !this.state.record_type) {
            this.create();
            return;
        }
        const key = this.wantedKey();
        this.validate();
        const old: RecordKey = {
            zoneId: this.state.zone_id,
            name: this.state.record_name,
            recordType: this.state.record_type,
            setId: this.state.set_identifier,
        };

        // UPSERT writes the record set in place. One under a new name, type
        // or set identifier replaces the old one, which is deleted first (a
        // CNAME can't sit beside other types); the new one is then created
        // as create() does, so a record set someone else has there is
        // refused rather than overwritten. A failed step leaves state
        // without the old one, and the next try creates the new one.
        if (!sameKey(old, key)) {
            cli.output(`Record moved; deleting the old one: ${old.name} ${old.recordType}`);
            this.deleteRecord(old);
            this.state.zone_id = undefined;
            this.state.record_name = undefined;
            this.state.record_type = undefined;
            this.state.set_identifier = undefined;
            this.state.change_id = undefined;
            this.create();
            return;
        }
        this.setFromDefinition(this.upsert(key));
        cli.output(`Record updated: ${key.name} ${key.recordType}`);
    }

    override delete(): void {
        if (!this.state.zone_id || !this.state.record_name || !this.state.record_type) return;
        if (leaveAdopted(this.state.existing, `record set ${this.state.record_name} ${this.state.record_type}`, "delete")) return;
        const deleted = this.deleteRecord({
            zoneId: this.state.zone_id,
            name: this.state.record_name,
            recordType: this.state.record_type,
            setId: this.state.set_identifier,
        });
        cli.output(deleted ? `Record deleted: ${this.state.record_name} ${this.state.record_type}` : `Record ${this.state.record_name} ${this.state.record_type} is already gone`);
    }

    override checkReadiness(): boolean {
        const key = this.stateKey();
        if (!key) return false;
        if (this.state.change_id) {
            if (!changeInSync(this.state.change_id)) {
                cli.output(`Record ${key.name} ${key.recordType}: change ${this.state.change_id} is still PENDING`);
                return false;
            }
        }
        return this.findRecord(key) !== null;
    }

    checkLiveness(): boolean {
        const key = this.stateKey();
        return !!key && this.findRecord(key) !== null;
    }

    @action("get-record-info")
    getRecordInfo(_args?: Args): void {
        const key = this.stateKey();
        if (!key) throw new Error("Record not created yet");
        const found = this.findRecord(key);

        cli.output(`=== DNS Record Info ===`);
        cli.output(`Name: ${key.name}`);
        cli.output(`Type: ${key.recordType}`);
        cli.output(`Zone ID: ${key.zoneId}`);
        if (key.setId) cli.output(`Set Identifier: ${key.setId}`);
        if (!found) {
            cli.output(`The record set is not in the zone`);
        } else if (found.block.indexOf("<AliasTarget>") >= 0) {
            cli.output(`Alias Target: ${xmlText(xmlBlock(found.block, "AliasTarget"), "DNSName")}`);
        } else {
            cli.output(`TTL: ${xmlText(found.block, "TTL")}`);
            cli.output(`Values: ${xmlTexts(found.block, "Value").join(", ")}`);
        }
        if (this.state.change_id) cli.output(`Last change: ${this.state.change_id} (${changeStatus(this.state.change_id)})`);
        cli.output(`Adopted: ${this.state.existing ?? false}`);
    }

    @action("get-cost-estimate")
    getCostEstimate(_args?: Args): void {
        cli.output(`=== Route 53 DNS Record Cost Estimate ===`);
        cli.output(`Record: ${this.state.record_name || this.definition.record_name}`);
        cli.output(`Type: ${this.state.record_type || this.definition.record_type}`);
        cli.output(``);
        cli.output(`DNS records have no charge of their own. Route 53 bills the hosted zone`);
        cli.output(`(see its get-cost-estimate) and the queries it answers; queries for alias`);
        cli.output(`records that point to AWS resources are free.`);
        cli.output(``);
        cli.output(`Estimated Monthly Cost: $0.00 (included in hosted zone)`);
    }

    @action("costs")
    costs(): void {
        cli.output(JSON.stringify({ type: "aws-route53-record", costs: { month: { amount: "0.00", currency: "USD" } } }));
    }

    private validate(): void {
        const d = this.definition;
        if (d.alias_dns_name) {
            if (!d.alias_hosted_zone_id) throw new Error("alias_hosted_zone_id is required with alias_dns_name");
        } else if (!d.record_values || d.record_values.length === 0) {
            throw new Error("record_values is required for a record that is not an alias");
        }
        if (d.set_identifier === undefined && (d.weight !== undefined || d.failover || d.latency_region || d.multi_value_answer)) {
            throw new Error("set_identifier is required with weight, failover, latency_region or multi_value_answer");
        }
    }

    /** The record set the definition asks for. */
    private wantedKey(): RecordKey {
        const d = this.definition;
        if (!d.zone_id) throw new Error("zone_id is required");
        if (!d.record_name) throw new Error("record_name is required");
        if (!d.record_type) throw new Error("record_type is required");
        return {
            zoneId: stripZoneIdPrefix(d.zone_id),
            name: normalizeName(d.record_name),
            recordType: d.record_type.toUpperCase(),
            setId: d.set_identifier || undefined,
        };
    }

    /** The record set in state, if any. */
    private stateKey(): RecordKey | null {
        if (!this.state.zone_id || !this.state.record_name || !this.state.record_type) return null;
        return { zoneId: this.state.zone_id, name: this.state.record_name, recordType: this.state.record_type, setId: this.state.set_identifier };
    }

    private setFromDefinition(changeId: string | undefined): void {
        const d = this.definition;
        this.state.record_values = d.alias_dns_name ? undefined : this.values();
        this.state.ttl = d.alias_dns_name ? undefined : (d.ttl ?? 300);
        this.state.is_alias = !!d.alias_dns_name;
        this.state.change_id = changeId;
    }

    /** The definition's values as Route 53 takes them. */
    private values(): string[] {
        const type = this.definition.record_type.toUpperCase();
        const values = this.definition.record_values ?? [];
        return type === "TXT" || type === "SPF" ? values.map(quoteTxt) : [...values];
    }

    /**
     * The record set under key; null if there is none. A key without a set
     * identifier matches only a record set without one.
     */
    private findRecord(key: RecordKey): Found | null {
        const path = `/hostedzone/${encodeURIComponent(key.zoneId)}/rrset?name=${encodeURIComponent(key.name)}&type=${encodeURIComponent(key.recordType)}` +
            (key.setId ? `&identifier=${encodeURIComponent(key.setId)}` : "") + `&maxitems=100`;
        let answer;
        try {
            answer = route53Send("ListResourceRecordSets", "GET", path);
        } catch (e) {
            if (httpFailure(e)?.status === 404) return null; // the zone is gone
            throw e;
        }
        if (!/<ListResourceRecordSetsResponse[\s>]/.test(answer.body)) malformed("not a ListResourceRecordSets answer", "GET", path, answer);
        for (const block of xmlBlocks(answer.body, "ResourceRecordSet")) {
            if (normalizeName(xmlText(block, "Name") ?? "") !== key.name) continue;
            if (xmlText(block, "Type") !== key.recordType) continue;
            if ((xmlText(block, "SetIdentifier") ?? "") !== (key.setId ?? "")) continue;
            return { block };
        }
        return null;
    }

    /** Writes the record set the definition asks for under key; returns the change ID. */
    private upsert(key: RecordKey): string | undefined {
        const xml = [
            `<?xml version="1.0" encoding="UTF-8"?>`,
            `<ChangeResourceRecordSetsRequest xmlns="${ROUTE53_XMLNS}">`,
            `  <ChangeBatch>`,
            `    <Changes>`,
            `      <Change>`,
            `        <Action>UPSERT</Action>`,
            this.recordSetXml(key),
            `      </Change>`,
            `    </Changes>`,
            `  </ChangeBatch>`,
            `</ChangeResourceRecordSetsRequest>`,
        ].join("\n");
        const path = `/hostedzone/${encodeURIComponent(key.zoneId)}/rrset`;
        // An UPSERT comes out the same however often it is sent.
        const answer = route53Send("ChangeResourceRecordSets", "POST", path, xml, true);
        const changeId = xmlText(xmlBlock(answer.body, "ChangeInfo"), "Id");
        if (!changeId) malformed("ChangeResourceRecordSets answer has no change", "POST", path, answer);
        return changeId;
    }

    /**
     * Deletes the record set under key. Route 53 deletes only an exact match,
     * so it is read first and sent back as it is; each try reads it afresh,
     * so trying again after a lost answer is safe. Returns whether it was
     * there to delete.
     */
    private deleteRecord(key: RecordKey): boolean {
        return retry(() => {
            const found = this.findRecord(key);
            if (!found) return false;
            const xml = [
                `<?xml version="1.0" encoding="UTF-8"?>`,
                `<ChangeResourceRecordSetsRequest xmlns="${ROUTE53_XMLNS}">`,
                `  <ChangeBatch>`,
                `    <Changes>`,
                `      <Change><Action>DELETE</Action><ResourceRecordSet>${found.block}</ResourceRecordSet></Change>`,
                `    </Changes>`,
                `  </ChangeBatch>`,
                `</ChangeResourceRecordSetsRequest>`,
            ].join("\n");
            try {
                route53Send("ChangeResourceRecordSets", "POST", `/hostedzone/${encodeURIComponent(key.zoneId)}/rrset`, xml);
            } catch (e) {
                if (httpFailure(e)?.status === 404) return false; // the zone is gone
                // Deleted or changed since it was read: read it again.
                if (route53ErrorCode(e) === "InvalidChangeBatch") throw Object.assign(e as object, { retryRead: true });
                throw e;
            }
            return true;
        }, {
            when: (e) => isRefused(e) || isRetryable(e, "PUT") || (e as any)?.retryRead === true,
            what: `Route 53 deleting record ${key.name} ${key.recordType}`,
            attempts: 4,
            budgetMs: 30000,
        });
    }

    private recordSetXml(key: RecordKey): string {
        const d = this.definition;
        // Elements in the order Route 53's schema has them.
        const parts = [
            `        <ResourceRecordSet>`,
            `          <Name>${escapeXml(key.name)}</Name>`,
            `          <Type>${escapeXml(key.recordType)}</Type>`,
        ];
        if (key.setId) parts.push(`          <SetIdentifier>${escapeXml(key.setId)}</SetIdentifier>`);
        if (d.weight !== undefined) parts.push(`          <Weight>${d.weight}</Weight>`);
        if (d.latency_region) parts.push(`          <Region>${escapeXml(d.latency_region)}</Region>`);
        if (d.failover) parts.push(`          <Failover>${escapeXml(d.failover.toUpperCase())}</Failover>`);
        if (d.multi_value_answer) parts.push(`          <MultiValueAnswer>true</MultiValueAnswer>`);
        if (d.alias_dns_name) {
            parts.push(
                `          <AliasTarget>`,
                `            <HostedZoneId>${escapeXml(stripZoneIdPrefix(d.alias_hosted_zone_id ?? ""))}</HostedZoneId>`,
                `            <DNSName>${escapeXml(d.alias_dns_name)}</DNSName>`,
                `            <EvaluateTargetHealth>${d.alias_evaluate_target_health ?? false}</EvaluateTargetHealth>`,
                `          </AliasTarget>`,
            );
        } else {
            parts.push(`          <TTL>${d.ttl ?? 300}</TTL>`, `          <ResourceRecords>`);
            for (const v of this.values()) parts.push(`            <ResourceRecord><Value>${escapeXml(v)}</Value></ResourceRecord>`);
            parts.push(`          </ResourceRecords>`);
        }
        if (d.health_check_id) parts.push(`          <HealthCheckId>${escapeXml(d.health_check_id)}</HealthCheckId>`);
        parts.push(`        </ResourceRecordSet>`);
        return parts.join("\n");
    }
}
