import { action } from "monkec/base";
import { ensureOwned, leaveAdopted } from "monkec-ts/resilience";
import cli from "cli";
import { CloudflareEntity, type CloudflareEntityDefinition, type CloudflareEntityState } from "./cloudflare-base.ts";

// ownership: state-only, Pages projects have no tags, metadata or free-text field to hold a marker

/**
 * Definition interface for a Cloudflare Pages project (direct-upload type).
 * Reserves the project by name in the account. Site code upload is
 * owned by the `cloudflare/wrangler-pages-deploy` runnable, not this entity.
 * @see https://developers.cloudflare.com/api/resources/pages/subresources/projects/methods/create/
 * @interface CloudflarePagesProjectDefinition
 */
export interface CloudflarePagesProjectDefinition extends CloudflareEntityDefinition {
  /** @description Pages project name (lowercase letters, digits and dashes); its identifier */
  name: string;
  /**
   * @description Production branch name; deploys to it are "production"
   * @default main
   */
  production_branch?: string;
  /**
   * @description Plain (non-secret) environment variables of the production
   * deployments, name to value. Secrets are pushed with wrangler at deploy
   * time, not stored here.
   */
  production_env_vars?: Record<string, string>;
  /** @description Plain (non-secret) environment variables of the preview deployments, name to value */
  preview_env_vars?: Record<string, string>;
  /**
   * @description If true, deleting the entity deletes the project (and its deployments); by default the project is left in place
   * @default false
   */
  allow_destructive_delete?: boolean;
}

/**
 * State interface for a Cloudflare Pages project.
 * @interface CloudflarePagesProjectState
 */
export interface CloudflarePagesProjectState extends CloudflareEntityState {
  /** @description Project name; its identifier (wrangler-pages-deploy's project-name) */
  id?: string;
  /** @description Cloudflare-assigned subdomain, e.g. `my-app.pages.dev` */
  subdomain?: string;
  /** @description Production branch reported by Cloudflare */
  production_branch?: string;
  /** @description When the project was created (ISO-8601) */
  created_on?: string;
  /** @description Custom domains bound to the project (managed by cloudflare-pages-domain) */
  domains?: string[];
  /** @description ID of the latest deployment, if any */
  latest_deployment_id?: string;
}

type EnvVars = Record<string, { type?: string; value?: string } | null>;

interface PagesProject {
  id?: string;
  name: string;
  subdomain?: string;
  production_branch?: string;
  created_on?: string;
  domains?: string[];
  latest_deployment?: { id?: string } | null;
  deployment_configs?: {
    production?: { env_vars?: EnvVars | null };
    preview?: { env_vars?: EnvVars | null };
  };
}

/**
 * @description Cloudflare Pages Project entity (direct-upload type).
 *
 * Makes a direct-upload Pages project that custom domains
 * (`cloudflare-pages-domain`) and deployments refer to. Site content is
 * uploaded by the `cloudflare/wrangler-pages-deploy` runnable. The
 * definition's production branch and plain environment variables are put
 * back when they're changed outside Monk; variables the definition doesn't
 * name are left alone.
 *
 * A project of the same name that this entity didn't make is refused unless
 * `adopt: true`; an adopted project is never changed or deleted.
 *
 * ## Secrets
 * - Reads: `secret_ref` (default `cloudflare-api-token`) - needs Cloudflare Pages:Edit on the account
 *
 * ## State Fields for Composition
 * - `state.id` - project name; pass to wrangler-pages-deploy as `project-name`
 *   and to `cloudflare-pages-domain` as `project_name`
 * - `state.subdomain` - the `<name>.pages.dev` host
 *
 * ## Delete posture
 * Like `r2-bucket` and `workers-script`: deleting the entity leaves the
 * project in place unless `allow_destructive_delete: true` is set or the
 * `force-delete` action is run. A project left in place this way is no
 * longer known to Monk: a new entity of the same name needs `adopt: true`.
 * Adopted projects are never deleted.
 *
 * ## Actions
 * - `get-info` - the project as Cloudflare has it
 * - `list-deployments` - recent deployments
 * - `force-delete` - deletes the project (refuses adopted projects)
 */
export class CloudflarePagesProject extends CloudflareEntity<CloudflarePagesProjectDefinition, CloudflarePagesProjectState> {
  static readonly readiness = { period: 5, initialDelay: 1, attempts: 12 };

  override create(): void {
    const account = this.accountId();
    const name = this.definition.name;
    const { resource, existing, created } = ensureOwned<PagesProject>({
      find: () => this.getProject(account, name),
      create: () =>
        this.call<PagesProject>(
          "POST",
          `/accounts/${account}/pages/projects`,
          { name, production_branch: this.branch(), ...this.deploymentConfigs(undefined) },
          { once: true }
        ),
      owner: this.path,
      adopt: this.definition.adopt,
      ownedBefore: !!this.state.id && !this.state.existing,
      what: `Pages project ${name}`,
    });
    this.state.existing = existing;
    this.record(resource);
    if (created) cli.output(`Created Pages project ${name} (${resource.subdomain ?? ""})`);
    // Found again (a create that failed partway, or made before), or the
    // create answer lacked the settings: bring it to the definition.
    if (!existing) this.converge(account, resource);
  }

  override update(): void {
    const name = this.definition.name;
    if (leaveAdopted(this.state.existing, `Pages project ${name}`, "update")) return;
    const account = this.accountId();
    if (this.state.id && this.state.id !== name) {
      // A project can't be renamed: make the new one; the old one stays as the delete posture says.
      cli.output(`Pages project name changed from ${this.state.id} to ${name}; making ${name}`);
      this.state.id = undefined;
    }
    const current = this.state.id ? this.getProject(account, this.state.id) : undefined;
    if (!current) {
      // Gone (deleted outside Monk): make it again.
      this.state.id = undefined;
      this.create();
      return;
    }
    this.record(current);
    this.converge(account, current);
  }

  override delete(): void {
    const name = this.state.id ?? this.definition.name;
    if (leaveAdopted(this.state.existing, `Pages project ${name}`, "delete")) return;
    if (!this.state.id) {
      cli.output("Pages project was never created; nothing to delete");
      return;
    }
    if (!this.definition.allow_destructive_delete) {
      cli.output(
        `Pages project ${name} is left in place (set allow_destructive_delete: true, or run force-delete, to delete it). ` +
          `Monk no longer manages it: an entity of the same name needs adopt: true to use it.`
      );
      this.state.id = undefined;
      return;
    }
    this.destroy(name);
  }

  override checkReadiness(): boolean {
    if (!this.state.id) return false;
    const p = this.getProject(this.accountId(), this.state.id);
    if (!p) return false;
    this.record(p);
    return true;
  }

  @action("get-info")
  getInfo(): void {
    if (!this.state.id) {
      cli.output("No Pages project yet");
      return;
    }
    const p = this.getProject(this.accountId(), this.state.id);
    cli.output(JSON.stringify(p ?? { missing: true }, null, 2));
  }

  @action("list-deployments")
  listDeployments(): void {
    if (!this.state.id) {
      cli.output("No Pages project yet");
      return;
    }
    const deployments = this.call<any[]>("GET", `/accounts/${this.accountId()}/pages/projects/${this.state.id}/deployments`) ?? [];
    cli.output(`${deployments.length} deployment(s)`);
    for (const d of deployments.slice(0, 20)) {
      const stage = d?.latest_stage?.name || "?";
      const status = d?.latest_stage?.status || "?";
      cli.output(`  - ${d.id} env=${d.environment} stage=${stage} status=${status} url=${d.url || ""}`);
    }
  }

  @action("force-delete")
  forceDelete(): void {
    const name = this.state.id ?? this.definition.name;
    if (leaveAdopted(this.state.existing, `Pages project ${name}`, "delete")) return;
    if (!this.state.id) {
      cli.output("No Pages project to delete");
      return;
    }
    this.destroy(name);
  }

  private destroy(name: string): void {
    if (this.remove(`/accounts/${this.accountId()}/pages/projects/${name}`)) {
      cli.output(`Deleted Pages project ${name}`);
    } else {
      cli.output(`Pages project ${name} was already gone`);
    }
    this.state.id = undefined;
  }

  private getProject(account: string, name: string): PagesProject | undefined {
    return this.getOrUndefined<PagesProject>(`/accounts/${account}/pages/projects/${name}`);
  }

  private branch(): string {
    return this.definition.production_branch || "main";
  }

  /**
   * The deployment_configs the definition's variables need on top of what
   * the project has: only variables that are missing or differ. Empty when
   * nothing needs changing.
   */
  private deploymentConfigs(current: PagesProject | undefined): { deployment_configs?: Record<string, { env_vars: EnvVars }> } {
    const out: Record<string, { env_vars: EnvVars }> = {};
    const envs: Array<["production" | "preview", Record<string, string> | undefined]> = [
      ["production", this.definition.production_env_vars],
      ["preview", this.definition.preview_env_vars],
    ];
    for (const [env, want] of envs) {
      if (!want) continue;
      const have = current?.deployment_configs?.[env]?.env_vars ?? {};
      const changed: EnvVars = {};
      for (const [k, v] of Object.entries(want)) {
        const h = have[k];
        if (!h || h.type === "secret_text" || h.value !== String(v)) changed[k] = { type: "plain_text", value: String(v) };
      }
      if (Object.keys(changed).length) out[env] = { env_vars: changed };
    }
    return Object.keys(out).length ? { deployment_configs: out } : {};
  }

  /** Puts the definition's branch and variables on one of our projects, if they differ. */
  private converge(account: string, current: PagesProject): void {
    const patch: Record<string, unknown> = { ...this.deploymentConfigs(current) };
    if ((current.production_branch ?? "") !== this.branch()) patch.production_branch = this.branch();
    if (Object.keys(patch).length === 0) return;
    const updated = this.call<PagesProject>("PATCH", `/accounts/${account}/pages/projects/${current.name}`, patch);
    if (updated) this.record(updated);
    cli.output(`Updated Pages project ${current.name}`);
  }

  private record(p: PagesProject): void {
    this.state.id = p.name;
    this.state.subdomain = p.subdomain;
    this.state.production_branch = p.production_branch;
    this.state.created_on = p.created_on;
    this.state.domains = p.domains ?? [];
    this.state.latest_deployment_id = p.latest_deployment?.id;
  }
}
