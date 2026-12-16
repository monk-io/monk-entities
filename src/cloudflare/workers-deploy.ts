/**
 * What cloudflare-workers-deployment runs and how it reads the result: the
 * wrangler.toml it writes, the task spec that runs `wrangler deploy`, and the
 * outcome of a run. A plain module so tests can call it directly (entity
 * modules cannot be imported by other modules), since the tasks module has no
 * fake to test against.
 */

/** wrangler 4 release the task runs unless the definition pins another. */
export const WRANGLER_VERSION = "4.173.1";

/** The image the task runs wrangler in: Node on small Debian. */
export const IMAGE = "node:22-slim";

/** Where the source blob is unpacked in the task (read-only for all we know; it is copied to WORK). */
export const SRC_DIR = "/tmp/monk-src";
/** Where the task deploys from: a writable copy of the blob. */
export const WORK_DIR = "/tmp/monk-work";
/** Where the generated wrangler.toml is written in the task. */
export const TOML_PATH = "/tmp/monk-config/wrangler.toml";
/** wrangler's ND-JSON output file (WRANGLER_OUTPUT_FILE_PATH), read back when the task ends. */
export const OUTPUT_PATH = "/tmp/monk-out/wrangler-output.ndjson";
/**
 * The API token, as a file the script reads and deletes before anything
 * else runs: never in the task's environment, which build_command (npm ci,
 * a dependency's install script) could read from its own or /proc/1/environ.
 */
export const TOKEN_PATH = "/tmp/monk-secret/cloudflare-api-token";

/** Task names: deploy-<hash of the inputs>, so a run says which inputs it deploys. */
export const TASK_PREFIX = "deploy-";

export interface R2Binding {
  name: string;
  bucket_name: string;
}
export interface KvBinding {
  name: string;
  namespace_id: string;
}
export interface D1Binding {
  name: string;
  database_name: string;
  database_id: string;
}
export interface HyperdriveBinding {
  name: string;
  id: string;
}
export interface QueueBinding {
  name: string;
  queue_name: string;
}
export interface DurableObjectBinding {
  name: string;
  class_name: string;
  script_name?: string;
}
export interface RouteConfig {
  pattern: string;
  zone_name?: string;
  zone_id?: string;
  custom_domain?: boolean;
}
export interface ContainerImage {
  name: string;
  image: string;
}
export interface ContainerConfig {
  class_name: string;
  scheduling_policy?: string;
  image?: string;
  images?: Record<string, string>;
  instance_type?: string;
  vcpu?: number;
  memory_mib?: number;
  disk_mb?: number;
  max_instances?: number;
  name?: string;
  binding?: string;
}

/** What wrangler.toml is made from. */
export interface WranglerConfig {
  script_name: string;
  main: string;
  compatibility_date: string;
  compatibility_flags?: string[];
  workers_dev?: boolean;
  vars?: Record<string, string>;
  r2?: R2Binding[];
  kv?: KvBinding[];
  d1?: D1Binding[];
  hyperdrive?: HyperdriveBinding[];
  queues?: QueueBinding[];
  durable_objects?: DurableObjectBinding[];
  routes?: RouteConfig[];
  containers?: ContainerConfig[];
  durable_object_classes?: string[];
  durable_object_declaration?: string;
  durable_object_migration_tag?: string;
}

const NAMED_INSTANCE_TYPES = ["lite", "basic", "standard-1", "standard-2", "standard-3", "standard-4"];

/** A registry image reference, as the runnable accepts: host.with.dot[:port]/path... */
const REGISTRY_REF = /^[A-Za-z0-9.-]+\.[A-Za-z0-9.-]+(:[0-9]+)?\/[^ ]+$/;
const DOCKERFILE = /(^|\/)Dockerfile[^/]*$/;
/** A digest-pinned image in the managed registry, as wrangler requires for a durable_object container's images. */
const MANAGED_DIGEST = /^registry\.cloudflare\.com\/[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*(?:\/[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*)+@sha256:[a-f0-9]{64}$/;

/**
 * The definition's mistakes, as one error, before anything is deployed:
 * containers that can't deploy here (no Docker daemon in the task), the
 * scheduling policies' fields mixed up, and unknown declaration modes.
 */
export function validate(c: WranglerConfig): void {
  const errs: string[] = [];
  if (!c.script_name) errs.push("script_name is required");
  if (!c.main) errs.push("main is required");
  if (!c.compatibility_date) errs.push("compatibility_date is required");
  const decl = c.durable_object_declaration ?? "exports";
  if (!["exports", "migrations", "none"].includes(decl)) errs.push(`durable_object_declaration must be exports, migrations or none, not ${decl}`);
  for (const r of c.routes ?? []) {
    if (!r.pattern) errs.push("each route needs a pattern");
    else if (!r.custom_domain && !r.zone_name && !r.zone_id) errs.push(`route ${r.pattern}: give zone_name or zone_id, or custom_domain: true`);
  }
  for (const k of Object.keys(c.vars ?? {})) if (!k) errs.push("vars has an empty name");
  for (const [i, ct] of (c.containers ?? []).entries()) {
    const what = `containers[${i}]${ct.class_name ? ` (${ct.class_name})` : ""}`;
    if (!ct.class_name) errs.push(`${what}: class_name is required`);
    const policy = ct.scheduling_policy ?? "default";
    if (policy === "durable_object") {
      for (const f of ["image", "instance_type", "vcpu", "memory_mib", "disk_mb", "max_instances"] as const) {
        if (ct[f] !== undefined && ct[f] !== null) errs.push(`${what}: ${f} is for the default scheduling policy; a durable_object container takes images`);
      }
      const images = ct.images ?? {};
      if (ct.images !== undefined && Object.keys(images).length === 0) errs.push(`${what}: images is empty`);
      for (const [name, ref] of Object.entries(images)) {
        if (!/^.{1,128}$/.test(name)) errs.push(`${what}: image names are 1 to 128 characters`);
        if (DOCKERFILE.test(String(ref))) errs.push(`${what}: images.${name} is a Dockerfile; the deploy task has no Docker daemon, so build and push the image first`);
        else if (!MANAGED_DIGEST.test(String(ref))) {
          errs.push(`${what}: images.${name} must be pinned by digest in the managed registry: registry.cloudflare.com/<account-id>/<repository>@sha256:<64 hex>`);
        }
      }
    } else if (policy === "default") {
      if (ct.images !== undefined) errs.push(`${what}: images is for scheduling_policy: durable_object; give image`);
      if (!ct.image) errs.push(`${what}: image is required`);
      else if (DOCKERFILE.test(ct.image)) errs.push(`${what}: ${ct.image} is a Dockerfile; the deploy task has no Docker daemon, so build and push the image first and give its registry reference`);
      else if (!REGISTRY_REF.test(ct.image)) {
        errs.push(`${what}: image ${ct.image} must be a registry reference (registry.cloudflare.com/<account>/..., docker.io/<namespace>/..., <account>.dkr.ecr.<region>.amazonaws.com/..., <region>-docker.pkg.dev/...)`);
      }
      const custom = [ct.vcpu, ct.memory_mib, ct.disk_mb].some((v) => v !== undefined && v !== null);
      if (ct.instance_type && custom) errs.push(`${what}: give instance_type or vcpu/memory_mib/disk_mb, not both`);
      if (ct.instance_type && !NAMED_INSTANCE_TYPES.includes(ct.instance_type)) errs.push(`${what}: instance_type must be one of ${NAMED_INSTANCE_TYPES.join(", ")}`);
      if (ct.max_instances !== undefined && ct.max_instances !== null && !(ct.max_instances >= 0)) errs.push(`${what}: max_instances must be 0 or more`);
    } else {
      errs.push(`${what}: scheduling_policy must be default or durable_object, not ${policy}`);
    }
  }
  if (errs.length) throw new Error(`The deployment's definition can't be deployed: ${errs.join("; ")}`);
}

/** A TOML string: JSON's escapes are TOML's basic-string escapes. */
function str(s: unknown): string {
  return JSON.stringify(String(s ?? ""));
}

/** A TOML key: bare when it can be, quoted otherwise. */
function key(k: string): string {
  return /^[A-Za-z0-9_-]+$/.test(k) ? k : JSON.stringify(k);
}

/** The Durable Object classes the Worker declares: durable_object_classes, or else every container's class. */
export function declaredClasses(c: WranglerConfig): string[] {
  const listed = (c.durable_object_classes ?? []).filter(Boolean);
  if (listed.length) return [...new Set(listed)];
  return [...new Set((c.containers ?? []).map((ct) => ct.class_name).filter(Boolean))];
}

/**
 * The wrangler.toml for the definition. Any wrangler.toml in the source is
 * replaced by this one, so the definition says what is deployed.
 */
export function wranglerToml(c: WranglerConfig): string {
  const out: string[] = [];
  out.push(`name = ${str(c.script_name)}`);
  out.push(`main = ${str(c.main)}`);
  out.push(`compatibility_date = ${str(c.compatibility_date)}`);
  if (c.compatibility_flags?.length) out.push(`compatibility_flags = [${c.compatibility_flags.map(str).join(", ")}]`);
  const routes = c.routes ?? [];
  // Routes let wrangler publish without workers.dev; without them it falls back to workers.dev.
  const workersDev = c.workers_dev ?? routes.length === 0;
  out.push(`workers_dev = ${workersDev}`);
  if (routes.length) {
    const items = routes.map((r) => {
      const parts = [`pattern = ${str(r.pattern)}`];
      if (r.custom_domain) parts.push("custom_domain = true");
      else if (r.zone_id) parts.push(`zone_id = ${str(r.zone_id)}`);
      else if (r.zone_name) parts.push(`zone_name = ${str(r.zone_name)}`);
      return `  { ${parts.join(", ")} }`;
    });
    out.push(`routes = [\n${items.join(",\n")}\n]`);
  }
  const vars = Object.entries(c.vars ?? {});
  if (vars.length) {
    out.push("", "[vars]");
    for (const [k, v] of vars) out.push(`${key(k)} = ${str(v)}`);
  }
  for (const b of c.r2 ?? []) out.push("", "[[r2_buckets]]", `binding = ${str(b.name)}`, `bucket_name = ${str(b.bucket_name)}`);
  for (const b of c.kv ?? []) out.push("", "[[kv_namespaces]]", `binding = ${str(b.name)}`, `id = ${str(b.namespace_id)}`);
  for (const b of c.d1 ?? []) out.push("", "[[d1_databases]]", `binding = ${str(b.name)}`, `database_name = ${str(b.database_name)}`, `database_id = ${str(b.database_id)}`);
  for (const b of c.hyperdrive ?? []) out.push("", "[[hyperdrive]]", `binding = ${str(b.name)}`, `id = ${str(b.id)}`);
  for (const b of c.queues ?? []) out.push("", "[[queues.producers]]", `binding = ${str(b.name)}`, `queue = ${str(b.queue_name)}`);
  const doBindings: DurableObjectBinding[] = [...(c.durable_objects ?? [])];
  for (const ct of c.containers ?? []) {
    if (ct.binding && !doBindings.some((b) => b.name === ct.binding)) doBindings.push({ name: ct.binding, class_name: ct.class_name });
  }
  for (const b of doBindings) {
    out.push("", "[[durable_objects.bindings]]", `name = ${str(b.name)}`, `class_name = ${str(b.class_name)}`);
    if (b.script_name) out.push(`script_name = ${str(b.script_name)}`);
  }
  for (const ct of c.containers ?? []) {
    out.push("", "[[containers]]", `class_name = ${str(ct.class_name)}`);
    if (ct.name) out.push(`name = ${str(ct.name)}`);
    if ((ct.scheduling_policy ?? "default") === "durable_object") {
      out.push(`scheduling_policy = "durable_object"`);
      for (const [name, ref] of Object.entries(ct.images ?? {})) {
        out.push("", `[containers.images.${key(name)}]`, `image = ${str(ref)}`);
      }
      continue;
    }
    out.push(`image = ${str(ct.image)}`);
    if (ct.instance_type) out.push(`instance_type = ${str(ct.instance_type)}`);
    else {
      const custom: string[] = [];
      if (ct.vcpu !== undefined && ct.vcpu !== null) custom.push(`vcpu = ${Number(ct.vcpu)}`);
      if (ct.memory_mib !== undefined && ct.memory_mib !== null) custom.push(`memory_mib = ${Number(ct.memory_mib)}`);
      if (ct.disk_mb !== undefined && ct.disk_mb !== null) custom.push(`disk_mb = ${Number(ct.disk_mb)}`);
      if (custom.length) out.push(`instance_type = { ${custom.join(", ")} }`);
    }
    if (ct.max_instances !== undefined && ct.max_instances !== null) out.push(`max_instances = ${Math.floor(Number(ct.max_instances))}`);
  }
  const classes = declaredClasses(c);
  const decl = c.durable_object_declaration ?? "exports";
  if (classes.length && decl === "exports") {
    for (const cls of classes) out.push("", `[exports.${key(cls)}]`, `type = "durable-object"`, `storage = "sqlite"`);
  } else if (classes.length && decl === "migrations") {
    out.push("", "[[migrations]]", `tag = ${str(c.durable_object_migration_tag || "v1")}`, `new_sqlite_classes = [${classes.map(str).join(", ")}]`);
  }
  return out.join("\n") + "\n";
}

/**
 * The shell the task runs. Every input comes in through the environment or
 * a file, never spliced into the script, so a value can't change what it
 * runs. The source is copied to a writable directory (wrangler writes
 * .wrangler/ next to its config), the generated wrangler.toml put in the
 * deploy directory over any there, and wrangler's output file read back.
 */
const SCRIPT = `set -eu
export HOME=/tmp/monk-home npm_config_cache=/tmp/monk-npm npm_config_update_notifier=false npm_config_fund=false WRANGLER_SEND_METRICS=false WRANGLER_HIDE_BANNER=true
token="$(cat "${TOKEN_PATH}")"
rm -f "${TOKEN_PATH}" 2>/dev/null || true
if [ -e "${TOKEN_PATH}" ] && [ -n "\${BUILD_COMMAND:-}" ]; then
  echo "the API token file can't be removed, so build_command would see it; not running it" >&2
  exit 1
fi
mkdir -p "$HOME" /tmp/monk-out "${WORK_DIR}"
cp -R "${SRC_DIR}/." "${WORK_DIR}/"
cd "${WORK_DIR}"
cd "$DEPLOY_DIR"
rm -f wrangler.json wrangler.jsonc
cp "${TOML_PATH}" wrangler.toml
if [ -n "\${BUILD_COMMAND:-}" ]; then
  echo "running build_command"
  sh -c "$BUILD_COMMAND"
fi
echo "deploying $WORKER_NAME with wrangler $WRANGLER_VERSION"
CLOUDFLARE_API_TOKEN="$token" WRANGLER_OUTPUT_FILE_PATH="${OUTPUT_PATH}" npx --yes "wrangler@$WRANGLER_VERSION" deploy
`;

export interface SpecInput {
  config: WranglerConfig;
  /** The blob with the Worker's source, as monk load leaves it (blobs://<name or hash>) or bare. */
  source_blob: string;
  deploy_dir?: string;
  build_command?: string;
  image?: string;
  wrangler_version?: string;
  account_id: string;
  token: string;
}

/** The blob's name or hash, as the tasks module takes it. */
export function blobRef(source: string): string {
  return String(source ?? "").replace(/^blobs:\/\//, "");
}

/** A deploy directory inside the source: relative, without "..". */
export function deployDir(dir?: string): string {
  const d = (dir ?? ".").trim() || ".";
  if (d.startsWith("/") || d.split("/").includes("..")) throw new Error(`deploy_dir ${d} must be a directory inside the source, relative to it`);
  return d;
}

/** The task spec that deploys the Worker. */
export function deploySpec(i: SpecInput): any {
  validate(i.config);
  const ref = blobRef(i.source_blob);
  if (!ref) throw new Error("source_blob is required: the blob with the Worker's source or bundle");
  const env: Record<string, string> = {
    CLOUDFLARE_ACCOUNT_ID: i.account_id,
    WORKER_NAME: i.config.script_name,
    DEPLOY_DIR: deployDir(i.deploy_dir),
    WRANGLER_VERSION: i.wrangler_version || WRANGLER_VERSION,
  };
  if (i.build_command) env.BUILD_COMMAND = i.build_command;
  return {
    image: i.image || IMAGE,
    entrypoint: ["sh", "-c"],
    command: [SCRIPT],
    env,
    files: { [TOML_PATH]: wranglerToml(i.config), [TOKEN_PATH]: i.token },
    blobs: { [SRC_DIR]: ref },
    outputs: [OUTPUT_PATH],
    timeout: 1200,
  };
}

/** What a deploy run reports in wrangler's output file. */
export interface Deployed {
  version_id: string;
  targets: string[];
  worker_name?: string;
}

/**
 * The deploy entry of wrangler's ND-JSON output file: one JSON object a
 * line, of which the line with type "deploy" says the version and targets.
 */
export function parseOutput(ndjson: string | undefined): Deployed | undefined {
  let found: Deployed | undefined;
  for (const line of String(ndjson ?? "").split("\n")) {
    const l = line.trim();
    if (!l) continue;
    let o: any;
    try {
      o = JSON.parse(l);
    } catch {
      continue;
    }
    if (o?.type === "deploy" && typeof o.version_id === "string" && o.version_id) {
      found = { version_id: o.version_id, targets: Array.isArray(o.targets) ? o.targets.filter((x: unknown) => typeof x === "string") : [], worker_name: o.worker_name };
    }
  }
  return found;
}

/** A Worker deployment as the deployments API lists it (newest first). */
export interface ScriptDeployment {
  annotations?: Record<string, string>;
  versions?: Array<{ version_id: string; percentage?: number }>;
}

/**
 * The versions live instead of ours when a deploy outside Monk replaced it,
 * or undefined when ours is still live. The newest deployment that isn't
 * one a secret change made (those carry the code they had) is the one that
 * counts; it may split traffic between versions, ours among them.
 */
export function driftedVersions(deployments: ScriptDeployment[], ours: string): string[] | undefined {
  const latest = deployments.find((d) => d.annotations?.["workers/triggered_by"] !== "secret");
  if (!latest) return undefined;
  const live = (latest.versions ?? []).map((v) => v.version_id);
  return live.includes(ours) ? undefined : live;
}

/** The task name for a hash of the inputs. */
export function taskName(inputs: string): string {
  return `${TASK_PREFIX}${inputs}`;
}

/** What a deploy run says: still going, deployed, or failed and why. */
export type Outcome =
  | { kind: "waiting"; why: string }
  | { kind: "done"; deployed: Deployed }
  | { kind: "failed"; why: string };

/** The last lines of what a run wrote, with anything secret taken out. */
function tail(s: unknown, secrets: string[]): string {
  let t = String(s ?? "").trim().split("\n").slice(-12).join("\n");
  for (const v of secrets) if (v) t = t.split(v).join("[redacted]");
  return t;
}

export function outcome(run: any, secrets: string[] = []): Outcome {
  if (!run) return { kind: "failed", why: "the deploy task is gone" };
  switch (run.state) {
    case "pending":
    case "running":
      return { kind: "waiting", why: `deploy task is ${run.state}` };
    case "stopping":
      return { kind: "waiting", why: "deploy task is stopping" };
    case "succeeded": {
      const d = parseOutput(run.outputs?.[OUTPUT_PATH]);
      if (!d) {
        const t = tail(run.stderr || run.stdout || run.error, secrets);
        return { kind: "failed", why: `wrangler deploy ended without reporting a deployed version${t ? `: ${t}` : ""}` };
      }
      return { kind: "done", deployed: d };
    }
    default: {
      const t = tail(run.stderr || run.error || run.stdout, secrets);
      const code = run.exitCode !== undefined && run.exitCode !== null ? ` (exit ${run.exitCode})` : "";
      return { kind: "failed", why: `deploy task ${run.state}${code}${t ? `: ${t}` : ""}` };
    }
  }
}

/** Run states that hold a task name and count against the grant's max. */
export function active(run: any): boolean {
  return !!run && ["pending", "running", "stopping", "lost"].includes(run.state);
}

/** What a readiness check does, given the run of the wanted inputs (or none) and the instance's other tasks. */
export type Step =
  | { kind: "start" }
  | { kind: "waiting"; why: string }
  | { kind: "done"; deployed: Deployed }
  | { kind: "failed"; why: string };

/**
 * The step for want's run (null when there is none) and others, the
 * instance's other deploy runs: start one when there is none and no other
 * deploy still holds the grant's one task; wait while one runs or stops;
 * else the run's outcome.
 */
export function step(run: any, others: any[], secrets: string[] = []): Step {
  if (!run) {
    const busy = others.find(active);
    if (busy) return { kind: "waiting", why: `an earlier deploy (${busy.name ?? "task"}) is ${busy.state}; deploying once it has ended` };
    return { kind: "start" };
  }
  return outcome(run, secrets);
}
