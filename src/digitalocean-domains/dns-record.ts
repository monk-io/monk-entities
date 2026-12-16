import { createOwned, fqdn, postRecord, recordLookup, refuseOtherData, RecordSpec } from "./common.ts";
import { action, MonkEntity } from "monkec/base";
import type { Args } from "monkec/base";
import { deleteIfExists, httpFailure, leaveAdopted } from "monkec/resilience";
import { request, field, findPending, clearPending, PendingCreate } from "monkec/digitalocean";
import cli from "cli";

// ownership: state-only, a DigitalOcean DNS record has no tags or free-text
// field to carry an owner marker (a TXT record's data is the record itself);
// a matching record found before the create is someone else's.

export interface DnsRecordDefinition {
    /** @description Domain the record is in (e.g., example.com); the domain must exist in DigitalOcean */
    domain: string;
    /** @description Record type: A, AAAA, CAA, CNAME, MX, NS, SRV or TXT */
    record_type: string;
    /** @description Record name within the domain: "@" for the domain itself, "www" for www.<domain> */
    name: string;
    /**
     * @description Record data: an IP address for A and AAAA, a host name for
     * CNAME, MX, NS and SRV (end it with "." to make it fully qualified), text for TXT
     */
    data: string;
    /**
     * @description TTL in seconds (default: 1800)
     * @minimum 30
     */
    ttl?: number;
    /** @description Priority, for MX and SRV records */
    priority?: number;
    /** @description Port, for SRV records */
    port?: number;
    /** @description Weight, for SRV records */
    weight?: number;
    /** @description Flags (0-255), for CAA records */
    flags?: number;
    /** @description Tag, for CAA records: issue, issuewild or iodef */
    tag?: string;
    /**
     * @description Use a record someone else made, as it is: it is not
     * changed, and is left in place on delete. Without it, a matching record
     * that this entity didn't make is refused
     */
    adopt?: boolean;
}

export interface DnsRecordState extends PendingCreate {
    /**
     * @description Whether the record is someone else's, adopted (adopt:
     * true) (true, or unset). Such a record is not changed, and is left in
     * place on delete.
     */
    existing?: boolean;
    /** @description Record id */
    id?: number;
    /** @description Domain the record is in */
    domain?: string;
    /** @description Record type */
    record_type?: string;
    /** @description Record name within the domain */
    name?: string;
    /** @description Fully qualified record name */
    fqdn?: string;
    /** @description Record data */
    data?: string;
    /** @description TTL in seconds */
    ttl?: number;
}

/**
 * @description DigitalOcean DNS record entity.
 * Creates and manages one DNS record in a DigitalOcean domain.
 *
 * A record that already exists (same type and name, and for types that
 * allow several records per name, the same data) and isn't this entity's is
 * refused, unless the definition sets `adopt: true`: then it is adopted,
 * changes to the definition are not applied to it, and it is left in place
 * on delete. A record can't carry an owner marker, so only state tells this
 * entity's record from someone else's.
 * A create whose response is lost is looked for (by the readiness check and
 * the next update) and never taken for someone else's, so a record this
 * entity made is not left behind (a dangling CNAME invites a subdomain
 * takeover): a record has no creation time, so one with the record's type,
 * name and data found while that create is pending is its own.
 *
 * ## Secrets
 * - Reads: none (authenticated via DigitalOcean provider)
 * - Writes: none
 *
 * ## State Fields for Composition
 * - `state.id` - Record id
 * - `state.fqdn` - Fully qualified record name (e.g., www.example.com)
 *
 * ## Composing with Other Entities
 * Works with:
 * - `digitalocean-domains/domain` - the domain the record is in
 */
export class DnsRecord extends MonkEntity<DnsRecordDefinition, DnsRecordState> {
    static readonly readiness = { period: 5, initialDelay: 1, attempts: 10 };

    private spec(): RecordSpec {
        const d = this.definition;
        const spec: RecordSpec = { type: d.record_type.toUpperCase(), name: d.name, data: d.data, ttl: d.ttl || 1800 };
        if (d.priority !== undefined) spec.priority = d.priority;
        if (d.port !== undefined) spec.port = d.port;
        if (d.weight !== undefined) spec.weight = d.weight;
        if (d.flags !== undefined) spec.flags = d.flags;
        if (d.tag !== undefined) spec.tag = d.tag;
        return spec;
    }

    private remember(domain: string, r: any): void {
        this.state.id = r.id;
        this.state.domain = domain;
        this.state.record_type = r.type;
        this.state.name = r.name;
        this.state.fqdn = fqdn(domain, r.name);
        this.state.data = r.data;
        this.state.ttl = r.ttl;
    }

    private recordPath(): string {
        return `/v2/domains/${this.state.domain}/records/${this.state.id}`;
    }

    /** The record, or nothing if it is gone. */
    private read(): any {
        try {
            return field(request("GET", this.recordPath()), "domain_record", "GET", this.recordPath());
        } catch (e) {
            if (httpFailure(e)?.status === 404) return undefined;
            throw e;
        }
    }

    /**
     * Updates aren't skipped while a create whose answer was lost is
     * pending: the update is what looks for it (and sends it again).
     */
    protected override isIdempotentUpdateEnabled(): boolean {
        return this.state.create_sent == null;
    }

    override create(): void {
        const domain = this.definition.domain;
        const spec = this.spec();
        const { made, existing } = createOwned(this.state, {
            what: `${spec.type} record ${fqdn(domain, spec.name)}`,
            ...recordLookup(domain, spec),
            post: () => postRecord(domain, spec),
        }, {
            owner: this.path,
            adopt: this.definition.adopt,
            ownedBefore: !!this.state.id && !this.state.existing,
        });
        if (made.pending) {
            this.state.domain = domain;
            return;
        }
        const record = made.resource!;
        if (existing) refuseOtherData(domain, spec, record);
        this.state.existing = existing || undefined;
        this.remember(domain, record);
        cli.output(existing
            ? `Adopted ${record.type} record ${this.state.fqdn} (id ${record.id}); it is left in place on delete`
            : `Created ${record.type} record ${this.state.fqdn} -> ${record.data} (id ${record.id})`);
    }

    override update(): void {
        if (leaveAdopted(this.state.existing, `record ${this.state.fqdn}`, "update")) return;
        if (this.state.create_sent != null || !this.state.id) {
            this.create();
            return;
        }
        const spec = this.spec();
        if (this.definition.domain !== this.state.domain || spec.type !== this.state.record_type) {
            throw new Error(`Record ${this.state.fqdn}: the domain and the record type can't be changed; delete the record and create it again`);
        }
        // PUT sets the whole record, so sending it again is harmless.
        let resp;
        try {
            resp = request("PUT", this.recordPath(), spec);
        } catch (e) {
            if (httpFailure(e)?.status !== 404) throw e;
            // Deleted outside the entity: make it again, as the definition says.
            cli.output(`Record ${this.state.fqdn} (id ${this.state.id}) is gone; creating it again`);
            this.state.id = undefined;
            this.create();
            return;
        }
        this.remember(this.state.domain!, field(resp, "domain_record", "PUT", this.recordPath()));
        cli.output(`Updated ${spec.type} record ${this.state.fqdn} -> ${this.state.data}`);
    }

    override delete(): void {
        if (leaveAdopted(this.state.existing, `record ${this.state.fqdn}`, "delete")) {
            this.state.id = undefined;
            this.state.existing = undefined;
            return;
        }
        // Records a create whose answer was lost made, looked for a while:
        // what isn't found now is left behind.
        let lost = 0;
        if (this.state.create_sent != null) {
            const domain = this.state.domain ?? this.definition.domain;
            for (const r of findPending(this.state, recordLookup(domain, this.spec()), { looks: 9, delayMs: 10000 })) {
                if (r.id === this.state.id) continue;
                deleteIfExists(() => request("DELETE", `/v2/domains/${domain}/records/${r.id}`));
                lost++;
                cli.output(`Deleted record ${fqdn(domain, r.name)} (id ${r.id}), which a create whose answer was lost made`);
            }
            clearPending(this.state);
        }
        if (!this.state.id) {
            if (lost === 0) cli.output("No record in state; nothing to delete.");
        } else if (deleteIfExists(() => request("DELETE", this.recordPath()))) {
            cli.output(`Deleted record ${this.state.fqdn} (id ${this.state.id})`);
        } else {
            cli.output(`Record ${this.state.fqdn} not found (already deleted)`);
        }
        this.state.id = undefined;
        this.state.existing = undefined;
    }

    override checkReadiness(): boolean {
        if (this.state.create_sent != null) {
            // Only looks: a create is sent again only by an update.
            const domain = this.state.domain ?? this.definition.domain;
            let found: any[];
            try {
                found = findPending(this.state, recordLookup(domain, this.spec()));
            } catch (_e) {
                return false;
            }
            if (found.length === 0) {
                cli.output(`Record ${fqdn(domain, this.definition.name)} isn't listed yet; an update creates it again if it never is`);
                return false;
            }
            this.remember(domain, found[0]);
            this.state.existing = undefined;
            clearPending(this.state);
        }
        if (!this.state.id) return false;
        const r = this.read();
        if (!r) return false;
        this.remember(this.state.domain!, r);
        return true;
    }

    /**
     * Show the record as DigitalOcean has it
     */
    @action()
    info(_args?: Args) {
        if (!this.state.id) throw new Error("No record configured");
        const r = this.read();
        if (!r) throw new Error(`Record ${this.state.fqdn} (id ${this.state.id}) not found`);
        cli.output(`Record: ${r.type} ${fqdn(this.state.domain!, r.name)} -> ${r.data}`);
        cli.output(`TTL: ${r.ttl}`);
        cli.output(`ID: ${r.id}`);
    }
}
