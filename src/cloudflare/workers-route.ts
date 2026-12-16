import { action } from "monkec/base";
import { ensureOwned, leaveAdopted } from "monkec-ts/resilience";
import cli from "cli";
import { CloudflareEntity, type CloudflareEntityDefinition, type CloudflareEntityState } from "./cloudflare-base.ts";

// ownership: state-only, Workers routes have no tags, comment or other free-text field

/**
 * Definition interface for a Cloudflare Workers route.
 * Maps a URL pattern on a zone to a Worker script.
 * @see https://developers.cloudflare.com/api/resources/workers/subresources/routes/
 * @interface CloudflareWorkersRouteDefinition
 */
export interface CloudflareWorkersRouteDefinition extends CloudflareEntityDefinition {
  /** @description Zone ID that owns this route; alternatively give zone_name */
  zone_id?: string;
  /** @description Zone name (e.g. example.com); looked up when zone_id is left out */
  zone_name?: string;
  /** @description URL pattern (e.g., "example.com/api/*"); a zone has one route per pattern */
  route_pattern: string;
  /** @description Worker script name to bind to the pattern */
  script_name: string;
}

/**
 * State interface for a Cloudflare Workers route.
 * @interface CloudflareWorkersRouteState
 */
export interface CloudflareWorkersRouteState extends CloudflareEntityState {
  /** @description Route ID assigned by Cloudflare */
  id?: string;
  /** @description Zone the route is in */
  zone_id?: string;
  /** @description Route pattern */
  pattern?: string;
  /** @description Worker script the route sends requests to */
  script?: string;
}

interface Route {
  id: string;
  pattern: string;
  script?: string | null;
}

/**
 * @description Cloudflare Workers Route entity.
 * Binds a URL pattern on a zone to a Worker script.
 *
 * A zone holds one route per pattern. A route with the definition's
 * pattern that this entity didn't make is refused unless `adopt: true`;
 * an adopted route is never changed or deleted. Routes can't carry a
 * marker, so the entity knows its own route by the ID in its state.
 *
 * ## Secrets
 * - Reads: `secret_ref` (defaults to `cloudflare-api-token`) — needs
 *   `Workers Routes: Edit` on the zone.
 *
 * ## State Fields for Composition
 * - `state.id` — route ID
 * - `state.zone_id` — zone the route is in
 *
 * ## Actions
 * - `get-info` — fetch the route record
 */
export class CloudflareWorkersRoute extends CloudflareEntity<
  CloudflareWorkersRouteDefinition,
  CloudflareWorkersRouteState
> {
  static readonly readiness = { period: 5, initialDelay: 1, attempts: 6 };

  override create(): void {
    const zoneId = this.zone();
    const pattern = this.definition.route_pattern;
    const what = `Workers route ${pattern}`;
    const { resource, existing } = ensureOwned<Route>({
      find: () => this.findRoute(zoneId, pattern),
      create: () => this.call<Route>("POST", `/zones/${zoneId}/workers/routes`, this.payload(), { once: true }),
      owner: this.path,
      adopt: this.definition.adopt,
      ownedBefore: !!this.state.id && !this.state.existing,
      what,
    });
    this.state.existing = existing;
    this.state.zone_id = zoneId;
    this.record(resource);
    if (!existing) this.converge(zoneId, resource);
  }

  override update(): void {
    const pattern = this.definition.route_pattern;
    if (leaveAdopted(this.state.existing, `Workers route ${pattern}`, "update")) return;
    const zoneId = this.zone();
    if (this.state.id && this.state.zone_id && this.state.zone_id !== zoneId) {
      // Moved to another zone: make it there, then remove ours from the old one.
      const oldZone = this.state.zone_id;
      const oldId = this.state.id;
      this.state.id = undefined;
      this.create();
      this.remove(`/zones/${oldZone}/workers/routes/${oldId}`);
      return;
    }
    const current = this.state.id ? this.getOrUndefined<Route>(`/zones/${zoneId}/workers/routes/${this.state.id}`) : undefined;
    if (!current) {
      // Gone (deleted outside Monk): make it again.
      this.state.id = undefined;
      this.create();
      return;
    }
    this.converge(zoneId, current);
  }

  override delete(): void {
    const pattern = this.state.pattern ?? this.definition.route_pattern;
    if (leaveAdopted(this.state.existing, `Workers route ${pattern}`, "delete")) return;
    if (!this.state.id) {
      cli.output("Workers route was never created; nothing to delete");
      return;
    }
    const zoneId = this.state.zone_id ?? this.zone();
    if (this.remove(`/zones/${zoneId}/workers/routes/${this.state.id}`)) {
      cli.output(`Deleted Workers route ${pattern}`);
    } else {
      cli.output(`Workers route ${pattern} was already gone`);
    }
    this.state.id = undefined;
  }

  override checkReadiness(): boolean {
    if (!this.state.id) return false;
    const zoneId = this.state.zone_id ?? this.zone();
    return !!this.getOrUndefined<Route>(`/zones/${zoneId}/workers/routes/${this.state.id}`);
  }

  @action("get-info")
  getInfo(): void {
    if (!this.state.id) {
      cli.output("No route yet");
      return;
    }
    const zoneId = this.state.zone_id ?? this.zone();
    const route = this.getOrUndefined<Route>(`/zones/${zoneId}/workers/routes/${this.state.id}`);
    cli.output(JSON.stringify(route ?? { missing: true }, null, 2));
  }

  private zone(): string {
    return this.resolveZone(this.definition.zone_id, this.definition.zone_name);
  }

  private payload(): { pattern: string; script: string } {
    return { pattern: this.definition.route_pattern, script: this.definition.script_name };
  }

  /** The zone's route with this pattern (a zone has at most one). */
  private findRoute(zoneId: string, pattern: string): Route | undefined {
    return this.list<Route>(`/zones/${zoneId}/workers/routes`).find((r) => r.pattern === pattern);
  }

  /** Puts the definition on our route, if it differs. */
  private converge(zoneId: string, current: Route): void {
    const want = this.payload();
    if (current.pattern === want.pattern && (current.script ?? "") === want.script) return;
    const updated = this.call<Route>("PUT", `/zones/${zoneId}/workers/routes/${current.id}`, want);
    this.record(updated);
    cli.output(`Updated Workers route ${want.pattern} to Worker ${want.script}`);
  }

  private record(r: Route): void {
    this.state.id = r.id;
    this.state.pattern = r.pattern;
    this.state.script = r.script ?? undefined;
  }
}
