import { action } from "monkec/base";
import { ensureOwned, leaveAdopted, ForeignResourceError } from "monkec-ts/resilience";
import cli from "cli";
import { CloudflareEntity, type CloudflareEntityDefinition, type CloudflareEntityState } from "./cloudflare-base.ts";

// ownership: state-only, Cloudflare zones carry no tags, labels or free-text field

/**
 * Cloudflare DNS Zone entity
 * @see https://developers.cloudflare.com/api/resources/zones/
 */
export interface CloudflareDNSZoneDefinition extends CloudflareEntityDefinition {
  /** @description Zone name (e.g. example.com) */
  name: string;
  /**
   * @description Zone type when Monk creates the zone (full or partial)
   * @default full
   */
  zone_type?: "full" | "partial";
  /**
   * @description Create the zone if the account has none by this name (Monk then deletes it with the entity). To use a zone you already have, set adopt: true instead
   */
  create?: boolean;
}

export interface CloudflareDNSZoneState extends CloudflareEntityState {
  /** @description Cloudflare zone ID */
  id?: string;
  /** @description Zone status (pending until the domain's name servers point at Cloudflare, then active) */
  status?: string;
  /** @description Zone name */
  name?: string;
  /** @description Name servers Cloudflare assigned; point the domain's registrar at these */
  name_servers?: string[];
}

interface Zone {
  id: string;
  name: string;
  status?: string;
  type?: string;
  name_servers?: string[];
  account?: { id?: string; name?: string };
  plan?: { name?: string; price?: number; currency?: string; frequency?: string };
}

/**
 * @description Cloudflare DNS Zone entity.
 * A zone that DNS records and other zone-scoped entities connect to.
 *
 * - A zone you already have: set `adopt: true`. Monk reads it (ID, status,
 *   name servers) but never changes or deletes it.
 * - A zone Monk should make: set `create: true`. Monk creates it when the
 *   account has none by this name, and deletes it when the entity is
 *   deleted.
 *
 * A zone that exists but that this entity didn't create is refused unless
 * `adopt: true`; a zone that doesn't exist is an error unless `create: true`.
 * Cloudflare zones carry no tags, so Monk knows a zone is its own from its
 * state only.
 *
 * ## Secrets
 * - Reads: `secret_ref` (default `cloudflare-api-token`) — Zone:Read; Zone:Edit to create or delete zones
 * - Reads: `cloudflare-account-id`, if set, when `account_id` is left out (create only); without either, the token's only account is used
 *
 * ## State Fields for Composition
 * - `state.id` - Zone ID for DNS record operations
 * - `state.name` - Domain name (e.g., example.com)
 * - `state.status` - Zone status (active, pending)
 * - `state.name_servers` - Cloudflare name servers for the domain
 *
 * ## Composing with Other Entities
 * Works with:
 * - `cloudflare/cloudflare-dns-record` - Create DNS records in this zone
 * - `cloudflare/cloudflare-custom-hostname` - Cloudflare for SaaS hostnames on this zone
 */
export class CloudflareDNSZone extends CloudflareEntity<CloudflareDNSZoneDefinition, CloudflareDNSZoneState> {
  static readonly readiness = { period: 10, initialDelay: 2, attempts: 30 };

  override create(): void {
    const name = this.definition.name;
    const what = `Cloudflare zone ${name}`;
    // self, not this, in the arrows: some Goja builds hand the catch below
    // `this` instead of the error otherwise.
    const self = this;
    let owned;
    try {
      owned = ensureOwned<Zone>({
        find: () => self.findZoneFull(name),
        create: () => {
          if (!self.definition.create) {
            throw new Error(
              `No Cloudflare zone ${name} that the API token can see. ` +
                `Set create: true to have Monk create it, or add the zone in Cloudflare and set adopt: true to use it.`
            );
          }
          return self.call<Zone>(
            "POST",
            "/zones",
            { name, account: { id: self.accountId() }, type: self.definition.zone_type ?? "full" },
            { once: true }
          );
        },
        owner: this.path,
        adopt: this.definition.adopt,
        ownedBefore: !!this.state.id && !this.state.existing,
        what,
      });
    } catch (e) {
      if (e instanceof ForeignResourceError) {
        throw new Error(
          `${what} exists already and was not created by this entity. To use a zone you already have, ` +
            `set adopt: true: Monk then reads it but never changes or deletes it.`
        );
      }
      throw e;
    }
    this.state.existing = owned.existing;
    this.record(owned.resource);
    if (owned.created) cli.output(`Created Cloudflare zone ${name}; point the domain at ${(owned.resource.name_servers ?? []).join(", ")}`);
  }

  override update(): void {
    const name = this.definition.name;
    if (leaveAdopted(this.state.existing, `Cloudflare zone ${name}`, "update")) return;
    if (!this.state.id) {
      this.create();
      return;
    }
    if (this.state.name && this.state.name !== name) {
      throw new Error(
        `The zone's name changed from ${this.state.name} to ${name}; a zone can't be renamed. ` +
          `Delete this entity (which deletes ${this.state.name}) and create one for ${name}.`
      );
    }
    const current = this.getOrUndefined<Zone>(`/zones/${this.state.id}`);
    if (!current) {
      // Deleted outside Monk: make it again (create says what to set if create is off).
      this.state.id = undefined;
      this.create();
      return;
    }
    const type = this.definition.zone_type ?? "full";
    if (current.type && current.type !== type) {
      this.record(this.call<Zone>("PATCH", `/zones/${current.id}`, { type }));
      cli.output(`Changed zone ${name} to type ${type}`);
      return;
    }
    this.record(current);
  }

  override delete(): void {
    const name = this.state.name ?? this.definition.name;
    if (leaveAdopted(this.state.existing, `Cloudflare zone ${name}`, "delete")) return;
    if (!this.state.id) {
      cli.output("Zone was never created; nothing to delete");
      return;
    }
    if (this.remove(`/zones/${this.state.id}`)) {
      cli.output(`Deleted Cloudflare zone ${name}`);
    } else {
      cli.output(`Cloudflare zone ${name} was already gone`);
    }
    this.state.id = undefined;
  }

  override checkReadiness(): boolean {
    if (!this.state.id) return false;
    const zone = this.getOrUndefined<Zone>(`/zones/${this.state.id}`);
    if (!zone) return false;
    this.state.status = zone.status;
    // A zone Monk just created stays pending until the registrar points at
    // Cloudflare's name servers; records can be made in it meanwhile.
    return zone.status === "active" || zone.status === "pending";
  }

  @action("get-info")
  getInfo(): void {
    if (!this.state.id) {
      cli.output("No zone yet");
      return;
    }
    const zone = this.getOrUndefined<Zone>(`/zones/${this.state.id}`);
    cli.output(JSON.stringify(zone ?? { missing: true }, null, 2));
  }

  @action("list-zones")
  listZones(): void {
    const zones = this.list<Zone>("/zones");
    cli.output(JSON.stringify(zones.map((z) => ({ id: z.id, name: z.name, status: z.status })), null, 2));
  }

  @action("get-cost-estimate")
  getCostEstimate(): void {
    const c = this.monthlyCost();
    cli.output(`Cloudflare zone ${this.definition.name}`);
    if (c.adopted) {
      cli.output("Adopted zone: its plan is billed to whoever owns it, so Monk counts 0.");
    } else {
      cli.output(`  Plan:   ${c.plan}`);
      cli.output(`  Total:  $${c.amount.toFixed(2)} per month`);
    }
    cli.output(
      "Notes: the plan's price is what Cloudflare reports for the zone (annual plans spread over 12 months). " +
        "Add-ons (Argo, Load Balancing, extra hostnames...) are billed separately and not included."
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
    cli.output(JSON.stringify({ type: "cloudflare-dns-zone", costs: { month } }));
  }

  /** The zone's plan price per month, from what Cloudflare reports; 0 for an adopted or absent zone. */
  private monthlyCost(): { amount: number; plan: string; adopted: boolean } {
    if (this.state.existing) return { amount: 0, plan: "adopted", adopted: true };
    if (!this.state.id) return { amount: 0, plan: "none", adopted: false };
    const zone = this.getOrUndefined<Zone>(`/zones/${this.state.id}`);
    const plan = zone?.plan;
    const price = typeof plan?.price === "number" ? plan.price : 0;
    const perMonth = plan?.frequency === "annual" ? price / 12 : plan?.frequency === "quarterly" ? price / 3 : price;
    return { amount: perMonth, plan: plan?.name ?? "unknown", adopted: false };
  }

  /** The zone with this name, as the API lists it (in the definition's account when it names one). */
  private findZoneFull(name: string): Zone | undefined {
    const query: Record<string, string> = { name };
    if (this.definition.account_id) query["account.id"] = this.definition.account_id;
    return this.list<Zone>("/zones", query).find((z) => z.name === name);
  }

  private record(z: Zone): void {
    this.state.id = z.id;
    this.state.name = z.name;
    this.state.status = z.status;
    this.state.name_servers = z.name_servers;
    if (z.account?.id) this.state.account_id = z.account.id;
  }
}
