import { action } from "monkec/base";
import { ensureOwned, leaveAdopted, OWNER_TAG } from "monkec-ts/resilience";
import cli from "cli";
import { CloudflareEntity, isNotFound, type CloudflareEntityDefinition, type CloudflareEntityState } from "./cloudflare-base.ts";

// ownership: the CNAME record's comment carries "monk.io/owner=<path>", as cloudflare-dns-record's do;
// the tunnel's ingress rule is state-only (an ingress rule has no field for a marker), told by
// state.applied_hostname on state.tunnel_id.

/**
 * Definition interface for Cloudflare Tunnel Application entity.
 * Configures tunnel ingress and DNS for a published application.
 * @see https://developers.cloudflare.com/api/resources/zero_trust/subresources/tunnels/subresources/cloudflared/subresources/configurations/
 * @interface CloudflareTunnelApplicationDefinition
 */
export interface CloudflareTunnelApplicationDefinition extends CloudflareEntityDefinition {
  /** @description Tunnel ID to attach the application to (wire from cloudflare-tunnel's state.id) */
  tunnel_id: string;
  /** @description Public hostname for the application (e.g., app.example.com) */
  hostname: string;
  /** @description Origin service URL for the application (e.g., http://localhost:8001) */
  service: string;
  /** @description Zone ID for the CNAME record; alternatively give zone_name. Without either, no DNS record is made */
  zone_id?: string;
  /** @description Zone name for the CNAME record; looked up when zone_id is left out */
  zone_name?: string;
  /**
   * @description Whether the DNS record is proxied by Cloudflare
   * @default true
   */
  proxied?: boolean;
  /** @description Optional origin request settings for this hostname's ingress rule */
  origin_request?: Record<string, any>;
  /**
   * @description Catch-all ingress service for unmatched requests, used when the tunnel has no catch-all rule yet
   * @default http_status:404
   */
  catch_all_service?: string;
}

/**
 * State interface for Cloudflare Tunnel Application entity.
 * Contains runtime information about ingress and DNS record.
 * @interface CloudflareTunnelApplicationState
 */
export interface CloudflareTunnelApplicationState extends CloudflareEntityState {
  /** @description Tunnel whose ingress holds this application's rule */
  tunnel_id?: string;
  /** @description Application hostname */
  hostname?: string;
  /** @description Zone ID of the DNS record */
  zone_id?: string;
  /** @description DNS record ID */
  dns_record_id?: string;
  /** @description The DNS record was someone else's and adopted: Monk never changes or deletes it */
  dns_record_existing?: boolean;
  /** @description Hostname of the ingress rule this entity put on the tunnel */
  applied_hostname?: string;
  /** @description Zone of the DNS record this entity made */
  applied_zone_id?: string;
  /** @description Tunnel domain the CNAME points to */
  tunnel_domain?: string;
}

interface IngressRule {
  hostname?: string;
  path?: string;
  service: string;
  originRequest?: Record<string, any>;
}

interface TunnelConfig {
  config?: { ingress?: IngressRule[]; [k: string]: unknown } | null;
  version?: number;
}

interface DnsRecord {
  id: string;
  type: string;
  name: string;
  content?: string;
  proxied?: boolean;
  ttl?: number;
  comment?: string | null;
}

const MARKER = new RegExp(`${OWNER_TAG.replace(/[.]/g, "\\.")}=(\\S+)`);

/**
 * @description Cloudflare Tunnel Application entity.
 * Publishes a service through a Cloudflare Tunnel: adds an ingress rule for
 * its hostname to the tunnel's configuration, and a proxied CNAME record
 * pointing the hostname at the tunnel.
 *
 * The tunnel's ingress list is shared: the entity adds and removes only its
 * own hostname's rule and keeps every other rule and setting. A rule for
 * the hostname that the entity didn't put there, or a CNAME record of the
 * hostname without Monk's marker, is refused unless `adopt: true`; adopted
 * ones are never changed or deleted. CNAME records Monk makes carry
 * `monk.io/owner=<entity path>` in their comment.
 *
 * ## Secrets
 * - Reads: `secret_ref` (default `cloudflare-api-token`) - needs Cloudflare Tunnel:Edit on the account and DNS:Edit on the zone
 *
 * ## State Fields for Composition
 * - `state.hostname` - Public hostname for consumers
 * - `state.dns_record_id` - DNS record ID
 *
 * ## Composing with Other Entities
 * Works with:
 * - `cloudflare/cloudflare-tunnel` - Provides the tunnel ID (and the token cloudflared runs with)
 */
export class CloudflareTunnelApplication extends CloudflareEntity<
  CloudflareTunnelApplicationDefinition,
  CloudflareTunnelApplicationState
> {
  static readonly readiness = { period: 10, initialDelay: 2, attempts: 20 };

  override create(): void {
    const tunnelId = this.tunnelId();
    const account = this.accountId();
    const hostname = this.hostname();
    const rule = {
      owner: this.path,
      adopt: this.definition.adopt,
      ownedBefore: this.state.tunnel_id === tunnelId && this.state.applied_hostname === hostname && !this.state.existing,
      what: `ingress rule for ${hostname} on tunnel ${tunnelId}`,
    };

    // The rule has no field for a marker, so it goes on last: a step that
    // fails before it leaves no rule a rerun would take for someone else's.
    // One already there is checked first, so nothing is made for a rule
    // that is refused.
    const found = this.findRule(account, tunnelId, hostname);
    let existing = false;
    if (found) existing = ensureOwned<IngressRule>({ ...rule, find: () => found, create: () => found }).existing;
    this.state.tunnel_id = tunnelId;
    this.state.hostname = hostname;
    this.state.tunnel_domain = `${tunnelId}.cfargotunnel.com`;

    this.ensureRecord(hostname, tunnelId);

    if (!found) {
      existing = ensureOwned<IngressRule>({
        ...rule,
        find: () => this.findRule(account, tunnelId, hostname),
        create: () => this.putRule(account, tunnelId, hostname),
      }).existing;
    } else if (!existing) {
      this.convergeRule(account, tunnelId, hostname, found);
    }
    this.state.existing = existing;
    if (!existing) this.state.applied_hostname = hostname;
  }

  override update(): void {
    const tunnelId = this.tunnelId();
    const hostname = this.hostname();
    const account = this.accountId();
    const zoneId = this.zoneId();

    // Moved to another tunnel or hostname: take our old rule away first.
    if (this.state.tunnel_id && (this.state.tunnel_id !== tunnelId || this.state.hostname !== hostname)) {
      if (!this.state.existing && this.state.applied_hostname) {
        this.removeRule(account, this.state.tunnel_id, this.state.applied_hostname);
      }
      this.state.applied_hostname = undefined;
      this.state.existing = undefined;
      this.state.tunnel_id = undefined;
    }
    // Moved to another zone or hostname: take our old record away first.
    if (this.state.dns_record_id && (this.state.zone_id !== zoneId || this.state.hostname !== hostname)) {
      this.removeRecord();
    }
    if (!this.state.tunnel_id) {
      this.create();
      return;
    }

    if (!leaveAdopted(this.state.existing, `ingress rule for ${hostname}`, "update")) {
      // Put back if it was removed or changed outside Monk.
      this.convergeRule(account, tunnelId, hostname, this.findRule(account, tunnelId, hostname));
      this.state.applied_hostname = hostname;
    }
    this.ensureRecord(hostname, tunnelId);
  }

  override delete(): void {
    const hostname = this.state.hostname ?? this.definition.hostname;
    if (!leaveAdopted(this.state.existing, `ingress rule for ${hostname}`, "delete")) {
      if (this.state.tunnel_id && this.state.applied_hostname) {
        this.removeRule(this.accountId(), this.state.tunnel_id, this.state.applied_hostname);
        cli.output(`Removed ingress rule for ${this.state.applied_hostname} from tunnel ${this.state.tunnel_id}`);
      }
      this.state.applied_hostname = undefined;
    }
    this.removeRecord();
    this.state.tunnel_id = undefined;
  }

  override checkReadiness(): boolean {
    if (!this.state.tunnel_id || !this.state.hostname) return false;
    if (!this.findRule(this.accountId(), this.state.tunnel_id, this.state.hostname)) return false;
    if (this.state.dns_record_id && this.state.zone_id) {
      return !!this.getOrUndefined<DnsRecord>(`/zones/${this.state.zone_id}/dns_records/${this.state.dns_record_id}`);
    }
    return true;
  }

  @action("get-info")
  getInfo(): void {
    if (!this.state.tunnel_id || !this.state.hostname) {
      cli.output("No tunnel application yet");
      return;
    }
    const rule = this.findRule(this.accountId(), this.state.tunnel_id, this.state.hostname);
    const record =
      this.state.dns_record_id && this.state.zone_id
        ? this.getOrUndefined<DnsRecord>(`/zones/${this.state.zone_id}/dns_records/${this.state.dns_record_id}`)
        : undefined;
    cli.output(JSON.stringify({ ingress_rule: rule ?? { missing: true }, dns_record: record ?? null }, null, 2));
  }

  private tunnelId(): string {
    const id = this.definition.tunnel_id;
    if (!id) throw new Error("tunnel_id is empty; wire it from the cloudflare-tunnel entity's state.id");
    return id;
  }

  private hostname(): string {
    return this.fullName(this.definition.hostname, this.definition.zone_name);
  }

  /** The zone the CNAME goes in, or undefined when the definition names none. */
  private zoneId(): string | undefined {
    if (!this.definition.zone_id && !this.definition.zone_name) return undefined;
    // Looked up once per step.
    if (!this.zone) this.zone = this.resolveZone(this.definition.zone_id, this.definition.zone_name);
    return this.zone;
  }

  private zone?: string;

  // The tunnel's ingress configuration.

  private readConfig(account: string, tunnelId: string): TunnelConfig {
    return this.call<TunnelConfig>("GET", `/accounts/${account}/cfd_tunnel/${tunnelId}/configurations`) ?? {};
  }

  private writeConfig(account: string, tunnelId: string, current: TunnelConfig, ingress: IngressRule[]): void {
    // PUT replaces the whole configuration: keep everything else in it as it is.
    this.call("PUT", `/accounts/${account}/cfd_tunnel/${tunnelId}/configurations`, {
      config: { ...(current.config ?? {}), ingress },
    });
  }

  private findRule(account: string, tunnelId: string, hostname: string): IngressRule | undefined {
    return (this.readConfig(account, tunnelId).config?.ingress ?? []).find((r) => r?.hostname === hostname);
  }

  private wantRule(hostname: string): IngressRule {
    const rule: IngressRule = { hostname, service: this.definition.service };
    if (this.definition.origin_request) rule.originRequest = this.definition.origin_request;
    return rule;
  }

  /** Adds (or replaces) this hostname's rule, before the catch-all, keeping every other rule. */
  private putRule(account: string, tunnelId: string, hostname: string): IngressRule {
    const current = this.readConfig(account, tunnelId);
    const rules = (current.config?.ingress ?? []).filter((r) => r && r.hostname !== hostname);
    const catchAll = rules.findIndex((r) => !r.hostname && !r.path);
    const want = this.wantRule(hostname);
    if (catchAll >= 0) rules.splice(catchAll, 0, want);
    else rules.push(want, { service: this.definition.catch_all_service || "http_status:404" });
    this.writeConfig(account, tunnelId, current, rules);
    cli.output(`Put ingress rule for ${hostname} on tunnel ${tunnelId}`);
    return want;
  }

  /** Puts the definition on our rule, if it is missing or differs. */
  private convergeRule(account: string, tunnelId: string, hostname: string, current: IngressRule | undefined): void {
    const want = this.wantRule(hostname);
    if (
      current &&
      current.service === want.service &&
      !current.path &&
      JSON.stringify(current.originRequest ?? null) === JSON.stringify(want.originRequest ?? null)
    ) {
      return;
    }
    this.putRule(account, tunnelId, hostname);
  }

  /** Takes this hostname's rule out of the tunnel's ingress, leaving every other rule. */
  private removeRule(account: string, tunnelId: string, hostname: string): void {
    let current: TunnelConfig;
    try {
      current = this.readConfig(account, tunnelId);
    } catch (e) {
      // A tunnel that is gone has no rule left to take out.
      if (isNotFound(e)) return;
      throw e;
    }
    const rules = current.config?.ingress ?? [];
    const kept = rules.filter((r) => r && r.hostname !== hostname);
    if (kept.length === rules.length) return;
    this.writeConfig(account, tunnelId, current, kept);
  }

  // The CNAME record.

  private ensureRecord(hostname: string, tunnelId: string): void {
    const zoneId = this.zoneId();
    if (!zoneId) {
      this.state.zone_id = undefined;
      return;
    }
    const known = this.state.dns_record_id && this.state.zone_id === zoneId;
    if (known && this.state.dns_record_existing) {
      leaveAdopted(true, `DNS record CNAME ${hostname}`, "update");
      return;
    }
    const current = known ? this.getOrUndefined<DnsRecord>(`/zones/${zoneId}/dns_records/${this.state.dns_record_id}`) : undefined;
    if (current) {
      this.convergeRecord(zoneId, current, hostname, tunnelId);
      return;
    }
    const { resource, existing } = ensureOwned<DnsRecord>({
      find: () => this.findRecord(zoneId, hostname),
      create: () =>
        this.call<DnsRecord>("POST", `/zones/${zoneId}/dns_records`, this.recordPayload(hostname, tunnelId), { once: true }),
      ownerOf: (r) => r.comment?.match(MARKER)?.[1],
      owner: this.path,
      adopt: this.definition.adopt,
      ownedBefore: !!known && !this.state.dns_record_existing,
      what: `DNS record CNAME ${hostname}`,
    });
    this.state.dns_record_existing = existing;
    this.state.dns_record_id = resource.id;
    this.state.zone_id = zoneId;
    if (!existing) {
      this.state.applied_zone_id = zoneId;
      this.convergeRecord(zoneId, resource, hostname, tunnelId);
    }
  }

  private findRecord(zoneId: string, name: string): DnsRecord | undefined {
    const records = this.list<DnsRecord>(`/zones/${zoneId}/dns_records`, { type: "CNAME", name });
    const same = records.filter((r) => r.type === "CNAME" && r.name === name);
    return same.find((r) => r.comment?.match(MARKER)?.[1] === this.path) ?? same[0];
  }

  private recordPayload(hostname: string, tunnelId: string): Record<string, unknown> {
    return {
      type: "CNAME",
      name: hostname,
      content: `${tunnelId}.cfargotunnel.com`,
      proxied: typeof this.definition.proxied === "boolean" ? this.definition.proxied : true,
      ttl: 1,
      comment: `${OWNER_TAG}=${this.path}`,
    };
  }

  private convergeRecord(zoneId: string, current: DnsRecord, hostname: string, tunnelId: string): void {
    const want = this.recordPayload(hostname, tunnelId);
    if (
      current.name === want.name &&
      current.content === want.content &&
      current.proxied === want.proxied &&
      (current.comment ?? "") === want.comment
    ) {
      return;
    }
    this.call("PUT", `/zones/${zoneId}/dns_records/${current.id}`, want);
    cli.output(`Updated DNS record CNAME ${hostname}`);
  }

  /** Deletes our CNAME record; an adopted one is left as it is. */
  private removeRecord(): void {
    if (!this.state.dns_record_id || !this.state.zone_id) return;
    if (this.state.dns_record_existing) {
      leaveAdopted(true, `DNS record CNAME ${this.state.hostname ?? ""}`, "delete");
    } else if (this.remove(`/zones/${this.state.zone_id}/dns_records/${this.state.dns_record_id}`)) {
      cli.output(`Deleted DNS record CNAME ${this.state.hostname ?? ""}`);
    }
    this.state.dns_record_id = undefined;
    this.state.dns_record_existing = undefined;
    this.state.applied_zone_id = undefined;
  }
}
