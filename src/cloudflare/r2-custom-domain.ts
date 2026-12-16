import { action } from "monkec/base";
import { ensureOwned, leaveAdopted, httpFailure } from "monkec-ts/resilience";
import cli from "cli";
import {
  CloudflareEntity,
  errorCodes,
  type CloudflareEntityDefinition,
  type CloudflareEntityState,
  type RequestOptions,
} from "./cloudflare-base.ts";

// ownership: state-only, R2 custom domains carry no tags, labels or free-text field to hold a marker

/**
 * Cloudflare R2 custom domain
 * @see https://developers.cloudflare.com/api/resources/r2/subresources/buckets/subresources/domains/subresources/custom/
 */
export interface CloudflareR2CustomDomainDefinition extends CloudflareEntityDefinition {
  /** @description Bucket the domain serves (e.g. a cloudflare-r2-bucket's state.id) */
  bucket: string;
  /** @description Jurisdiction the bucket lives in */
  jurisdiction?: "default" | "eu" | "fedramp";
  /** @description Hostname that serves the bucket: a full name like files.example.com, or a label of the zone */
  domain: string;
  /** @description Zone the hostname is in; alternatively give zone_name */
  zone_id?: string;
  /** @description Zone name (e.g. example.com); looked up when zone_id is left out */
  zone_name?: string;
  /**
   * @description Whether the domain serves the bucket
   * @default true
   */
  enabled?: boolean;
  /** @description Lowest TLS version the domain accepts */
  min_tls?: "1.0" | "1.1" | "1.2" | "1.3";
}

export interface CloudflareR2CustomDomainState extends CloudflareEntityState {
  /** @description The hostname */
  id?: string;
  /** @description Bucket it serves */
  bucket?: string;
  /** @description Zone the hostname is in */
  zone_id?: string;
  /** @description Whether the domain serves the bucket */
  enabled?: boolean;
  /** @description Certificate status (initializing, pending, active, ...) */
  ssl_status?: string;
  /** @description Hostname ownership status (pending, active, ...) */
  ownership_status?: string;
  /** @description https URL the bucket is served at */
  url?: string;
}

/** Cloudflare's code for a hostname another bucket (or a DNS record) has. */
const DOMAIN_IN_USE = 10052;

interface CustomDomain {
  domain: string;
  enabled?: boolean;
  minTLS?: string;
  zoneId?: string;
  zoneName?: string;
  status?: { ssl?: string; ownership?: string };
}

/**
 * @description Cloudflare R2 Custom Domain entity.
 * Serves an R2 bucket on a hostname of a Cloudflare zone; Cloudflare makes
 * the hostname's DNS record and certificate. A custom domain with the
 * definition's hostname on the bucket that this entity didn't create is
 * refused unless `adopt: true`; an adopted one is never changed or removed.
 * Ready once the hostname's ownership and certificate are active.
 *
 * ## Secrets
 * - Reads: `secret_ref` (default `cloudflare-api-token`) — needs Workers R2 Storage:Edit on the account and Zone:Read on the zone
 * - Reads: `cloudflare-account-id` when `account_id` is left out (optional)
 *
 * ## State Fields for Composition
 * - `state.id` - The hostname
 * - `state.url` - https URL the bucket is served at
 *
 * ## Composing with Other Entities
 * Works with:
 * - `cloudflare/cloudflare-r2-bucket` - The bucket it serves
 * - `cloudflare/cloudflare-dns-zone` - The zone the hostname is in
 *
 * ## Actions
 * - `get-info` - The custom domain as Cloudflare has it
 */
export class CloudflareR2CustomDomain extends CloudflareEntity<CloudflareR2CustomDomainDefinition, CloudflareR2CustomDomainState> {
  static readonly readiness = { period: 10, initialDelay: 5, attempts: 60 };

  override create(): void {
    const accountId = this.accountId();
    const zoneId = this.resolveZone(this.definition.zone_id, this.definition.zone_name);
    const bucket = this.definition.bucket;
    const domain = this.hostname();
    const { resource, existing } = ensureOwned<CustomDomain>({
      find: () => this.getDomain(accountId, bucket, domain),
      create: () => {
        const body: Record<string, unknown> = { domain, zoneId, enabled: this.definition.enabled !== false };
        if (this.definition.min_tls) body.minTLS = this.definition.min_tls;
        try {
          return this.call<CustomDomain>("POST", this.domainsPath(accountId, bucket), body, { ...this.scoped(), once: true });
        } catch (e) {
          const f = httpFailure(e);
          if (f && errorCodes(f.body).includes(DOMAIN_IN_USE)) {
            throw new Error(`${domain} is already in use (by another R2 bucket, or a DNS record of that name); choose another domain`);
          }
          throw e;
        }
      },
      owner: this.path,
      adopt: this.definition.adopt,
      ownedBefore: !!this.state.id && !this.state.existing && this.state.id === domain && this.state.bucket === bucket,
      what: `R2 custom domain ${domain} of bucket ${bucket}`,
    });
    this.state.existing = existing;
    this.state.bucket = bucket;
    this.state.zone_id = zoneId;
    this.record(resource);
    if (!existing) this.converge(accountId, bucket, resource);
  }

  override update(): void {
    const domain = this.hostname();
    const bucket = this.definition.bucket;
    if (leaveAdopted(this.state.existing, `R2 custom domain ${domain}`, "update")) return;
    const accountId = this.accountId();
    if (this.state.id && (this.state.id !== domain || this.state.bucket !== bucket)) {
      // Another hostname or bucket: remove ours, then make the new one.
      this.remove(`${this.domainsPath(accountId, this.state.bucket ?? bucket)}/${this.state.id}`, this.scoped());
      this.state.id = undefined;
      this.create();
      return;
    }
    const current = this.state.id ? this.getDomain(accountId, bucket, this.state.id) : undefined;
    if (!current) {
      // Gone (removed outside Monk): make it again.
      this.state.id = undefined;
      this.create();
      return;
    }
    this.record(current);
    this.converge(accountId, bucket, current);
  }

  override delete(): void {
    const domain = this.state.id ?? this.hostname();
    if (leaveAdopted(this.state.existing, `R2 custom domain ${domain}`, "delete")) return;
    if (!this.state.id || !this.state.bucket) {
      cli.output("R2 custom domain was never created; nothing to delete");
      return;
    }
    if (this.remove(`${this.domainsPath(this.accountId(), this.state.bucket)}/${this.state.id}`, this.scoped())) {
      cli.output(`Removed custom domain ${domain} from R2 bucket ${this.state.bucket}`);
    } else {
      cli.output(`Custom domain ${domain} was already gone`);
    }
    this.state.id = undefined;
  }

  override checkReadiness(): boolean {
    if (!this.state.id || !this.state.bucket) return false;
    const d = this.getDomain(this.accountId(), this.state.bucket, this.state.id);
    if (!d) return false;
    this.record(d);
    return d.status?.ownership === "active" && d.status?.ssl === "active";
  }

  @action("get-info")
  getInfo(): void {
    if (!this.state.id || !this.state.bucket) {
      cli.output("No custom domain yet");
      return;
    }
    const d = this.getDomain(this.accountId(), this.state.bucket, this.state.id);
    cli.output(JSON.stringify(d ?? { missing: true }, null, 2));
  }

  /** The hostname as Cloudflare keeps it: a bare label made full with zone_name. */
  private hostname(): string {
    return this.qualifiedName(this.definition.domain, this.definition.zone_id, this.definition.zone_name).toLowerCase();
  }

  private scoped(): RequestOptions {
    const j = this.definition.jurisdiction;
    return j && j !== "default" ? { headers: { "cf-r2-jurisdiction": j } } : {};
  }

  private domainsPath(accountId: string, bucket: string): string {
    return `/accounts/${accountId}/r2/buckets/${bucket}/domains/custom`;
  }

  private getDomain(accountId: string, bucket: string, domain: string): CustomDomain | undefined {
    return this.getOrUndefined<CustomDomain>(`${this.domainsPath(accountId, bucket)}/${domain}`, this.scoped());
  }

  /** Puts enabled and min_tls on one of our domains, if they differ. */
  private converge(accountId: string, bucket: string, current: CustomDomain): void {
    const enabled = this.definition.enabled !== false;
    const minTLS = this.definition.min_tls;
    const changed: string[] = [];
    if ((current.enabled ?? true) !== enabled) changed.push("enabled");
    if (minTLS && current.minTLS !== minTLS) changed.push("min_tls");
    if (!changed.length) return;
    const body: Record<string, unknown> = { enabled };
    if (minTLS) body.minTLS = minTLS;
    this.call("PUT", `${this.domainsPath(accountId, bucket)}/${current.domain}`, body, this.scoped());
    this.state.enabled = enabled;
    cli.output(`Updated R2 custom domain ${current.domain}: ${changed.join(", ")}`);
  }

  private record(d: CustomDomain): void {
    this.state.id = d.domain;
    this.state.enabled = d.enabled ?? this.state.enabled;
    if (d.zoneId) this.state.zone_id = d.zoneId;
    this.state.ssl_status = d.status?.ssl ?? this.state.ssl_status;
    this.state.ownership_status = d.status?.ownership ?? this.state.ownership_status;
    this.state.url = `https://${d.domain}`;
  }
}
