import { action } from "monkec/base";
import { ensureOwned, leaveAdopted, isAmbiguous } from "monkec-ts/resilience";
import cli from "cli";
import { CloudflareEntity, type CloudflareEntityDefinition, type CloudflareEntityState } from "./cloudflare-base.ts";

// ownership: state-only, custom_metadata (the only free field) needs an Enterprise allocation: Cloudflare refuses it with error 1413 otherwise

/**
 * Cloudflare for SaaS custom hostname
 * @see https://developers.cloudflare.com/api/resources/custom_hostnames/
 */
export interface CloudflareCustomHostnameDefinition extends CloudflareEntityDefinition {
  /** @description SaaS zone ID; alternatively give zone_name */
  zone_id?: string;
  /** @description SaaS zone name (e.g. example.com); looked up when zone_id is left out */
  zone_name?: string;
  /** @description Tenant's vanity hostname (e.g. shop.customer.com) */
  hostname: string;
  /**
   * @description Certificate validation method
   * @default http
   */
  ssl_method?: "http" | "txt" | "email";
  /**
   * @description Certificate type; only DV is supported
   * @default dv
   */
  ssl_type?: "dv";
  /** @description SSL settings */
  ssl_settings?: {
    min_tls_version?: "1.0" | "1.1" | "1.2" | "1.3";
    http2?: "on" | "off";
    early_hints?: "on" | "off";
  };
  /** @description Origin to send this hostname's traffic to, instead of the zone's fallback origin */
  custom_origin_server?: string;
  /** @description SNI to send to the custom origin */
  custom_origin_sni?: string;
}

export interface CloudflareCustomHostnameState extends CloudflareEntityState {
  /** @description Custom hostname ID */
  id?: string;
  /** @description Zone the hostname is on */
  zone_id?: string;
  /** @description The hostname */
  hostname?: string;
  /** @description Hostname status (pending, active, blocked, moved, ...) */
  status?: string;
  /** @description Certificate status */
  ssl_status?: string;
  /** @description Certificate ID */
  ssl_id?: string;
  /** @description Verification errors Cloudflare reports */
  verification_errors?: string[];
  /** @description Custom origin in use */
  applied_custom_origin?: string;
}

interface CustomHostname {
  id: string;
  hostname: string;
  status?: string;
  ssl?: { id?: string; status?: string; method?: string; type?: string; settings?: Record<string, string> };
  custom_origin_server?: string;
  custom_origin_sni?: string;
  verification_errors?: string[];
}

/** Custom hostnames each zone gets free; each one past them costs HOSTNAME_PRICE a month. */
// https://developers.cloudflare.com/cloudflare-for-platforms/cloudflare-for-saas/plans/ (Free, Pro, Business plans)
const FREE_HOSTNAMES = 100;
const HOSTNAME_PRICE = 0.1;

/**
 * @description Cloudflare for SaaS custom hostname.
 * A tenant's vanity hostname on your SaaS zone, with a certificate
 * Cloudflare issues once the tenant's DNS points at the zone.
 *
 * A hostname that exists already and that this entity didn't create is
 * refused unless `adopt: true`; an adopted hostname is never changed or
 * deleted. Monk knows its own hostnames from its state only (Cloudflare's
 * custom_metadata, the only place for a marker, needs an Enterprise plan).
 *
 * Readiness means the hostname exists: certificate issuance waits on the
 * tenant's DNS, which Monk doesn't control. `get-info` shows `ssl_status`,
 * and `trigger-revalidation` asks Cloudflare to check again.
 *
 * ## Secrets
 * - Reads: `secret_ref` (default `cloudflare-api-token`) — SSL and Certificates:Edit on the zone
 *
 * ## State Fields for Composition
 * - `state.id` - Custom hostname ID
 * - `state.hostname` - The hostname
 * - `state.ssl_status` - Certificate status
 *
 * ## Composing with Other Entities
 * Works with:
 * - `cloudflare/cloudflare-dns-zone` - The SaaS zone
 * - `cloudflare/cloudflare-custom-hostname-fallback-origin` - Where hostnames without a custom origin go
 */
export class CloudflareCustomHostname extends CloudflareEntity<
  CloudflareCustomHostnameDefinition,
  CloudflareCustomHostnameState
> {
  static readonly readiness = { period: 5, initialDelay: 1, attempts: 6 };

  override create(): void {
    const zoneId = this.resolveZone(this.definition.zone_id, this.definition.zone_name);
    const hostname = this.definition.hostname;
    const self = this;
    const { resource, existing, created } = ensureOwned<CustomHostname>({
      find: () => self.findHostname(zoneId, hostname),
      create: () => self.call<CustomHostname>("POST", `/zones/${zoneId}/custom_hostnames`, self.payload(), { once: true }),
      owner: this.path,
      adopt: this.definition.adopt,
      ownedBefore: !!this.state.id && !this.state.existing,
      what: `custom hostname ${hostname}`,
    });
    this.state.existing = existing;
    this.state.zone_id = zoneId;
    this.record(resource);
    if (created) cli.output(`Created custom hostname ${hostname} (certificate ${resource.ssl?.status ?? "pending"})`);
    // One of ours found again (a create that failed partway): apply the definition.
    else if (!existing) this.converge(zoneId, resource);
  }

  override update(): void {
    const hostname = this.definition.hostname;
    if (leaveAdopted(this.state.existing, `custom hostname ${hostname}`, "update")) return;
    const zoneId = this.resolveZone(this.definition.zone_id, this.definition.zone_name);
    const oldZone = this.state.zone_id ?? zoneId;
    const current = this.state.id ? this.getOrUndefined<CustomHostname>(`/zones/${oldZone}/custom_hostnames/${this.state.id}`) : undefined;
    if (current && (oldZone !== zoneId || current.hostname !== hostname)) {
      // Another hostname or zone: make the new one, then remove ours.
      this.state.id = undefined;
      this.create();
      this.remove(`/zones/${oldZone}/custom_hostnames/${current.id}`);
      cli.output(`Removed custom hostname ${current.hostname}`);
      return;
    }
    if (!current) {
      // Gone (deleted outside Monk): make it again.
      this.state.id = undefined;
      this.create();
      return;
    }
    this.converge(zoneId, current);
  }

  override delete(): void {
    const hostname = this.state.hostname ?? this.definition.hostname;
    if (leaveAdopted(this.state.existing, `custom hostname ${hostname}`, "delete")) return;
    if (!this.state.id) {
      cli.output("Custom hostname was never created; nothing to delete");
      return;
    }
    const zoneId = this.zone();
    if (this.remove(`/zones/${zoneId}/custom_hostnames/${this.state.id}`)) {
      cli.output(`Deleted custom hostname ${hostname}`);
    } else {
      cli.output(`Custom hostname ${hostname} was already gone`);
    }
    this.state.id = undefined;
  }

  override checkReadiness(): boolean {
    if (!this.state.id) return false;
    const current = this.getOrUndefined<CustomHostname>(`/zones/${this.zone()}/custom_hostnames/${this.state.id}`);
    if (!current) return false;
    this.record(current);
    return true;
  }

  @action("get-info")
  getInfo(): void {
    if (!this.state.id) {
      cli.output("No custom hostname yet");
      return;
    }
    const current = this.getOrUndefined<CustomHostname>(`/zones/${this.zone()}/custom_hostnames/${this.state.id}`);
    if (current) this.record(current);
    cli.output(JSON.stringify(current ?? { missing: true }, null, 2));
  }

  @action("trigger-revalidation")
  triggerRevalidation(): void {
    const hostname = this.state.hostname ?? this.definition.hostname;
    if (!this.state.id) {
      cli.output("No custom hostname to revalidate");
      return;
    }
    if (this.state.existing) {
      cli.output(`Custom hostname ${hostname} was adopted (adopt: true); Monk doesn't change it`);
      return;
    }
    // Sending the ssl block again, unchanged, makes Cloudflare check DNS and
    // validation again.
    let r: CustomHostname;
    try {
      r = this.call<CustomHostname>("PATCH", `/zones/${this.zone()}/custom_hostnames/${this.state.id}`, {
        ssl: this.payload().ssl,
      });
    } catch (e) {
      if (!isAmbiguous(e)) throw e;
      // Sending it again would ask twice; say so instead, the user can run it again.
      cli.output(
        `Cloudflare's answer to the revalidation of ${hostname} was lost, so it may or may not have gone through. ` +
          "Check ssl_status with get-info, and run trigger-revalidation again if it hasn't changed."
      );
      return;
    }
    this.record(r);
    cli.output(`Asked Cloudflare to validate ${hostname} again (certificate ${r.ssl?.status ?? "unknown"})`);
  }

  @action("get-cost-estimate")
  getCostEstimate(): void {
    const c = this.monthlyCost();
    cli.output(`Cloudflare custom hostname ${this.definition.hostname}`);
    if (c.adopted) {
      cli.output("Adopted hostname: billed to whoever owns it, so Monk counts 0.");
    } else {
      cli.output(`  Hostnames on the zone: ${c.count} (first ${FREE_HOSTNAMES} free, then $${HOSTNAME_PRICE.toFixed(2)} each per month)`);
      cli.output(`  This hostname:         $${c.amount.toFixed(2)} per month`);
    }
    cli.output(
      "Notes: counts this hostname at the per-hostname rate once the zone has more than the free allowance. " +
        "Enterprise contracts price hostnames differently; that isn't reflected here."
    );
  }

  @action("costs")
  costs(): void {
    let amount = 0;
    let error: string | undefined;
    try {
      amount = this.monthlyCost().amount;
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    }
    const month: Record<string, string> = { amount: amount.toFixed(2), currency: "USD" };
    if (error) month.error = error;
    cli.output(JSON.stringify({ type: "cloudflare-custom-hostname", costs: { month } }));
  }

  private monthlyCost(): { amount: number; count: number; adopted: boolean } {
    if (this.state.existing) return { amount: 0, count: 0, adopted: true };
    if (!this.state.id) return { amount: 0, count: 0, adopted: false };
    const env = this.envelope<CustomHostname[]>("GET", `/zones/${this.zone()}/custom_hostnames`, undefined, { query: { per_page: 5 } });
    const count = env.result_info?.total_count ?? (Array.isArray(env.result) ? env.result.length : 0);
    return { amount: count > FREE_HOSTNAMES ? HOSTNAME_PRICE : 0, count, adopted: false };
  }

  /** The zone our hostname is on (state.zone_id; entities before Monk 4 didn't record it). */
  private zone(): string {
    if (!this.state.zone_id) this.state.zone_id = this.resolveZone(this.definition.zone_id, this.definition.zone_name);
    return this.state.zone_id;
  }

  /** The hostname this definition names, if it exists on the zone. */
  private findHostname(zoneId: string, hostname: string): CustomHostname | undefined {
    return this.list<CustomHostname>(`/zones/${zoneId}/custom_hostnames`, { hostname }).find((h) => h.hostname === hostname);
  }

  private payload(): { hostname: string; ssl: Record<string, unknown>; custom_origin_server?: string; custom_origin_sni?: string } {
    const d = this.definition;
    const ssl: Record<string, unknown> = { method: d.ssl_method ?? "http", type: d.ssl_type ?? "dv" };
    if (d.ssl_settings) ssl.settings = d.ssl_settings;
    const body: { hostname: string; ssl: Record<string, unknown>; custom_origin_server?: string; custom_origin_sni?: string } = {
      hostname: d.hostname,
      ssl,
    };
    if (d.custom_origin_server) body.custom_origin_server = d.custom_origin_server;
    if (d.custom_origin_sni) body.custom_origin_sni = d.custom_origin_sni;
    return body;
  }

  /** Puts the definition on one of our hostnames, if it differs (only what the definition sets). */
  private converge(zoneId: string, current: CustomHostname): void {
    const d = this.definition;
    const want = this.payload();
    const settings = d.ssl_settings ?? {};
    const have = current.ssl?.settings ?? {};
    const differs =
      (current.ssl?.method ?? "") !== want.ssl.method ||
      (current.ssl?.type ?? "") !== want.ssl.type ||
      Object.entries(settings).some(([k, v]) => v !== undefined && have[k] !== v) ||
      (want.custom_origin_server !== undefined && current.custom_origin_server !== want.custom_origin_server) ||
      (want.custom_origin_sni !== undefined && current.custom_origin_sni !== want.custom_origin_sni);
    if (!differs) return;
    const { hostname: _h, ...patch } = want;
    const updated = this.call<CustomHostname>("PATCH", `/zones/${zoneId}/custom_hostnames/${current.id}`, patch);
    this.record(updated);
    cli.output(`Updated custom hostname ${current.hostname}`);
  }

  private record(r: CustomHostname): void {
    this.state.id = r.id;
    this.state.hostname = r.hostname ?? this.state.hostname;
    this.state.status = r.status;
    this.state.ssl_status = r.ssl?.status;
    this.state.ssl_id = r.ssl?.id;
    this.state.verification_errors = r.verification_errors;
    this.state.applied_custom_origin = r.custom_origin_server;
  }
}
