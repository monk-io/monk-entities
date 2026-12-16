import { action } from "monkec/base";
import { ensureOwned, leaveAdopted } from "monkec-ts/resilience";
import cli from "cli";
import { CloudflareEntity, type CloudflareEntityDefinition, type CloudflareEntityState } from "./cloudflare-base.ts";

// ownership: state-only, a Pages custom domain has no tags, metadata or free-text field to hold a marker

/**
 * Definition interface for a Cloudflare Pages custom domain.
 * Binds a hostname to an existing Pages project. The DNS record pointing
 * to `<project>.pages.dev` is made separately (cloudflare-dns-record).
 * @see https://developers.cloudflare.com/api/resources/pages/subresources/projects/subresources/domains/methods/create/
 * @interface CloudflarePagesDomainDefinition
 */
export interface CloudflarePagesDomainDefinition extends CloudflareEntityDefinition {
  /** @description Pages project name; wire from a cloudflare-pages-project entity's state.id */
  project_name: string;
  /** @description Fully-qualified hostname to attach (e.g. `app.example.com`) */
  domain: string;
  /**
   * @description Detach the domain when the entity is deleted; false makes delete fail until it is set
   * @default true
   */
  allow_destructive_delete?: boolean;
}

/**
 * State interface for a Cloudflare Pages custom domain.
 * @interface CloudflarePagesDomainState
 */
export interface CloudflarePagesDomainState extends CloudflareEntityState {
  /** @description Domain name (its identifier) */
  id?: string;
  /** @description Project the domain is attached to */
  project_name?: string;
  /** @description Status reported by Cloudflare (initializing, pending, active, deactivated, blocked, error) */
  status?: string;
  /** @description Verification data returned by Cloudflare */
  verification_data?: any;
  /** @description Validation data returned by Cloudflare (method, status, error) */
  validation_data?: any;
  /** @description When the domain was attached (ISO-8601) */
  created_on?: string;
}

interface PagesDomain {
  id?: string;
  name: string;
  status?: string;
  verification_data?: { status?: string; error_message?: string } | null;
  validation_data?: { status?: string; method?: string; error_message?: string } | null;
  created_on?: string;
}

/**
 * @description Cloudflare Pages Custom Domain entity.
 *
 * Attaches a hostname to a Pages project. It is ready once Cloudflare
 * reports the domain `active`, which needs a DNS record pointing the
 * hostname at `<project>.pages.dev` (make it with `cloudflare-dns-record`).
 * A domain this entity didn't attach is refused unless `adopt: true`; an
 * adopted one is never changed or detached.
 *
 * ## Secrets
 * - Reads: `secret_ref` (default `cloudflare-api-token`) - needs Cloudflare Pages:Edit on the account
 *
 * ## Composition
 * - Wire `project_name` from a `cloudflare-pages-project` entity's state.id.
 * - Make the DNS record with `cloudflare-dns-record`: a CNAME to `<project>.pages.dev`.
 *
 * ## Delete posture
 * Deleting the entity detaches the domain it attached, and so does moving it
 * to another domain or project; with `allow_destructive_delete: false` both
 * are refused.
 * `allow_destructive_delete: false` makes delete fail on purpose, keeping the
 * domain and the entity's claim on it; `force-delete` detaches anyway.
 * Adopted domains are never detached.
 *
 * ## Actions
 * - `get-info` - the domain as Cloudflare has it
 * - `retry-validation` - asks Cloudflare to check the domain again
 * - `force-delete` - detaches the domain (refuses adopted domains)
 */
export class CloudflarePagesDomain extends CloudflareEntity<CloudflarePagesDomainDefinition, CloudflarePagesDomainState> {
  static readonly readiness = { period: 10, initialDelay: 2, attempts: 30 };

  override create(): void {
    const account = this.accountId();
    const { project_name: project, domain } = this.definition;
    const { resource, existing, created } = ensureOwned<PagesDomain>({
      find: () => this.getDomain(account, project, domain),
      create: () =>
        this.call<PagesDomain>("POST", `/accounts/${account}/pages/projects/${project}/domains`, { name: domain }, { once: true }),
      owner: this.path,
      adopt: this.definition.adopt,
      ownedBefore: !!this.state.id && this.state.id === domain && !this.state.existing,
      what: `Pages domain ${domain} of ${project}`,
    });
    this.state.existing = existing;
    this.state.project_name = project;
    this.record(resource);
    if (created) cli.output(`Attached Pages domain ${domain} to ${project}`);
  }

  override update(): void {
    const { project_name: project, domain } = this.definition;
    if (leaveAdopted(this.state.existing, `Pages domain ${domain}`, "update")) return;
    const account = this.accountId();
    const project0 = this.state.project_name ?? project;
    if (this.state.id && (this.state.id !== domain || project0 !== project)) {
      // Another domain or project: detach ours, then attach the new one,
      // unless detaching is turned off, as for delete.
      if (this.definition.allow_destructive_delete === false) {
        throw new Error(
          `Pages domain ${this.state.id} on ${project0} would be detached to move to ${domain} on ${project}, ` +
            `but allow_destructive_delete is false. Run the force-delete action first, or remove allow_destructive_delete: false`,
        );
      }
      this.remove(`/accounts/${account}/pages/projects/${project0}/domains/${this.state.id}`);
      cli.output(`Detached Pages domain ${this.state.id} from ${project0}`);
      this.state.id = undefined;
    }
    const current = this.state.id ? this.getDomain(account, project, domain) : undefined;
    if (!current) {
      // Detached outside Monk: attach it again.
      this.state.id = undefined;
      this.create();
      return;
    }
    this.state.project_name = project;
    this.record(current);
  }

  override delete(): void {
    const domain = this.state.id ?? this.definition.domain;
    if (leaveAdopted(this.state.existing, `Pages domain ${domain}`, "delete")) return;
    if (!this.state.id) {
      cli.output("Pages domain was never attached; nothing to delete");
      return;
    }
    if (this.definition.allow_destructive_delete === false) {
      throw new Error(
        `Pages domain ${domain} is kept: allow_destructive_delete is false. Remove it, or run the force-delete action, to detach the domain`
      );
    }
    this.detach(domain);
  }

  override checkReadiness(): boolean {
    if (!this.state.id) return false;
    const project = this.state.project_name ?? this.definition.project_name;
    const d = this.getDomain(this.accountId(), project, this.state.id);
    if (!d) return false;
    this.record(d);
    if (d.status === "active") return true;
    const why = d.validation_data?.error_message || d.verification_data?.error_message;
    cli.output(`Pages domain ${d.name} is ${d.status ?? "not active yet"}${why ? `: ${why}` : ""}`);
    return false;
  }

  @action("get-info")
  getInfo(): void {
    if (!this.state.id) {
      cli.output("No Pages domain yet");
      return;
    }
    const project = this.state.project_name ?? this.definition.project_name;
    const d = this.getDomain(this.accountId(), project, this.state.id);
    cli.output(JSON.stringify(d ?? { missing: true }, null, 2));
  }

  @action("retry-validation")
  retryValidation(): void {
    if (!this.state.id) {
      cli.output("No Pages domain yet");
      return;
    }
    const project = this.state.project_name ?? this.definition.project_name;
    const current = this.getDomain(this.accountId(), project, this.state.id);
    if (!current) {
      cli.output(`Pages domain ${this.state.id} is not attached to ${project}`);
      return;
    }
    this.record(current);
    if (current.status === "active") {
      cli.output(`Pages domain ${this.state.id} is active; nothing to validate again`);
      return;
    }
    const d = this.call<PagesDomain>("PATCH", `/accounts/${this.accountId()}/pages/projects/${project}/domains/${this.state.id}`, {});
    if (d) this.record(d);
    cli.output(`Asked Cloudflare to validate ${this.state.id} again; status: ${d?.status ?? "unknown"}`);
  }

  @action("force-delete")
  forceDelete(): void {
    const domain = this.state.id ?? this.definition.domain;
    if (leaveAdopted(this.state.existing, `Pages domain ${domain}`, "delete")) return;
    if (!this.state.id) {
      cli.output("No Pages domain to delete");
      return;
    }
    this.detach(domain);
  }

  private detach(domain: string): void {
    const project = this.state.project_name ?? this.definition.project_name;
    if (this.remove(`/accounts/${this.accountId()}/pages/projects/${project}/domains/${domain}`)) {
      cli.output(`Detached Pages domain ${domain} from ${project}`);
    } else {
      cli.output(`Pages domain ${domain} was already gone`);
    }
    this.state.id = undefined;
  }

  private getDomain(account: string, project: string, domain: string): PagesDomain | undefined {
    return this.getOrUndefined<PagesDomain>(`/accounts/${account}/pages/projects/${project}/domains/${domain}`);
  }

  private record(d: PagesDomain): void {
    this.state.id = d.name;
    this.state.status = d.status;
    this.state.verification_data = d.verification_data ?? undefined;
    this.state.validation_data = d.validation_data ?? undefined;
    this.state.created_on = d.created_on;
  }
}
