import { action } from "monkec/base";
import { ensureOwned, leaveAdopted, OWNER_TAG } from "monkec-ts/resilience";
import cli from "cli";
import { CloudflareEntity, type CloudflareEntityDefinition, type CloudflareEntityState } from "./cloudflare-base.ts";

// ownership: the record's comment carries "monk.io/owner=<path>" (comments exist on every plan; tags don't)

/**
 * Cloudflare DNS Record entity
 * @see https://developers.cloudflare.com/api/resources/dns/subresources/records/
 */
export interface CloudflareDNSRecordDefinition extends CloudflareEntityDefinition {
  /** @description Zone ID; alternatively give zone_name */
  zone_id?: string;
  /** @description Zone name (e.g. example.com); looked up when zone_id is left out */
  zone_name?: string;
  /** @description DNS record type (A, AAAA, CNAME, TXT, MX, NS, SRV, CAA, ...) */
  record_type: string;
  /** @description Record name: "@", a label like "www", or a full name like www.example.com */
  name: string;
  /** @description Record content (IP address, target, text, ...) */
  content?: string;
  /**
   * @description TTL in seconds (1 for automatic)
   * @default 1
   */
  ttl?: number;
  /** @description Whether Cloudflare proxies the record (A, AAAA and CNAME only) */
  proxied?: boolean;
  /** @description Priority (MX, SRV, URI) */
  priority?: number;
  /** @description Structured data for SRV, CAA, CERT, ... records */
  data?: Record<string, unknown>;
  /** @description A note kept on the record next to Monk's owner marker */
  comment?: string;
}

export interface CloudflareDNSRecordState extends CloudflareEntityState {
  /** @description Record ID */
  id?: string;
  /** @description Record ID as entities before Monk 4 recorded it (read once, then id) */
  record_id?: string;
  /** @description Zone the record is in */
  zone_id?: string;
  /** @description Full record name as Cloudflare stores it */
  name?: string;
  /** @description Record type */
  record_type?: string;
  /** @description Record content */
  content?: string;
  /** @description Whether Cloudflare proxies the record */
  proxied?: boolean;
}

interface DnsRecord {
  id: string;
  type: string;
  name: string;
  content?: string;
  ttl?: number;
  proxied?: boolean;
  priority?: number;
  data?: Record<string, unknown>;
  comment?: string | null;
}

/** Record types a name can have only one of. */
const SINGLETON = new Set(["CNAME"]);

const MARKER = new RegExp(`${OWNER_TAG.replace(/[.]/g, "\\.")}=(\\S+)`);

/**
 * @description Cloudflare DNS Record entity.
 * Creates and manages a DNS record in a Cloudflare zone.
 *
 * A record someone else made (same type and name, and same content, or any
 * CNAME of that name) is refused unless `adopt: true`; an adopted record is
 * never changed or deleted. Records Monk makes carry
 * `monk.io/owner=<entity path>` in their comment.
 *
 * ## Secrets
 * - Reads: `secret_ref` (default `cloudflare-api-token`) — needs DNS:Edit on the zone
 *
 * ## State Fields for Composition
 * - `state.id` - DNS record ID
 * - `state.name` - Full record name (e.g. www.example.com)
 * - `state.zone_id` - Zone the record is in
 *
 * ## Composing with Other Entities
 * Works with:
 * - `cloudflare/cloudflare-dns-zone` - The zone the record is in
 */
export class CloudflareDNSRecord extends CloudflareEntity<CloudflareDNSRecordDefinition, CloudflareDNSRecordState> {
  static readonly readiness = { period: 5, initialDelay: 1, attempts: 20 };

  override create(): void {
    if (!this.state.id && this.state.record_id) this.state.id = this.state.record_id;
    const zoneId = this.resolveZone(this.definition.zone_id, this.definition.zone_name);
    const name = this.qualifiedName(this.definition.name, this.definition.zone_id, this.definition.zone_name);
    const what = `DNS record ${this.definition.record_type} ${name}`;
    const { resource, existing } = ensureOwned<DnsRecord>({
      find: () => this.findRecord(zoneId, name),
      create: () => this.call<DnsRecord>("POST", `/zones/${zoneId}/dns_records`, this.payload(name), { once: true }),
      ownerOf: (r) => r.comment?.match(MARKER)?.[1],
      owner: this.path,
      adopt: this.definition.adopt,
      ownedBefore: !!this.state.id && !this.state.existing,
      what,
    });
    this.state.existing = existing;
    this.state.zone_id = zoneId;
    this.record(resource);
    // A record of ours found again (a create that failed partway, or made
    // before it carried a marker) gets the definition applied.
    if (!existing) this.converge(zoneId, resource, name);
  }

  override update(): void {
    const name = this.qualifiedName(this.definition.name, this.definition.zone_id, this.definition.zone_name);
    if (leaveAdopted(this.state.existing, `DNS record ${this.definition.record_type} ${name}`, "update")) return;
    const zoneId = this.resolveZone(this.definition.zone_id, this.definition.zone_name);
    if (this.state.id && this.state.zone_id && this.state.zone_id !== zoneId) {
      // Moved to another zone: make it there, then remove ours from the old one.
      const oldZone = this.state.zone_id;
      const oldId = this.state.id;
      this.state.id = undefined;
      this.create();
      this.remove(`/zones/${oldZone}/dns_records/${oldId}`);
      return;
    }
    const current = this.state.id ? this.getOrUndefined<DnsRecord>(`/zones/${zoneId}/dns_records/${this.state.id}`) : undefined;
    if (!current) {
      // Gone (deleted outside Monk): make it again.
      this.state.id = undefined;
      this.create();
      return;
    }
    this.converge(zoneId, current, name);
  }

  override delete(): void {
    const name = this.state.name ?? this.definition.name;
    if (leaveAdopted(this.state.existing, `DNS record ${this.definition.record_type} ${name}`, "delete")) return;
    if (!this.state.id || !this.state.zone_id) {
      cli.output("DNS record was never created; nothing to delete");
      return;
    }
    if (this.remove(`/zones/${this.state.zone_id}/dns_records/${this.state.id}`)) {
      cli.output(`Deleted DNS record ${name}`);
    } else {
      cli.output(`DNS record ${name} was already gone`);
    }
    this.state.id = undefined;
  }

  override checkReadiness(): boolean {
    if (!this.state.id || !this.state.zone_id) return false;
    return !!this.getOrUndefined<DnsRecord>(`/zones/${this.state.zone_id}/dns_records/${this.state.id}`);
  }

  @action("get-info")
  getInfo(): void {
    if (!this.state.id || !this.state.zone_id) {
      cli.output("No DNS record yet");
      return;
    }
    const rec = this.getOrUndefined<DnsRecord>(`/zones/${this.state.zone_id}/dns_records/${this.state.id}`);
    cli.output(JSON.stringify(rec ?? { missing: true }, null, 2));
  }

  /** The record this definition names, if one exists. */
  private findRecord(zoneId: string, name: string): DnsRecord | undefined {
    const type = this.definition.record_type.toUpperCase();
    const records = this.list<DnsRecord>(`/zones/${zoneId}/dns_records`, { type, name });
    const same = records.filter((r) => r.type === type && r.name === name);
    return (
      same.find((r) => r.comment?.match(MARKER)?.[1] === this.path) ??
      same.find((r) => this.definition.content !== undefined && r.content === this.definition.content) ??
      (SINGLETON.has(type) ? same[0] : undefined)
    );
  }

  /** The comment a record of ours carries: the definition's note and the owner marker. */
  private comment(): string {
    const marker = `${OWNER_TAG}=${this.path}`;
    return this.definition.comment ? `${this.definition.comment} ${marker}` : marker;
  }

  private payload(name: string): Record<string, unknown> {
    const d = this.definition;
    const body: Record<string, unknown> = {
      type: d.record_type.toUpperCase(),
      name,
      ttl: typeof d.ttl === "number" ? d.ttl : 1,
      comment: this.comment(),
    };
    if (d.content !== undefined && d.content !== "") body.content = d.content;
    if (typeof d.proxied === "boolean") body.proxied = d.proxied;
    if (typeof d.priority === "number") body.priority = d.priority;
    if (d.data) body.data = d.data;
    return body;
  }

  /** Puts the definition on one of our records, if it differs. */
  private converge(zoneId: string, current: DnsRecord, name: string): void {
    const want = this.payload(name);
    const differs =
      current.type !== want.type ||
      current.name !== want.name ||
      (want.content !== undefined && current.content !== want.content) ||
      (current.ttl ?? 1) !== want.ttl ||
      (want.proxied !== undefined && current.proxied !== want.proxied) ||
      (want.priority !== undefined && current.priority !== want.priority) ||
      (want.data !== undefined && JSON.stringify(current.data ?? {}) !== JSON.stringify(want.data)) ||
      (current.comment ?? "") !== want.comment;
    if (!differs) return;
    const updated = this.call<DnsRecord>("PUT", `/zones/${zoneId}/dns_records/${current.id}`, want);
    this.record(updated);
    cli.output(`Updated DNS record ${name}`);
  }

  private record(r: DnsRecord): void {
    this.state.id = r.id;
    this.state.name = r.name;
    this.state.record_type = r.type;
    this.state.content = r.content;
    this.state.proxied = r.proxied;
  }
}
