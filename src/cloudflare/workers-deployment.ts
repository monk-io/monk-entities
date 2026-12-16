import { action } from "monkec/base";
import { ensureOwned, leaveAdopted, httpFailure } from "monkec-ts/resilience";
import tasks from "tasks";
import blobs from "blobs";
import cli from "cli";
import crypto from "crypto";
import secret from "secret";
import {
  CloudflareEntity,
  DEFAULT_TOKEN_SECRET,
  errorCodes,
  scriptOwner,
  workerUsageCost,
  PRICE_PER_MILLION_REQUESTS,
  PRICE_PER_MILLION_CPU_MS,
  type WorkerScript,
  type CloudflareEntityDefinition,
  type CloudflareEntityState,
} from "./cloudflare-base.ts";
import {
  deploySpec,
  step,
  active,
  taskName,
  blobRef,
  validate,
  driftedVersions,
  TASK_PREFIX,
  IMAGE,
  WRANGLER_VERSION,
  type WranglerConfig,
} from "./workers-deploy.ts";

// ownership: the script's tags carry "monk.io/owner=<path>" (set in the stub's upload metadata before the first deploy; wrangler deploy keeps them)

/**
 * An R2 bucket binding.
 * @interface DeploymentR2Binding
 */
export interface DeploymentR2Binding {
  /** @description Binding name the Worker reads it as (env.<name>) */
  name: string;
  /** @description Bucket name (cloudflare-r2-bucket's state.id) */
  bucket_name: string;
}

/**
 * A KV namespace binding.
 * @interface DeploymentKvBinding
 */
export interface DeploymentKvBinding {
  /** @description Binding name */
  name: string;
  /** @description Namespace ID (cloudflare-kv-namespace's state.id) */
  namespace_id: string;
}

/**
 * A D1 database binding.
 * @interface DeploymentD1Binding
 */
export interface DeploymentD1Binding {
  /** @description Binding name */
  name: string;
  /** @description Database name (cloudflare-d1-database's state.name) */
  database_name: string;
  /** @description Database ID (cloudflare-d1-database's state.id) */
  database_id: string;
}

/**
 * A Hyperdrive config binding.
 * @interface DeploymentHyperdriveBinding
 */
export interface DeploymentHyperdriveBinding {
  /** @description Binding name */
  name: string;
  /** @description Hyperdrive config ID (cloudflare-hyperdrive-config's state.id) */
  id: string;
}

/**
 * A queue producer binding.
 * @interface DeploymentQueueBinding
 */
export interface DeploymentQueueBinding {
  /** @description Binding name */
  name: string;
  /** @description Queue name */
  queue_name: string;
}

/**
 * A Durable Object binding.
 * @interface DeploymentDurableObjectBinding
 */
export interface DeploymentDurableObjectBinding {
  /** @description Binding name */
  name: string;
  /** @description Durable Object class */
  class_name: string;
  /** @description Worker that defines the class, when it is another Worker */
  script_name?: string;
}

/**
 * A route to the Worker.
 * @interface DeploymentRoute
 */
export interface DeploymentRoute {
  /** @description Route pattern (e.g. api.example.com/*), or the hostname for a custom domain */
  pattern: string;
  /** @description Zone the route is in, by name */
  zone_name?: string;
  /** @description Zone the route is in, by ID */
  zone_id?: string;
  /** @description The pattern is a hostname the Worker serves as a custom domain */
  custom_domain?: boolean;
}

/**
 * A Cloudflare Container the Worker runs behind a Durable Object class.
 * @interface DeploymentContainer
 */
export interface DeploymentContainer {
  /** @description Durable Object class the container runs behind; the Worker's main module exports it */
  class_name: string;
  /**
   * @description default (Cloudflare schedules instances; give image, instance_type, max_instances) or durable_object (the Durable Object manages its container; give images)
   * @default default
   */
  scheduling_policy?: string;
  /** @description default policy: registry image reference (registry.cloudflare.com/..., docker.io/..., ECR, Artifact Registry); not a Dockerfile */
  image?: string;
  /** @description durable_object policy: named images, each pinned by digest in the managed registry (registry.cloudflare.com/<account>/<repo>@sha256:...) */
  images?: Record<string, string>;
  /** @description default policy: lite, basic, standard-1..4; or give vcpu, memory_mib and disk_mb */
  instance_type?: string;
  /** @description default policy: custom instance vCPUs */
  vcpu?: number;
  /** @description default policy: custom instance memory, MiB */
  memory_mib?: number;
  /** @description default policy: custom instance disk, MB */
  disk_mb?: number;
  /** @description default policy: most instances the application may run */
  max_instances?: number;
  /** @description Application name (default <script>-<class_name>, lower case) */
  name?: string;
  /** @description Durable Object binding to add for the class (env.<binding>) */
  binding?: string;
}

/**
 * Definition interface for a Worker deployed from a Monk blob with wrangler.
 * @see https://developers.cloudflare.com/workers/wrangler/configuration/
 * @interface CloudflareWorkersDeploymentDefinition
 */
export interface CloudflareWorkersDeploymentDefinition extends CloudflareEntityDefinition {
  /** @description Worker script name */
  script_name: string;
  /** @description Blob with the Worker's source or built bundle, as a MANIFEST's BLOBS line loads it: blobs://worker */
  source_blob: string;
  /**
   * @description Directory inside the blob to deploy from
   * @default .
   */
  deploy_dir?: string;
  /** @description Entry module, relative to deploy_dir (e.g. src/index.js) */
  main: string;
  /** @description Compatibility date (e.g. 2025-04-01) */
  compatibility_date: string;
  /** @description Compatibility flags (e.g. [nodejs_compat]) */
  compatibility_flags?: string[];
  /** @description Serve on workers.dev; defaults to true without routes, false with them */
  workers_dev?: boolean;
  /** @description Plain-text variables (env.<NAME>) */
  vars?: Record<string, string>;
  /** @description R2 bucket bindings */
  r2?: DeploymentR2Binding[];
  /** @description KV namespace bindings */
  kv?: DeploymentKvBinding[];
  /** @description D1 database bindings */
  d1?: DeploymentD1Binding[];
  /** @description Hyperdrive config bindings */
  hyperdrive?: DeploymentHyperdriveBinding[];
  /** @description Queue producer bindings */
  queues?: DeploymentQueueBinding[];
  /** @description Durable Object bindings */
  durable_objects?: DeploymentDurableObjectBinding[];
  /** @description Routes; without any, the Worker is served on workers.dev */
  routes?: DeploymentRoute[];
  /** @description Cloudflare Containers the Worker runs (registry images only: the deploy task has no Docker daemon) */
  containers?: DeploymentContainer[];
  /** @description Durable Object classes (SQLite storage) the Worker declares; default every container's class */
  durable_object_classes?: string[];
  /**
   * @description How the classes are declared: exports, migrations (one [[migrations]] entry with new_sqlite_classes), or none
   * @default exports
   */
  durable_object_declaration?: string;
  /**
   * @description Migration tag for durable_object_declaration: migrations
   * @default v1
   */
  durable_object_migration_tag?: string;
  /** @description Worker secrets: binding name -> Monk secret holding the value (each in permissions.secrets). Set through the API, never stored in state */
  secrets?: Record<string, string>;
  /** @description Shell command run in deploy_dir before wrangler deploy (e.g. npm ci && npm run build) */
  build_command?: string;
  /**
   * @description wrangler version the task runs
   * @default 4.173.1
   */
  wrangler_version?: string;
  /**
   * @description Image the deploy task runs in (needs node and npx)
   * @default node:22-slim
   */
  image?: string;
}

/**
 * State interface for a Worker deployed with wrangler.
 * @interface CloudflareWorkersDeploymentState
 */
export interface CloudflareWorkersDeploymentState extends CloudflareEntityState {
  /** @description Worker script name */
  id?: string;
  /** @description URL the Worker answers on: its first route or workers.dev address */
  url?: string;
  /** @description Where wrangler deployed it (workers.dev address, routes, custom domains) */
  targets?: string[];
  /** @description Version ID of the last deploy */
  version_id?: string;
  /** @description When the last deploy finished */
  deployed_at?: string;
  /** @description Hash of the inputs of the last deploy */
  inputs?: string;
  /** @description Keyed hash of each secret's value last sent (never the value) */
  secret_hashes?: Record<string, string>;
}

/** Deployments as Cloudflare lists them, newest first. */
interface Deployment {
  id: string;
  source?: string;
  annotations?: Record<string, string>;
  versions?: Array<{ version_id: string; percentage?: number }>;
}

/**
 * @description Cloudflare Workers Deployment entity.
 * Deploys a Worker with `wrangler deploy`, run by Monk in a container (the
 * `tasks` module): the Worker's source comes from a Monk blob, and the
 * wrangler.toml is generated from the definition (bindings, routes,
 * containers, Durable Object classes), replacing any in the source. It does
 * what the `cloudflare/wrangler-deploy` runnable does, as an entity: it
 * deploys again only when the definition or the blob changes, and Worker
 * secrets go through the Cloudflare API, never through wrangler or state.
 *
 * Before the first deploy the script is reserved with a stub carrying the
 * tag `monk.io/owner=<entity path>` (wrangler deploys keep it). A script of
 * that name someone else made is refused unless `adopt: true`; an adopted
 * script is only watched: never deployed to, changed or deleted.
 *
 * Containers use registry images only: the deploy task has no Docker daemon,
 * so a Dockerfile is refused. Both scheduling policies are supported:
 * `default` (image, instance_type or vcpu/memory_mib/disk_mb, max_instances)
 * and `durable_object` (images pinned by digest in registry.cloudflare.com).
 * Private registry credentials are not configured by this entity (use
 * `npx wrangler containers registries configure`, or the runnable).
 *
 * Needs `permissions: tasks: {max: 1}` (and `blobs: [<blob name>]` for the
 * source blob, as the cluster requires). A deploy starts on create, or on an
 * update that changes the inputs, and is waited for by the readiness check;
 * a failed deploy fails readiness with the end of wrangler's output, and the
 * next update tries again. On every update the entity puts back a script
 * deleted outside Monk, deploys again when a version other than its own was
 * deployed outside Monk, and keeps the secrets in step.
 *
 * ## Secrets
 * - Reads: `secret_ref` (default `cloudflare-api-token`) — needs Workers
 *   Scripts: Edit (plus the permissions of what the Worker binds: Containers:
 *   Edit for containers, Zone Workers Routes: Edit for routes)
 * - Reads: `cloudflare-account-id` when `account_id` is left out
 * - Reads: each Monk secret named in `secrets`
 *
 * ## State Fields for Composition
 * - `state.id` — script name, for workers-route, workers-cron-trigger,
 *   workers-custom-domain, queue-consumer and container-application
 * - `state.url` — the Worker's address
 * - `state.version_id` — the deployed version
 *
 * ## Delete
 * delete() deletes the script and its container applications (Cloudflare
 * keeps those, running and billing, when only the Worker is deleted).
 * Adopted scripts, and scripts carrying another owner's marker, are left.
 *
 * ## Actions
 * - `get-info` — the script, its deployments and the deploy task
 * - `get-cost-estimate` / `costs` — usage over the last 30 days at Workers Paid rates
 */
export class CloudflareWorkersDeployment extends CloudflareEntity<
  CloudflareWorkersDeploymentDefinition,
  CloudflareWorkersDeploymentState
> {
  /** Pulling the image, installing wrangler and deploying: up to 20 minutes, checked every 5 s. */
  static readonly readiness = { period: 5, initialDelay: 2, attempts: 240 };

  override create(): void {
    validate(this.config());
    const accountId = this.accountId();
    const name = this.definition.script_name;
    const { resource, existing, created } = ensureOwned<WorkerScript>({
      find: () => this.findScript(accountId, name),
      create: () => this.uploadScriptStub(accountId, name, this.definition.compatibility_date),
      ownerOf: (s) => scriptOwner(s),
      owner: this.path,
      adopt: this.definition.adopt,
      ownedBefore: !!this.state.id && !this.state.existing,
      what: `Worker script ${name}`,
    });
    this.state.existing = existing;
    this.state.id = resource.id;
    if (existing) {
      cli.output(`Worker script ${name} is someone else's and adopted: it is watched, never deployed to`);
      return;
    }
    if (created) cli.output(`Reserved Worker script ${name} (a stub until the deploy finishes)`);
    else this.markScript(accountId, resource);
    this.convergeSecrets(accountId, name);
    this.kick();
  }

  override update(): void {
    const name = this.definition.script_name;
    if (leaveAdopted(this.state.existing, `Worker script ${name}`, "update")) return;
    validate(this.config());
    const accountId = this.accountId();
    if (this.state.id && this.state.id !== name) {
      // A Worker can't be renamed, and deploying a new one and deleting the
      // old would leave the old one running if the new one failed, and
      // nothing serving until its deploy finished.
      throw new Error(
        `Worker ${this.state.id} can't be renamed to ${name}: Workers have no rename. ` +
        `Delete the entity and create it again with the new name`,
      );
    }
    const current = this.findScript(accountId, name);
    if (!current) {
      cli.output(`Worker script ${name} is gone (deleted outside Monk); reserving and deploying it again`);
      this.forget();
      this.create();
      return;
    }
    this.markScript(accountId, current);
    this.state.id = current.id;
    this.checkDrift(accountId, name);
    this.convergeSecrets(accountId, name);
    this.kick();
  }

  override delete(): void {
    const name = this.state.id ?? this.definition.script_name;
    if (leaveAdopted(this.state.existing, `Worker script ${name}`, "delete")) return;
    this.removeTasks();
    const accountId = this.accountId();
    const script = this.findScript(accountId, name);
    if (!script) {
      if (this.state.id) this.deleteScriptContainers(accountId, name, undefined, true);
      cli.output(`Worker script ${name} is already gone`);
      this.forget();
      return;
    }
    const owner = scriptOwner(script);
    if (owner && owner !== this.path) {
      cli.output(`Worker script ${name} carries another owner's marker (${owner}); left as it is`);
      this.forget();
      return;
    }
    if (!owner && !this.state.id) {
      cli.output(`Worker script ${name} was not made by this entity; left as it is`);
      return;
    }
    this.destroy(accountId, name, script);
    this.forget();
  }

  override checkReadiness(): boolean {
    const accountId = this.accountId();
    const name = this.definition.script_name;
    if (this.state.existing) return !!this.findScript(accountId, name);
    const want = this.inputs();
    if (this.state.inputs === want && this.state.version_id) return true;
    // What this check sets isn't kept until it passes: the run is found by
    // its name, which carries the hash of the inputs it deploys.
    const runs = this.deployRuns();
    const wanted = taskName(want);
    const run = runs.find((r) => r.name === wanted);
    const s = step(run, runs.filter((r) => r.name !== wanted), this.secretValues());
    switch (s.kind) {
      case "start":
        this.startDeploy(want);
        return false;
      case "waiting":
        cli.output(s.why);
        return false;
      case "failed":
        throw new Error(`Deploying Worker ${name}: ${s.why}`);
    }
    this.state.version_id = s.deployed.version_id;
    this.state.targets = s.deployed.targets;
    this.state.url = s.deployed.targets[0] ?? this.state.url;
    this.state.deployed_at = new Date().toISOString();
    this.state.inputs = want;
    // Earlier runs that ended are no longer needed: forget them.
    for (const r of runs) {
      if (r.name !== wanted && !active(r)) this.quietly(() => tasks.remove(r.name, r.id));
    }
    cli.output(`Deployed Worker ${name}: version ${s.deployed.version_id}${this.state.url ? ` at ${this.state.url}` : ""}`);
    return true;
  }

  @action("get-info")
  getInfo(): void {
    const accountId = this.accountId();
    const name = this.state.id ?? this.definition.script_name;
    const script = this.findScript(accountId, name);
    const deployments = script ? this.deployments(accountId, name).slice(0, 5) : [];
    let runs: any[] = [];
    try {
      runs = this.deployRuns().map((r) => ({ name: r.name, state: r.state, exitCode: r.exitCode, error: r.error }));
    } catch (e) {
      runs = [{ error: e instanceof Error ? e.message : String(e) }];
    }
    cli.output(JSON.stringify({ script: script ?? { missing: true }, deployments, tasks: runs, state: { version_id: this.state.version_id, url: this.state.url } }, null, 2));
  }

  @action("get-cost-estimate")
  getCostEstimate(): void {
    const name = this.state.id ?? this.definition.script_name;
    cli.output("Cloudflare Workers deployment cost estimate");
    cli.output(`  Script:   ${name}${this.state.existing ? " - not made by this entity, counted as 0" : ""}`);
    let usage = { requests: 0, cpuMs: 0 };
    if (this.state.id && !this.state.existing) {
      // The analytics query is a POST: it isn't sent again here, and a failure is reported, not retried.
      try {
        usage = this.workerUsage(this.state.id);
      } catch (err) {
        cli.output(`  Usage:    unavailable (${err instanceof Error ? err.message : String(err)}); counted as 0`);
      }
    }
    cli.output(`  Usage:    ${usage.requests} requests, ${Math.round(usage.cpuMs)} CPU ms in the last 30 days`);
    cli.output(`  Rates:    $${PRICE_PER_MILLION_REQUESTS} per million requests, $${PRICE_PER_MILLION_CPU_MS} per million CPU ms (Workers Paid)`);
    cli.output(`  Total:    $${workerUsageCost(usage).toFixed(2)} per month`);
    cli.output(
      "Notes: Workers bills per account, not per script; on Workers Paid the $5 a month includes 10 million requests and 30 million CPU ms, " +
        "and the total above is this Worker's usage at the rates beyond that. Containers the Worker runs are billed separately: " +
        "watch them with cloudflare-container-application, which estimates their cost."
    );
  }

  @action("costs")
  costs(): void {
    let amount = 0;
    let error: string | undefined;
    if (this.state.id && !this.state.existing) {
      try {
        amount = workerUsageCost(this.workerUsage(this.state.id));
      } catch (err) {
        error = err instanceof Error ? err.message : String(err);
      }
    }
    const month: Record<string, string> = { amount: amount.toFixed(2), currency: "USD" };
    if (error) month.error = error;
    cli.output(JSON.stringify({ type: "cloudflare-workers-deployment", costs: { month } }));
  }

  /** What wrangler.toml is generated from. */
  private config(): WranglerConfig {
    const d = this.definition;
    return {
      script_name: d.script_name,
      main: d.main,
      compatibility_date: d.compatibility_date,
      compatibility_flags: d.compatibility_flags,
      workers_dev: d.workers_dev,
      vars: d.vars,
      r2: d.r2,
      kv: d.kv,
      d1: d.d1,
      hyperdrive: d.hyperdrive,
      queues: d.queues,
      durable_objects: d.durable_objects,
      routes: d.routes,
      containers: d.containers,
      durable_object_classes: d.durable_object_classes,
      durable_object_declaration: d.durable_object_declaration,
      durable_object_migration_tag: d.durable_object_migration_tag,
    };
  }

  /**
   * Hash of everything a deploy is made from: the generated config, the
   * blob (its content hash when the cluster says it), the deploy directory,
   * build command, image, wrangler version and account. Secrets are not in
   * it: they are set through the API.
   */
  private inputs(): string {
    const d = this.definition;
    const ref = blobRef(d.source_blob);
    let hash = "";
    try {
      hash = ref ? blobs.get(ref)?.hash ?? "" : "";
    } catch {
      // A hash given as the ref, or no blob store here: the ref says it.
      hash = "";
    }
    return crypto
      .sha256(JSON.stringify([this.config(), ref, hash, d.deploy_dir ?? ".", d.build_command ?? "", d.image ?? IMAGE, d.wrangler_version ?? WRANGLER_VERSION, this.accountId()]))
      .slice(0, 16);
  }

  /**
   * Starts a deploy when the inputs differ from the last deploy's: stops a
   * deploy of other inputs still running, forgets an ended run of these
   * (so an update retries a failed deploy), and starts one when nothing
   * else holds the task. Failing to start is left to the readiness check,
   * which starts it or reports why it can't.
   */
  private kick(): void {
    const want = this.inputs();
    if (this.state.inputs === want && this.state.version_id) return;
    try {
      const runs = this.deployRuns();
      const wanted = taskName(want);
      let busy = false;
      for (const r of runs) {
        if (r.name === wanted || !active(r)) continue;
        if (r.state !== "stopping") {
          tasks.remove(r.name, r.id);
          cli.output(`The inputs changed while ${r.name} ran; stopping it`);
        }
        busy = true;
      }
      const run = runs.find((r) => r.name === wanted);
      if (run && active(run)) return;
      if (run) tasks.remove(run.name, run.id);
      if (!busy) this.startDeploy(want);
    } catch (e) {
      cli.output(`Deploy not started yet (the readiness check tries again): ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  private startDeploy(want: string): void {
    const d = this.definition;
    tasks.start(
      taskName(want),
      deploySpec({
        config: this.config(),
        source_blob: d.source_blob,
        deploy_dir: d.deploy_dir,
        build_command: d.build_command,
        image: d.image,
        wrangler_version: d.wrangler_version,
        account_id: this.accountId(),
        token: this.token(),
      })
    );
    cli.output(`Deploying Worker ${d.script_name} from ${d.source_blob} with wrangler ${d.wrangler_version ?? WRANGLER_VERSION}`);
  }

  /** The instance's deploy runs, ended ones too. */
  private deployRuns(): any[] {
    const all = tasks.list() ?? [];
    return (Array.isArray(all) ? all : []).filter((r: any) => typeof r?.name === "string" && r.name.startsWith(TASK_PREFIX));
  }

  /** Removes every deploy run, stopping any still running; a missing tasks grant is only reported. */
  private removeTasks(): void {
    try {
      for (const r of this.deployRuns()) tasks.remove(r.name);
    } catch (e) {
      cli.output(`Deploy tasks: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /**
   * Deploys again when a version other than the last deployed one went live
   * outside Monk (a wrangler deploy or rollback). Deployments made by
   * setting a secret carry the code they had, so they are skipped.
   */
  private checkDrift(accountId: string, name: string): void {
    if (!this.state.version_id || !this.state.inputs) return;
    const live = driftedVersions(this.deployments(accountId, name), this.state.version_id);
    if (!live) return;
    cli.output(`Worker ${name} runs version ${live.join(", ") || "?"}, deployed outside Monk, not ${this.state.version_id}; deploying again`);
    this.state.inputs = undefined;
    this.state.version_id = undefined;
  }

  private deployments(accountId: string, name: string): Deployment[] {
    const res = this.getOrUndefined<{ deployments?: Deployment[] }>(`/accounts/${accountId}/workers/scripts/${name}/deployments`);
    return Array.isArray(res?.deployments) ? res!.deployments! : [];
  }

  /**
   * Sets each secret whose Monk secret changed or that is missing on the
   * script, and removes the ones this entity set that the definition no
   * longer names. Values go to Cloudflare only; state keeps keyed hashes.
   */
  private convergeSecrets(accountId: string, name: string): void {
    const want = this.definition.secrets ?? {};
    const had = { ...(this.state.secret_hashes ?? {}) };
    if (Object.keys(want).length === 0 && Object.keys(had).length === 0) return;
    const present = new Set(
      (this.call<Array<{ name: string }>>("GET", `/accounts/${accountId}/workers/scripts/${name}/secrets`) ?? []).map((s) => s.name)
    );
    for (const [binding, monkSecret] of Object.entries(want)) {
      const value = this.secretValue(monkSecret, binding);
      const hash = crypto.hmac(`${this.path}/${name}/${binding}`, value);
      if (had[binding] === hash && present.has(binding)) continue;
      // A PUT: sending it again sets the same value.
      this.call("PUT", `/accounts/${accountId}/workers/scripts/${name}/secrets`, { name: binding, text: value, type: "secret_text" });
      had[binding] = hash;
      cli.output(`Set Worker secret ${binding} on ${name}`);
    }
    for (const binding of Object.keys(had)) {
      if (binding in want) continue;
      this.remove(`/accounts/${accountId}/workers/scripts/${name}/secrets/${encodeURIComponent(binding)}`);
      delete had[binding];
      cli.output(`Removed Worker secret ${binding} from ${name}`);
    }
    this.state.secret_hashes = had;
  }

  /** The values of the secrets a task's output must not show. */
  private secretValues(): string[] {
    const out: string[] = [];
    try {
      out.push(this.token());
    } catch {
      // no token: nothing to hide
    }
    return out;
  }

  private secretValue(name: string, binding: string): string {
    let v: string | undefined;
    try {
      v = secret.get(name);
    } catch {
      v = undefined;
    }
    if (v === undefined || v === null || v === "") {
      throw new Error(`secrets.${binding}: Monk secret ${name} is not set, or the instance doesn't have it in permissions.secrets`);
    }
    return v;
  }

  private token(): string {
    const ref = this.definition.secret_ref || DEFAULT_TOKEN_SECRET;
    const v = secret.get(ref);
    if (!v) throw new Error(`Missing Cloudflare API token in secret ${ref}`);
    return v;
  }

  /** Deletes the script and, first, its container applications. */
  private destroy(accountId: string, name: string, script: WorkerScript | undefined): void {
    this.deleteScriptContainers(accountId, name, script);
    try {
      if (this.remove(`/accounts/${accountId}/workers/scripts/${name}`)) cli.output(`Deleted Worker script ${name}`);
      else cli.output(`Worker script ${name} was already gone`);
    } catch (e) {
      if (httpFailure(e) && errorCodes(httpFailure(e)?.body).includes(10064)) {
        throw new Error(`Worker script ${name} is still a queue consumer; it is deleted once the consumer is gone`);
      }
      throw e;
    }
  }

  private forget(): void {
    this.state.id = undefined;
    this.state.url = undefined;
    this.state.targets = undefined;
    this.state.version_id = undefined;
    this.state.deployed_at = undefined;
    this.state.inputs = undefined;
    this.state.secret_hashes = undefined;
  }

  private quietly(f: () => void): void {
    try {
      f();
    } catch {
      // best effort
    }
  }
}
