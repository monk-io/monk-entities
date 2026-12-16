import { action } from "monkec/base";
import { ensureOwned, leaveAdopted, OWNER_TAG } from "monkec-ts/resilience";
import cli from "cli";
import secret from "secret";
import { CloudflareEntity, type CloudflareEntityDefinition, type CloudflareEntityState } from "./cloudflare-base.ts";

// ownership: the tunnel's metadata carries {"monk.io/owner": "<path>"} (Cloudflare stores and returns it)

/** The secret the tunnel token goes to when the definition names none. */
const DEFAULT_TOKEN_SECRET = "cloudflare-tunnel-token";

/**
 * Definition interface for Cloudflare Tunnel entity.
 * Configures tunnel creation and token storage.
 * @see https://developers.cloudflare.com/api/resources/zero_trust/subresources/tunnels/subresources/cloudflared/
 * @interface CloudflareTunnelDefinition
 */
export interface CloudflareTunnelDefinition extends CloudflareEntityDefinition {
  /** @description Tunnel name, unique among the account's tunnels */
  name: string;
  /**
   * @description Config source for the tunnel ("cloudflare" or "local")
   * @default cloudflare
   */
  config_src?: "cloudflare" | "local";
  /**
   * @description Secret name to store the tunnel token; defaults to cloudflare-tunnel-token
   * @minLength 1
   * @maxLength 64
   */
  token_secret_ref?: string;
}

/**
 * State interface for Cloudflare Tunnel entity.
 * Contains runtime information about the tunnel.
 * @interface CloudflareTunnelState
 */
export interface CloudflareTunnelState extends CloudflareEntityState {
  /** @description Tunnel ID */
  id?: string;
  /** @description Tunnel name */
  name?: string;
  /** @description Current tunnel status (inactive, healthy, degraded, down) */
  status?: string;
  /** @description Secret name where the tunnel token is stored */
  token_secret_ref?: string;
  /** @description Tunnel domain for CNAME records (<tunnel-id>.cfargotunnel.com) */
  tunnel_domain?: string;
}

interface Tunnel {
  id: string;
  name: string;
  status?: string;
  deleted_at?: string | null;
  metadata?: Record<string, unknown> | null;
  connections?: unknown[];
  config_src?: string;
}

/**
 * @description Cloudflare Tunnel entity.
 * Creates and manages a Cloudflare Tunnel (cfd_tunnel) and keeps its
 * connector token in a Monk secret, which the `cloudflare/cloudflared`
 * runnable reads.
 *
 * A tunnel of the same name that someone else made is refused unless
 * `adopt: true`; an adopted tunnel is never changed or deleted (its token
 * is still written to the secret, so cloudflared can run it). Tunnels Monk
 * makes carry `{"monk.io/owner": "<entity path>"}` in their metadata.
 *
 * Deleting a tunnel first removes its connections (connectors still
 * attached), which Cloudflare requires.
 *
 * ## Secrets
 * - Reads: `secret_ref` (default `cloudflare-api-token`) - needs Cloudflare Tunnel:Edit on the account
 * - Writes: `token_secret_ref` (default `cloudflare-tunnel-token`) - the tunnel's connector token
 *
 * ## State Fields for Composition
 * - `state.id` - Tunnel ID for routing and config updates
 * - `state.tunnel_domain` - CNAME target (<tunnel-id>.cfargotunnel.com)
 * - `state.token_secret_ref` - Secret name where the token is stored
 *
 * ## Composing with Other Entities
 * Works with:
 * - `cloudflare/cloudflare-tunnel-application` - Publish applications through the tunnel
 * - `cloudflare/cloudflared` - Runs the connector with the token secret
 */
export class CloudflareTunnel extends CloudflareEntity<CloudflareTunnelDefinition, CloudflareTunnelState> {
  static readonly readiness = { period: 10, initialDelay: 2, attempts: 30 };

  override create(): void {
    const account = this.accountId();
    const name = this.definition.name;
    const { resource, existing } = ensureOwned<Tunnel>({
      find: () => this.findTunnel(account, name),
      create: () =>
        this.call<Tunnel>(
          "POST",
          `/accounts/${account}/cfd_tunnel`,
          { name, config_src: this.definition.config_src || "cloudflare", metadata: { [OWNER_TAG]: this.path } },
          { once: true }
        ),
      ownerOf: (t) => ownerOf(t),
      owner: this.path,
      adopt: this.definition.adopt,
      ownedBefore: !!this.state.id && !this.state.existing,
      what: `Cloudflare tunnel ${name}`,
    });
    this.state.existing = existing;
    this.record(resource);
    if (!existing) this.converge(account, resource);
    this.writeToken(account, resource.id);
  }

  override update(): void {
    const name = this.definition.name;
    const account = this.accountId();
    if (this.state.existing) {
      // An adopted tunnel isn't changed, but cloudflared still needs its token.
      leaveAdopted(this.state.existing, `Cloudflare tunnel ${name}`, "update");
      if (this.state.id) this.writeToken(account, this.state.id);
      return;
    }
    const current = this.state.id ? this.getTunnel(account, this.state.id) : undefined;
    if (!current) {
      // Gone (deleted outside Monk): make it again, with a new token.
      this.state.id = undefined;
      this.create();
      return;
    }
    this.record(current);
    this.converge(account, current);
    this.writeToken(account, current.id);
  }

  override delete(): void {
    const name = this.state.name ?? this.definition.name;
    if (leaveAdopted(this.state.existing, `Cloudflare tunnel ${name}`, "delete")) return;
    if (!this.state.id) {
      cli.output("Cloudflare tunnel was never created; nothing to delete");
      return;
    }
    const account = this.accountId();
    const current = this.getTunnel(account, this.state.id);
    if (!current) {
      cli.output(`Cloudflare tunnel ${name} was already gone`);
      this.state.id = undefined;
      return;
    }
    // Cloudflare refuses to delete a tunnel that still has connections.
    this.call("DELETE", `/accounts/${account}/cfd_tunnel/${this.state.id}/connections`);
    this.remove(`/accounts/${account}/cfd_tunnel/${this.state.id}`);
    cli.output(`Deleted Cloudflare tunnel ${name}`);
    this.state.id = undefined;
  }

  override checkReadiness(): boolean {
    if (!this.state.id) return false;
    const t = this.getTunnel(this.accountId(), this.state.id);
    if (!t) return false;
    if (t.status) this.state.status = t.status;
    // Ready once it exists: it connects when cloudflared runs with the token.
    return true;
  }

  @action("get-info")
  getInfo(): void {
    if (!this.state.id) {
      cli.output("No tunnel yet");
      return;
    }
    const t = this.getTunnel(this.accountId(), this.state.id);
    cli.output(JSON.stringify(t ?? { missing: true }, null, 2));
  }

  /** The live (not deleted) tunnel with this name, if any. */
  private findTunnel(account: string, name: string): Tunnel | undefined {
    const tunnels = this.list<Tunnel>(`/accounts/${account}/cfd_tunnel`, { name, is_deleted: false });
    const same = tunnels.filter((t) => t.name === name && !t.deleted_at);
    return same.find((t) => ownerOf(t) === this.path) ?? same[0];
  }

  /** The tunnel by ID; undefined when it isn't there or was deleted (Cloudflare keeps deleted tunnels, with deleted_at). */
  private getTunnel(account: string, id: string): Tunnel | undefined {
    const t = this.getOrUndefined<Tunnel>(`/accounts/${account}/cfd_tunnel/${id}`);
    return t && !t.deleted_at ? t : undefined;
  }

  /** Puts the definition's name and Monk's owner marker on one of our tunnels, if they differ. */
  private converge(account: string, current: Tunnel): void {
    const patch: Record<string, unknown> = {};
    if (current.name !== this.definition.name) patch.name = this.definition.name;
    if (ownerOf(current) !== this.path) patch.metadata = { ...(current.metadata ?? {}), [OWNER_TAG]: this.path };
    if (Object.keys(patch).length === 0) return;
    const updated = this.call<Tunnel>("PATCH", `/accounts/${account}/cfd_tunnel/${current.id}`, patch);
    this.record(updated);
    cli.output(`Updated Cloudflare tunnel ${this.definition.name}`);
  }

  /** Writes the tunnel's connector token to the token secret. The token is never kept in state. */
  private writeToken(account: string, id: string): void {
    const ref = this.definition.token_secret_ref || DEFAULT_TOKEN_SECRET;
    const res = this.call<unknown>("GET", `/accounts/${account}/cfd_tunnel/${id}/token`);
    const token = typeof res === "string" ? res : (res as any)?.token;
    if (!token) throw new Error(`Cloudflare returned no token for tunnel ${id}`);
    let current: string | undefined;
    try {
      current = secret.get(ref);
    } catch {
      current = undefined; // not set yet
    }
    if (current !== token) secret.set(ref, token);
    this.state.token_secret_ref = ref;
  }

  private record(t: Tunnel): void {
    this.state.id = t.id;
    this.state.name = t.name;
    this.state.status = t.status;
    this.state.tunnel_domain = `${t.id}.cfargotunnel.com`;
  }
}

function ownerOf(t: Tunnel): string | undefined {
  const v = t.metadata?.[OWNER_TAG];
  return typeof v === "string" ? v : undefined;
}
