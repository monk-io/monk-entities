import { action } from "monkec/base";
import { ensureOwned, leaveAdopted } from "monkec-ts/resilience";
import cli from "cli";
import { CloudflareEntity, type CloudflareEntityDefinition, type CloudflareEntityState } from "./cloudflare-base.ts";

// ownership: state-only, Workers custom domains have no tags, comment or other free-text field

/**
 * Definition interface for a Workers custom domain.
 * Attaches a Worker to a hostname: Cloudflare makes the DNS record and the
 * certificate, and sends all of the hostname's traffic to the Worker.
 * @see https://developers.cloudflare.com/api/resources/workers/subresources/domains/
 * @interface CloudflareWorkersCustomDomainDefinition
 */
export interface CloudflareWorkersCustomDomainDefinition extends CloudflareEntityDefinition {
  /** @description Hostname to attach the Worker to (e.g. api.example.com); must be in a zone of the account */
  hostname: string;
  /** @description Worker script (service) name that serves the hostname */
  service: string;
  /** @description Zone ID of the hostname; alternatively give zone_name, or neither to let Cloudflare pick the zone from the hostname */
  zone_id?: string;
  /** @description Zone name of the hostname (e.g. example.com) */
  zone_name?: string;
  /**
   * @description Worker environment
   * @default production
   */
  environment?: string;
}

/**
 * State interface for a Workers custom domain.
 * @interface CloudflareWorkersCustomDomainState
 */
export interface CloudflareWorkersCustomDomainState extends CloudflareEntityState {
  /** @description Custom domain ID */
  id?: string;
  /** @description Hostname */
  hostname?: string;
  /** @description Zone the hostname is in */
  zone_id?: string;
  /** @description Worker serving the hostname */
  service?: string;
}

interface Domain {
  id: string;
  hostname: string;
  service: string;
  environment?: string;
  zone_id?: string;
  zone_name?: string;
}

/**
 * @description Cloudflare Workers Custom Domain entity.
 * Attaches a Worker script to a hostname (`PUT /accounts/:account/workers/domains`).
 * Cloudflare makes the hostname's DNS record and certificate itself, and
 * removes them when the domain is detached.
 *
 * A hostname already attached to a Worker by someone else is refused
 * unless `adopt: true` (attaching would take it over); an adopted domain
 * is never changed or detached. Custom domains can't carry a marker, so
 * the entity knows its own by the ID in its state.
 *
 * ## Secrets
 * - Reads: `secret_ref` (defaults to `cloudflare-api-token`) — needs
 *   `Workers Scripts: Edit` on the account and `Workers Routes: Edit` / DNS on the zone.
 *
 * ## State Fields for Composition
 * - `state.id` — custom domain ID
 * - `state.hostname` — the hostname
 * - `state.zone_id` — the hostname's zone
 *
 * ## Composing with Other Entities
 * - `cloudflare/cloudflare-workers-script` — pass its `state.id` as `service`
 *
 * ## Actions
 * - `get-info` — the custom domain record
 */
export class CloudflareWorkersCustomDomain extends CloudflareEntity<
  CloudflareWorkersCustomDomainDefinition,
  CloudflareWorkersCustomDomainState
> {
  static readonly readiness = { period: 5, initialDelay: 1, attempts: 12 };

  override create(): void {
    const accountId = this.accountId();
    const hostname = this.definition.hostname;
    const { resource, existing } = ensureOwned<Domain>({
      find: () => this.findDomain(accountId, hostname),
      // Sent once: when its answer is lost, ensureOwned looks the hostname up instead.
      create: () => this.call<Domain>("PUT", `/accounts/${accountId}/workers/domains`, this.payload(), { once: true }),
      owner: this.path,
      adopt: this.definition.adopt,
      ownedBefore: !!this.state.id && !this.state.existing,
      what: `Workers custom domain ${hostname}`,
    });
    this.state.existing = existing;
    this.record(resource);
    if (!existing) this.converge(accountId, resource);
  }

  override update(): void {
    const hostname = this.definition.hostname;
    if (leaveAdopted(this.state.existing, `Workers custom domain ${hostname}`, "update")) return;
    const accountId = this.accountId();
    if (this.state.id && this.state.hostname && this.state.hostname !== hostname) {
      // Another hostname: attach that one, then detach ours.
      const oldId = this.state.id;
      this.state.id = undefined;
      this.create();
      this.remove(`/accounts/${accountId}/workers/domains/${oldId}`);
      return;
    }
    const current = this.state.id ? this.getOrUndefined<Domain>(`/accounts/${accountId}/workers/domains/${this.state.id}`) : undefined;
    if (!current) {
      // Detached outside Monk: attach it again.
      this.state.id = undefined;
      this.create();
      return;
    }
    this.converge(accountId, current);
  }

  override delete(): void {
    const hostname = this.state.hostname ?? this.definition.hostname;
    if (leaveAdopted(this.state.existing, `Workers custom domain ${hostname}`, "delete")) return;
    if (!this.state.id) {
      cli.output("Workers custom domain was never attached; nothing to delete");
      return;
    }
    if (this.remove(`/accounts/${this.accountId()}/workers/domains/${this.state.id}`)) {
      cli.output(`Detached Workers custom domain ${hostname}`);
    } else {
      cli.output(`Workers custom domain ${hostname} was already gone`);
    }
    this.state.id = undefined;
  }

  override checkReadiness(): boolean {
    if (!this.state.id) return false;
    return !!this.getOrUndefined<Domain>(`/accounts/${this.accountId()}/workers/domains/${this.state.id}`);
  }

  @action("get-info")
  getInfo(): void {
    if (!this.state.id) {
      cli.output("No custom domain yet");
      return;
    }
    const d = this.getOrUndefined<Domain>(`/accounts/${this.accountId()}/workers/domains/${this.state.id}`);
    cli.output(JSON.stringify(d ?? { missing: true }, null, 2));
  }

  private findDomain(accountId: string, hostname: string): Domain | undefined {
    return this.list<Domain>(`/accounts/${accountId}/workers/domains`, { hostname }).find((d) => d.hostname === hostname);
  }

  private payload(): Record<string, string> {
    const d = this.definition;
    const body: Record<string, string> = {
      hostname: d.hostname,
      service: d.service,
      environment: d.environment || "production",
    };
    if (d.zone_id) body.zone_id = d.zone_id;
    else if (d.zone_name) body.zone_name = d.zone_name;
    return body;
  }

  /** Re-attaches our domain when its Worker or environment differs from the definition. */
  private converge(accountId: string, current: Domain): void {
    const want = this.payload();
    if (current.service === want.service && (current.environment ?? "production") === want.environment) return;
    const updated = this.call<Domain>("PUT", `/accounts/${accountId}/workers/domains`, want);
    this.record(updated);
    cli.output(`Workers custom domain ${want.hostname} now serves Worker ${want.service}`);
  }

  private record(d: Domain): void {
    this.state.id = d.id;
    this.state.hostname = d.hostname;
    this.state.zone_id = d.zone_id ?? this.state.zone_id;
    this.state.service = d.service;
  }
}
