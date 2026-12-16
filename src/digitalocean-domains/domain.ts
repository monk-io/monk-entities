import { createOwned, ensureRecord, fqdn } from "./common.ts";
import { action, MonkEntity } from "monkec/base";
import type { Args } from "monkec/base";
import { deleteIfExists, httpFailure, leaveAdopted } from "monkec/resilience";
import { request, field, listAll, findPending, clearPending, FindCreated, PendingCreate } from "monkec/digitalocean";
import cli from "cli";

// ownership: state-only, a DigitalOcean domain has no tags, labels or
// free-text field to carry an owner marker; a domain found before the create
// is someone else's.

export interface DomainDefinition {
    /** @description Domain name (e.g., example.com) */
    name: string;
    /**
     * @description IP address for an A record on the domain itself, made
     * with the domain (optional; not applied to a domain that already exists)
     */
    ip_address?: string;
    /** @description Default TTL in seconds for records the add-*-record actions make (default: 1800) */
    ttl?: number;
    /**
     * @description Use a domain someone else made, as it is: it is left in
     * place on delete. Without it, a domain with this name that this entity
     * didn't make is refused
     */
    adopt?: boolean;
}

export interface DomainState extends PendingCreate {
    /**
     * @description Whether the domain is someone else's, adopted (adopt:
     * true), or recorded by an older version, which set it on every domain
     * (true, or unset). Such a domain is left in place on delete.
     */
    existing?: boolean;
    /** @description Domain name */
    name?: string;
    /** @description Domain TTL */
    ttl?: number;
    /** @description Zone file content */
    zone_file?: string;
    /**
     * @description The ip_address the domain was made with ("" for none);
     * unset for a domain that existed before, or state from older versions
     */
    ip_address?: string;
}

/**
 * @description DigitalOcean Domain entity.
 * Creates and manages domains in DigitalOcean DNS.
 * Domains are top-level DNS zones for managing DNS records.
 *
 * A domain that already exists and isn't this entity's is refused, unless
 * the definition sets `adopt: true`: then it is used as it is and left in
 * place on delete. A domain can't carry an owner marker, so only state tells
 * this entity's domain from someone else's. State from an older version
 * (`existing` set on every domain it made or found) counts as adopted: the
 * domain is left in place on delete.
 * A create whose response is lost is looked for (by the readiness check
 * and the next update) and never taken for someone else's: a domain has no
 * creation time, so one found while that create is pending is its own.
 *
 * ## Secrets
 * - Reads: none (authenticated via DigitalOcean provider)
 * - Writes: none
 *
 * ## State Fields for Composition
 * - `state.name` - Domain name (e.g., example.com)
 * - `state.ttl` - Default TTL for DNS records
 * - `state.zone_file` - Zone file content
 *
 * ## Composing with Other Entities
 * Works with:
 * - `digitalocean-domains/dns-record` - Create DNS records in this domain
 */
export class Domain extends MonkEntity<DomainDefinition, DomainState> {
    static readonly readiness = { period: 5, initialDelay: 1, attempts: 10 };

    /** The domain, or nothing if DigitalOcean has no domain by that name. */
    private findDomain(name: string): any {
        const path = `/v2/domains/${name}`;
        try {
            return field(request("GET", path), "domain", "GET", path);
        } catch (e) {
            if (httpFailure(e)?.status === 404) return undefined;
            throw e;
        }
    }

    private remember(domain: any): void {
        this.state.name = domain.name;
        this.state.ttl = domain.ttl;
        this.state.zone_file = domain.zone_file;
    }

    /** How a create is found: by name; one found while a create of it is pending is that create's (a domain has no creation time). */
    private lookup(name: string): FindCreated<any> {
        return { find: () => this.findDomain(name), owned: () => true };
    }

    /**
     * Updates aren't skipped while a create whose answer was lost is
     * pending: the update is what looks for it (and sends it again).
     */
    protected override isIdempotentUpdateEnabled(): boolean {
        return this.state.create_sent == null;
    }

    override create(): void {
        const name = this.definition.name;
        const body: any = { name };
        if (this.definition.ip_address) body.ip_address = this.definition.ip_address;
        const { made, existing } = createOwned(this.state, {
            what: `domain ${name}`,
            ...this.lookup(name),
            post: () => field(request("POST", "/v2/domains", body), "domain", "POST", "/v2/domains"),
        }, {
            owner: this.path,
            adopt: this.definition.adopt,
            ownedBefore: !!this.state.name && !this.state.existing,
        });
        if (made.pending) return;
        this.state.existing = existing || undefined;
        // A domain that existed before doesn't get the definition's ip_address.
        this.state.ip_address = existing ? undefined : (this.definition.ip_address || "");
        this.remember(made.resource);
        cli.output(existing
            ? `Adopted domain ${name}; it is left in place on delete`
            : `Created domain ${name}`);
    }

    override update(): void {
        if (leaveAdopted(this.state.existing, `domain ${this.state.name}`, "update")) return;
        if (this.state.create_sent != null || !this.state.name) {
            this.create();
            return;
        }
        // Domain names are case-insensitive (DigitalOcean answers them in
        // lower case), and may be written with a trailing dot.
        const norm = (n: string | undefined) => (n || "").toLowerCase().replace(/\.$/, "");
        if (norm(this.definition.name) !== norm(this.state.name)) {
            throw new Error(`Domain ${this.state.name}: the name can't change; delete the domain and create ${this.definition.name}`);
        }
        // The A record ip_address makes is only made with the domain; a
        // dns-record entity manages it after that. A changed ip_address (one
        // from an expression, say, whose target was made again) isn't
        // applied: it is said, not failed, as before.
        if (this.state.ip_address !== undefined && (this.definition.ip_address || "") !== this.state.ip_address) {
            cli.output(`Domain ${this.state.name}: ip_address changed (it was ${this.state.ip_address || "not set"}), but it is only used when the domain is made; ` +
                `the domain's A record is not changed. Manage it with a dns-record entity`);
        }
        // DigitalOcean has no domain update; records are managed on their own.
        const domain = this.findDomain(this.state.name);
        if (domain) this.remember(domain);
        cli.output(`Domain ${this.state.name} has nothing to update. Use dns-record entities to manage records.`);
    }

    override delete(): void {
        if (leaveAdopted(this.state.existing, `domain ${this.state.name}`, "delete")) {
            this.forget();
            return;
        }
        // A domain a create whose answer was lost made, looked for a while:
        // what isn't found now is left behind.
        let lost = 0;
        if (this.state.create_sent != null) {
            for (const d of findPending(this.state, this.lookup(this.definition.name), { looks: 9, delayMs: 10000 })) {
                if (d.name === this.state.name) continue;
                deleteIfExists(() => request("DELETE", `/v2/domains/${d.name}`));
                lost++;
                cli.output(`Deleted domain ${d.name}, which a create whose answer was lost made`);
            }
            clearPending(this.state);
        }
        if (!this.state.name) {
            if (lost === 0) cli.output("No domain name in state; nothing to delete.");
        } else if (deleteIfExists(() => request("DELETE", `/v2/domains/${this.state.name}`))) {
            cli.output(`Deleted domain: ${this.state.name}`);
        } else {
            cli.output(`Domain ${this.state.name} not found (already deleted)`);
        }
        this.forget();
    }

    private forget(): void {
        this.state.existing = undefined;
        this.state.name = undefined;
        this.state.ttl = undefined;
        this.state.zone_file = undefined;
        this.state.ip_address = undefined;
    }

    override checkReadiness(): boolean {
        if (this.state.create_sent != null) {
            // Only looks: a create is sent again only by an update.
            let found: any[];
            try {
                found = findPending(this.state, this.lookup(this.definition.name));
            } catch (_e) {
                return false;
            }
            if (found.length === 0) {
                cli.output(`Domain ${this.definition.name} isn't there yet; an update creates it again if it never is`);
                return false;
            }
            this.remember(found[0]);
            this.state.existing = undefined;
            clearPending(this.state);
        }
        if (!this.state.name) return false;
        const domain = this.findDomain(this.state.name);
        if (!domain) return false;
        this.remember(domain);
        return true;
    }

    private requireName(): string {
        if (!this.state.name) throw new Error("No domain configured");
        return this.state.name;
    }

    /**
     * Show domain information
     */
    @action()
    info(_args?: Args) {
        const name = this.requireName();
        const domain = this.findDomain(name);
        if (!domain) throw new Error(`Domain ${name} not found`);
        cli.output(`Domain: ${domain.name}`);
        cli.output(`TTL: ${domain.ttl}`);
        cli.output(`Zone file: ${domain.zone_file}`);
    }

    /**
     * List all DNS records for this domain
     */
    @action()
    records(_args?: Args) {
        const name = this.requireName();
        const records = listAll(`/v2/domains/${name}/records`, "domain_records");
        cli.output(`DNS Records for ${name}:`);
        if (records.length === 0) {
            cli.output("  No DNS records found");
        }
        for (const r of records) {
            cli.output(`  ${r.type} ${r.name || "@"} -> ${r.data} (TTL: ${r.ttl})`);
        }
    }

    private addRecord(type: string, name: string, data: string, ttl: number | undefined) {
        const domain = this.requireName();
        const { record, adopted } = ensureRecord(domain, {
            type, name, data, ttl: ttl || this.definition.ttl || 1800,
        }, this.path);
        cli.output(adopted
            ? `${type} record ${fqdn(domain, name)} -> ${data} already exists (id ${record.id})`
            : `Added ${type} record: ${fqdn(domain, name)} -> ${data} (id ${record.id})`);
        return record;
    }

    /**
     * Add an A record to the domain
     */
    @action("add-a-record")
    addARecord(args?: Args) {
        const name = args?.name as string;
        const ip = args?.ip as string;
        if (!name || !ip) {
            throw new Error("Usage: monk do <domain>/add-a-record --name=<record_name> --ip=<ip_address> [--ttl=<ttl>]");
        }
        return this.addRecord("A", name, ip, args?.ttl ? parseInt(args.ttl) : undefined);
    }

    /**
     * Add a CNAME record to the domain
     */
    @action("add-cname-record")
    addCNAME(args?: Args) {
        const name = args?.name as string;
        const target = args?.target as string;
        if (!name || !target) {
            throw new Error("Usage: monk do <domain>/add-cname-record --name=<record_name> --target=<target_domain> [--ttl=<ttl>]");
        }
        return this.addRecord("CNAME", name, target, args?.ttl ? parseInt(args.ttl) : undefined);
    }

    /**
     * List all domains in the account
     */
    @action("list-all-domains")
    listAllDomains(_args?: Args) {
        const domains = listAll("/v2/domains", "domains");
        cli.output("All domains in account:");
        if (domains.length === 0) {
            cli.output("  No domains found");
        }
        for (const d of domains) {
            cli.output(`  ${d.name} (TTL: ${d.ttl})`);
        }
    }
}
