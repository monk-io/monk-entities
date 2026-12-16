import { action } from "monkec/base";
import { ensureOwned, leaveAdopted } from "monkec-ts/resilience";
import cli from "cli";
import { CloudflareEntity, type CloudflareEntityDefinition, type CloudflareEntityState } from "./cloudflare-base.ts";

// ownership: state-only, the fallback origin is a zone setting with no field for a marker

/**
 * Cloudflare for SaaS fallback origin of a zone
 * @see https://developers.cloudflare.com/api/resources/custom_hostnames/subresources/fallback_origin/
 */
export interface CloudflareCustomHostnameFallbackOriginDefinition extends CloudflareEntityDefinition {
  /** @description SaaS zone ID; alternatively give zone_name */
  zone_id?: string;
  /** @description SaaS zone name (e.g. example.com); looked up when zone_id is left out */
  zone_name?: string;
  /** @description Fallback origin hostname, a proxied A, AAAA or CNAME record in the zone (e.g. proxy.example.com) */
  origin: string;
}

export interface CloudflareCustomHostnameFallbackOriginState extends CloudflareEntityState {
  /** @description Zone the fallback origin is set on */
  zone_id?: string;
  /** @description Fallback origin in use */
  origin?: string;
  /** @description Status Cloudflare reports (initializing, pending_deployment, active, ...) */
  status?: string;
  /** @description Errors Cloudflare reports for the fallback origin */
  errors?: string[];
}

interface FallbackOrigin {
  origin: string;
  status?: string;
  errors?: string[];
}

/**
 * @description Cloudflare for SaaS fallback origin.
 * The one origin per zone that custom hostnames without a custom origin
 * send their traffic to.
 *
 * A zone has one fallback origin, so a fallback origin that is already set
 * (by someone else, whatever its value) is refused unless `adopt: true`;
 * an adopted one is never changed or cleared. Monk knows the setting is its
 * own from its state only. Deleting the entity clears the fallback origin
 * it set.
 *
 * ## Secrets
 * - Reads: `secret_ref` (default `cloudflare-api-token`) — SSL and Certificates:Edit on the zone
 *
 * ## State Fields for Composition
 * - `state.origin` - The fallback origin
 * - `state.status` - Its status
 *
 * ## Composing with Other Entities
 * Works with:
 * - `cloudflare/cloudflare-dns-zone` - The SaaS zone
 * - `cloudflare/cloudflare-dns-record` - The proxied record the origin names
 * - `cloudflare/cloudflare-custom-hostname` - Hostnames that use it
 */
export class CloudflareCustomHostnameFallbackOrigin extends CloudflareEntity<
  CloudflareCustomHostnameFallbackOriginDefinition,
  CloudflareCustomHostnameFallbackOriginState
> {
  static readonly readiness = { period: 5, initialDelay: 1, attempts: 6 };
  static readonly deletion = { period: 5, attempts: 24 };

  override create(): void {
    const zoneId = this.resolveZone(this.definition.zone_id, this.definition.zone_name);
    const self = this;
    const { resource, existing, created } = ensureOwned<FallbackOrigin>({
      find: () => self.current(zoneId),
      create: () => self.put(zoneId),
      owner: this.path,
      adopt: this.definition.adopt,
      ownedBefore: !!this.state.origin && !this.state.existing,
      what: `fallback origin of zone ${this.definition.zone_name ?? zoneId}`,
    });
    this.state.existing = existing;
    this.state.zone_id = zoneId;
    this.record(resource);
    if (created) cli.output(`Set fallback origin ${resource.origin}`);
    // Ours from an earlier run, set to another origin: put the definition's back.
    else if (!existing && resource.origin !== this.definition.origin) this.record(this.put(zoneId));
  }

  override update(): void {
    const what = `fallback origin of zone ${this.definition.zone_name ?? this.definition.zone_id ?? this.state.zone_id}`;
    if (leaveAdopted(this.state.existing, what, "update")) return;
    const zoneId = this.resolveZone(this.definition.zone_id, this.definition.zone_name);
    if (this.state.zone_id && this.state.zone_id !== zoneId) {
      // Moved to another zone: set it there, then clear ours on the old one.
      const oldZone = this.state.zone_id;
      this.state.origin = undefined;
      this.create();
      this.remove(`/zones/${oldZone}/custom_hostnames/fallback_origin`);
      return;
    }
    const current = this.current(zoneId);
    if (!current) {
      // Cleared outside Monk: set it again.
      this.state.zone_id = zoneId;
      this.record(this.put(zoneId));
      cli.output(`Set fallback origin ${this.definition.origin} again`);
      return;
    }
    if (current.origin !== this.definition.origin) {
      this.record(this.put(zoneId));
      cli.output(`Changed fallback origin to ${this.definition.origin}`);
      return;
    }
    this.record(current);
  }

  override delete(): void {
    const what = `fallback origin ${this.state.origin ?? this.definition.origin}`;
    if (leaveAdopted(this.state.existing, what, "delete")) return;
    if (!this.state.origin || !this.state.zone_id) {
      cli.output("Fallback origin was never set; nothing to clear");
      return;
    }
    if (this.remove(`/zones/${this.state.zone_id}/custom_hostnames/fallback_origin`)) {
      cli.output(`Clearing ${what}`);
    } else {
      cli.output(`${what} was already cleared`);
    }
  }

  override checkDeleted(): boolean {
    if (this.state.existing || !this.state.origin || !this.state.zone_id) return true;
    // Cloudflare answers the DELETE with pending_deletion and clears it shortly after.
    const current = this.current(this.state.zone_id, true);
    if (current?.status === "pending_deletion") return false;
    this.state.origin = undefined;
    return true;
  }

  override checkReadiness(): boolean {
    if (!this.state.origin) return false;
    const zoneId = this.state.zone_id ?? this.resolveZone(this.definition.zone_id, this.definition.zone_name);
    const current = this.current(zoneId);
    if (!current) return false;
    this.record(current);
    return true;
  }

  @action("get-info")
  getInfo(): void {
    const zoneId = this.state.zone_id ?? this.resolveZone(this.definition.zone_id, this.definition.zone_name);
    const current = this.current(zoneId);
    cli.output(JSON.stringify(current ?? { missing: true }, null, 2));
  }

  /** The zone's fallback origin; undefined when none is set (or it is being cleared, unless withPending). */
  private current(zoneId: string, withPending = false): FallbackOrigin | undefined {
    const fo = this.getOrUndefined<FallbackOrigin>(`/zones/${zoneId}/custom_hostnames/fallback_origin`);
    if (!fo?.origin) return undefined;
    if (!withPending && fo.status === "pending_deletion") return undefined;
    return fo;
  }

  private put(zoneId: string): FallbackOrigin {
    return this.call<FallbackOrigin>("PUT", `/zones/${zoneId}/custom_hostnames/fallback_origin`, { origin: this.definition.origin });
  }

  private record(fo: FallbackOrigin): void {
    this.state.origin = fo.origin;
    this.state.status = fo.status;
    this.state.errors = fo.errors;
  }
}
