// adoption: none, reads the application wrangler-deploy makes
import { action, type Args } from "monkec/base";
import cli from "cli";
import { CloudflareEntity, type CloudflareEntityDefinition, type CloudflareEntityState } from "./cloudflare-base.ts";

/**
 * Cloudflare Container Application entity (read-only observer)
 * @see https://developers.cloudflare.com/containers/
 */
export interface CloudflareContainerApplicationDefinition extends CloudflareEntityDefinition {
  /** @description Application name; alternatively give worker_name and class_name */
  name?: string;
  /** @description Name of the Worker whose deploy made the application */
  worker_name?: string;
  /** @description Durable Object class the container runs behind */
  class_name?: string;
  /** @description Wrangler environment the Worker was deployed with, if any (added to the default name) */
  environment?: string;
  /**
   * @description Cost estimate: hours a month each instance is awake (instances sleep to zero and are billed only while running)
   * @default 730
   */
  active_hours_per_month?: number;
  /**
   * @description Cost estimate: instances awake at the same time
   * @default 1
   */
  active_instances?: number;
  /**
   * @description Cost estimate: share of the instance's vCPU in use while awake, 0 to 1 (CPU is billed by use)
   * @default 1
   */
  cpu_utilization?: number;
  /**
   * @description Cost estimate: take the Workers Paid plan's included container usage off (it is shared by every application in the account)
   * @default true
   */
  subtract_included_usage?: boolean;
}

export interface CloudflareContainerApplicationState extends CloudflareEntityState {
  /** @description Application ID */
  id?: string;
  /** @description Application name */
  name?: string;
  /** @description Instance type: lite, basic, standard-1..4, or custom */
  instance_type?: string;
  /** @description vCPUs per instance */
  vcpu?: number;
  /** @description Memory per instance, MiB */
  memory_mib?: number;
  /** @description Disk per instance, MB */
  disk_mb?: number;
  /** @description Most instances the application may run */
  max_instances?: number;
  /** @description Image the application runs */
  image?: string;
  /** @description Application version (goes up with each rollout) */
  version?: number;
  /** @description Status of the latest rollout (pending, progressing, completed, reverted, replaced), or none */
  rollout_status?: string;
  /** @description Instances running with a Durable Object connected */
  instances_active?: number;
  /** @description Instances started and healthy, waiting for a Durable Object */
  instances_healthy?: number;
  /** @description Instances being placed or started */
  instances_starting?: number;
  /** @description Instances that failed */
  instances_failed?: number;
}

interface Application {
  id: string;
  name: string;
  version?: number;
  scheduling_policy?: string;
  instances?: number;
  max_instances?: number;
  active_rollout_id?: string | null;
  configuration?: {
    image?: string;
    vcpu?: number;
    memory_mib?: number;
    disk?: { size_mb?: number };
    instance_type?: string;
  };
  health?: {
    instances?: { active?: number; assigned?: number; healthy?: number; stopped?: number; failed?: number; scheduling?: number; starting?: number };
  };
}

interface Rollout {
  id: string;
  created_at?: string;
  status?: string;
  description?: string;
  target_version?: number;
  progress?: { current_step?: number; total_steps?: number; updated_instances?: number; total_instances?: number };
}

interface Instance {
  id: string;
  name?: string;
  started_at?: string;
  status?: { state?: string; updated_at?: string };
  location?: { name?: string; region?: string };
  image?: string;
}

/** Instance types as Cloudflare publishes them: https://developers.cloudflare.com/containers/platform/limits/#instance-types */
const INSTANCE_TYPES: Record<string, { vcpu: number; memory_mib: number; disk_mb: number }> = {
  lite: { vcpu: 1 / 16, memory_mib: 256, disk_mb: 2000 },
  basic: { vcpu: 1 / 4, memory_mib: 1024, disk_mb: 4000 },
  "standard-1": { vcpu: 1 / 2, memory_mib: 4096, disk_mb: 8000 },
  "standard-2": { vcpu: 1, memory_mib: 6144, disk_mb: 12000 },
  "standard-3": { vcpu: 2, memory_mib: 8192, disk_mb: 16000 },
  "standard-4": { vcpu: 4, memory_mib: 12288, disk_mb: 20000 },
};

/**
 * Containers pricing (Workers Paid plan), https://developers.cloudflare.com/containers/pricing/
 * Billed per second while an instance runs; the plan includes a monthly
 * allowance shared by every application in the account. Egress and the
 * plan's $5 base are not included here.
 */
export const PRICING = {
  memoryPerGiBSecond: 0.0000025,
  cpuPerVcpuSecond: 0.00002,
  diskPerGBSecond: 0.00000007,
  includedMemoryGiBSeconds: 25 * 3600,
  includedVcpuSeconds: 375 * 60,
  includedDiskGBSeconds: 200 * 3600,
};

export interface CostBreakdown {
  memory: number;
  cpu: number;
  disk: number;
  total: number;
  memoryGiBSeconds: number;
  vcpuSeconds: number;
  diskGBSeconds: number;
}

/** A month's cost of instances of this size, under the given assumptions. */
export function monthlyCost(
  size: { vcpu: number; memory_mib: number; disk_mb: number },
  hours: number,
  instances: number,
  cpuUtilization: number,
  subtractIncluded: boolean
): CostBreakdown {
  const seconds = hours * 3600 * instances;
  const memoryGiBSeconds = (size.memory_mib / 1024) * seconds;
  const vcpuSeconds = size.vcpu * cpuUtilization * seconds;
  const diskGBSeconds = (size.disk_mb / 1000) * seconds;
  const billable = (used: number, included: number) => (subtractIncluded ? Math.max(0, used - included) : used);
  const memory = billable(memoryGiBSeconds, PRICING.includedMemoryGiBSeconds) * PRICING.memoryPerGiBSecond;
  const cpu = billable(vcpuSeconds, PRICING.includedVcpuSeconds) * PRICING.cpuPerVcpuSecond;
  const disk = billable(diskGBSeconds, PRICING.includedDiskGBSeconds) * PRICING.diskPerGBSecond;
  return { memory, cpu, disk, total: memory + cpu + disk, memoryGiBSeconds, vcpuSeconds, diskGBSeconds };
}

/** Rollout states that mean the application is still changing. */
const ROLLING = new Set(["pending", "progressing"]);

/**
 * @description Cloudflare Container Application entity.
 * Watches the container application a Worker deploy made (the
 * `cloudflare/wrangler-deploy` runnable with `containers-json`, or any
 * `wrangler deploy`), and reports its size, image, rollout and instances.
 *
 * It never creates, changes or deletes the application: `wrangler deploy`
 * makes and updates it together with the Worker's Durable Object namespace.
 * Cloudflare does not delete it with the Worker (it keeps running and
 * billing), but deleting a Worker Monk owns does: `cloudflare-workers-deployment`
 * and `cloudflare-workers-script` delete the script's container applications
 * with it. For a Worker deployed some other way, remove it with
 * `npx wrangler containers delete <id>` (`state.id`). Find it by `name`, or by `worker_name`
 * and `class_name` (Cloudflare's default name is
 * `<worker>-<class>[-<environment>]`, lower case). Ready once the
 * application exists, no rollout is in progress and no instance is starting
 * or failed.
 *
 * ## Secrets
 * - Reads: `secret_ref` (default `cloudflare-api-token`) — needs Containers:Read
 * - Reads: `cloudflare-account-id` when `account_id` is left out
 *
 * ## State Fields for Composition
 * - `state.id` - Application ID
 * - `state.name` - Application name
 * - `state.image` - Image the application runs
 * - `state.rollout_status` - Latest rollout's status
 *
 * ## Composing with Other Entities
 * Works with:
 * - `cloudflare/cloudflare-workers-deployment` - Deploys the Worker and its containers, and deletes them with it
 * - `cloudflare/wrangler-deploy` - Deploys the Worker and its containers
 */
export class CloudflareContainerApplication extends CloudflareEntity<
  CloudflareContainerApplicationDefinition,
  CloudflareContainerApplicationState
> {
  static readonly readiness = { period: 15, initialDelay: 5, attempts: 80 };

  override create(): void {
    this.observe(true);
  }

  override update(): void {
    this.observe(true);
  }

  override delete(): void {
    // The application belongs to the Worker deploy; nothing to delete.
    const name = this.state.name ?? this.appName();
    cli.output(
      `Container application ${name} is left as it is. Deleting its Worker through cloudflare-workers-deployment or ` +
        `cloudflare-workers-script removes it; for a Worker deployed some other way, run: ` +
        `npx wrangler containers delete ${this.state.id ?? "<id from npx wrangler containers list>"}`
    );
    this.state.id = undefined;
  }

  override checkReadiness(): boolean {
    const app = this.observe(false);
    if (!app) return false;
    if (this.state.rollout_status === "reverted") {
      cli.output(`The latest rollout of ${app.name} was reverted; the application runs its previous configuration`);
      return false;
    }
    if (app.active_rollout_id || ROLLING.has(this.state.rollout_status ?? "")) return false;
    return (this.state.instances_starting ?? 0) === 0 && (this.state.instances_failed ?? 0) === 0;
  }

  @action("get-info")
  getInfo(_args?: Args): void {
    const app = this.observe(true)!;
    const rollout = this.latestRollout(app.id);
    cli.output(JSON.stringify({ application: app, latest_rollout: rollout ?? null }, null, 2));
  }

  @action("list-instances")
  listInstances(_args?: Args): void {
    const app = this.observe(true)!;
    const instances = this.instances(app.id);
    if (instances.length === 0) {
      cli.output(`No instances of ${app.name} are running`);
      return;
    }
    cli.output(`Instances of ${app.name}:`);
    for (const i of instances) {
      const where = [i.location?.name, i.location?.region].filter(Boolean).join(" ");
      cli.output(`  ${i.name ?? "-"}  ${i.status?.state ?? "unknown"}  ${where}  ${i.image ?? ""}  started ${i.started_at ?? "-"}  (${i.id})`);
    }
  }

  @action("get-cost-estimate")
  getCostEstimate(_args?: Args): void {
    const app = this.find(this.appName());
    if (!app) {
      cli.output(`Container application ${this.appName()} not found; cost $0.00 per month`);
      return;
    }
    this.record(app, this.state.rollout_status);
    const size = this.size(app);
    const a = this.assumptions();
    const c = monthlyCost(size, a.hours, a.instances, a.cpu, a.subtract);
    cli.output("Cloudflare Containers cost estimate");
    cli.output(`  Application: ${app.name} (${this.state.instance_type}: ${round(size.vcpu)} vCPU, ${size.memory_mib} MiB, ${size.disk_mb / 1000} GB disk)`);
    cli.output(`  Assumed:     ${a.instances} instance(s) awake ${a.hours} h a month, using ${Math.round(a.cpu * 100)}% of the vCPU`);
    cli.output(`  Memory:      ${round(c.memoryGiBSeconds / 3600)} GiB-h at $${PRICING.memoryPerGiBSecond} per GiB-s: $${c.memory.toFixed(2)}`);
    cli.output(`  CPU:         ${round(c.vcpuSeconds / 60)} vCPU-min at $${PRICING.cpuPerVcpuSecond} per vCPU-s: $${c.cpu.toFixed(2)}`);
    cli.output(`  Disk:        ${round(c.diskGBSeconds / 3600)} GB-h at $${PRICING.diskPerGBSecond} per GB-s: $${c.disk.toFixed(2)}`);
    cli.output(`  Total:       $${c.total.toFixed(2)} per month`);
    cli.output(
      "Notes: instances are billed per second only while they run and sleep to zero when idle; set active_hours_per_month, " +
        "active_instances and cpu_utilization to match use. " +
        (a.subtract
          ? "The Workers Paid plan's included 25 GiB-h memory, 375 vCPU-min and 200 GB-h disk are taken off, though every application in the account shares them. "
          : "The plan's included usage is not taken off. ") +
        "Egress and the Workers Paid plan's $5 a month are not included."
    );
  }

  @action("costs")
  costs(_args?: Args): void {
    let amount = 0;
    let error: string | undefined;
    try {
      const app = this.find(this.appName());
      if (app) {
        const a = this.assumptions();
        amount = monthlyCost(this.size(app), a.hours, a.instances, a.cpu, a.subtract).total;
      }
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    }
    const month: Record<string, string> = { amount: amount.toFixed(2), currency: "USD" };
    if (error) month.error = error;
    cli.output(JSON.stringify({ type: "cloudflare-container-application", costs: { month } }));
  }

  /** The application name the definition gives or implies. */
  private appName(): string {
    const d = this.definition;
    if (d.name) return d.name;
    if (!d.worker_name || !d.class_name) throw new Error("Give name, or worker_name and class_name");
    const name = `${d.worker_name}-${d.class_name}${d.environment ? `-${d.environment}` : ""}`;
    return name.toLowerCase().replace(/ /g, "-");
  }

  /** The application with this name, or undefined; a failing listing throws. */
  private find(name: string): Application | undefined {
    const apps = this.call<Application[]>("GET", `/accounts/${this.accountId()}/containers/applications`, undefined, { query: { name } });
    return (Array.isArray(apps) ? apps : []).find((a) => a.name === name);
  }

  /**
   * Looks the application up and records it in state. With `required`, an
   * application that isn't there fails the step; otherwise it returns undefined.
   */
  private observe(required: boolean): Application | undefined {
    const name = this.appName();
    const app = this.find(name);
    if (!app) {
      this.clear();
      this.state.name = name;
      if (!required) return undefined;
      throw new Error(
        `No container application ${name} in the account. Deploy the Worker with its container first ` +
          "(cloudflare/wrangler-deploy with containers-json), or set name to the application's name (npx wrangler containers list)."
      );
    }
    const rollout = this.latestRollout(app.id);
    this.record(app, rollout?.status ?? "none");
    return app;
  }

  private latestRollout(appId: string): Rollout | undefined {
    const rollouts = this.call<Rollout[]>("GET", `/accounts/${this.accountId()}/containers/applications/${appId}/rollouts`) ?? [];
    let latest: Rollout | undefined;
    for (const r of Array.isArray(rollouts) ? rollouts : []) {
      if (!latest || (r.created_at ?? "") > (latest.created_at ?? "")) latest = r;
    }
    return latest;
  }

  private instances(appId: string): Instance[] {
    const res = this.call<{ instances?: Instance[] }>("GET", `/accounts/${this.accountId()}/containers/applications/${appId}/instances`);
    return Array.isArray(res?.instances) ? res.instances : [];
  }

  /** vCPU, memory and disk of one instance: from the application, else from its instance type. */
  private size(app: Application): { vcpu: number; memory_mib: number; disk_mb: number } {
    const c = app.configuration ?? {};
    const named = c.instance_type ? INSTANCE_TYPES[c.instance_type] : undefined;
    return {
      vcpu: c.vcpu ?? named?.vcpu ?? INSTANCE_TYPES.lite.vcpu,
      memory_mib: c.memory_mib ?? named?.memory_mib ?? INSTANCE_TYPES.lite.memory_mib,
      disk_mb: c.disk?.size_mb ?? named?.disk_mb ?? INSTANCE_TYPES.lite.disk_mb,
    };
  }

  private assumptions(): { hours: number; instances: number; cpu: number; subtract: boolean } {
    const d = this.definition;
    const hours = typeof d.active_hours_per_month === "number" ? Math.max(0, d.active_hours_per_month) : 730;
    const instances = typeof d.active_instances === "number" ? Math.max(0, d.active_instances) : 1;
    const cpu = typeof d.cpu_utilization === "number" ? Math.min(1, Math.max(0, d.cpu_utilization)) : 1;
    return { hours, instances, cpu, subtract: d.subtract_included_usage !== false };
  }

  private record(app: Application, rolloutStatus?: string): void {
    const size = this.size(app);
    const h = app.health?.instances ?? {};
    this.state.id = app.id;
    this.state.name = app.name;
    this.state.vcpu = size.vcpu;
    this.state.memory_mib = size.memory_mib;
    this.state.disk_mb = size.disk_mb;
    this.state.instance_type =
      app.configuration?.instance_type ??
      Object.keys(INSTANCE_TYPES).find((k) => {
        const t = INSTANCE_TYPES[k];
        return Math.abs(t.vcpu - size.vcpu) < 1e-9 && t.memory_mib === size.memory_mib && t.disk_mb === size.disk_mb;
      }) ??
      "custom";
    this.state.max_instances = app.max_instances;
    this.state.image = app.configuration?.image;
    this.state.version = app.version;
    if (rolloutStatus !== undefined) this.state.rollout_status = rolloutStatus;
    this.state.instances_active = h.active ?? 0;
    this.state.instances_healthy = h.healthy ?? 0;
    this.state.instances_starting = (h.scheduling ?? 0) + (h.starting ?? 0);
    this.state.instances_failed = h.failed ?? 0;
  }

  private clear(): void {
    this.state.id = undefined;
    this.state.instance_type = undefined;
    this.state.vcpu = undefined;
    this.state.memory_mib = undefined;
    this.state.disk_mb = undefined;
    this.state.max_instances = undefined;
    this.state.image = undefined;
    this.state.version = undefined;
    this.state.rollout_status = undefined;
    this.state.instances_active = undefined;
    this.state.instances_healthy = undefined;
    this.state.instances_starting = undefined;
    this.state.instances_failed = undefined;
  }
}

function round(n: number): string {
  return (Math.round(n * 1000) / 1000).toString();
}
