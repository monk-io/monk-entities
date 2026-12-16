// Tests for cloudflare-workers-deployment, run by `monk entity test src/cloudflare`.
//
// The deploy itself runs `wrangler deploy` in a task (the tasks module),
// which the test harness can't run: it gives instances no tasks grant, so
// tasks.start/list throw "has no tasks". What the task runs and how its
// result is read are plain functions (../workers-deploy.ts), tested here
// directly; the entity is tested with the fake API for everything around
// the deploy: ownership, the stub, secrets and deletion. The wrangler output
// below is what wrangler 4.173.1 wrote for a real deploy.
import { test, expect, Test } from "monk/test";
import { adoptionContract } from "../../monkec/test/adoption.ts";
import { CloudflareWorkersDeployment, CloudflareWorkersDeploymentDefinition } from "../workers-deployment.ts";
import {
  wranglerToml,
  validate,
  deploySpec,
  parseOutput,
  outcome,
  step,
  taskName,
  blobRef,
  driftedVersions,
  IMAGE,
  WRANGLER_VERSION,
  TOML_PATH,
  TOKEN_PATH,
  OUTPUT_PATH,
  SRC_DIR,
  type WranglerConfig,
} from "../workers-deploy.ts";
import { cloudflare, ACCOUNT } from "./fake-cloudflare.ts";
import { scripts, addScript, addNamespace, usage } from "./fake/workers.ts";
import { addApplication, applications } from "./fake/containers.ts";
import { live, testAccount, token } from "./recorded.ts";

const BASE: WranglerConfig = { script_name: "shop", main: "src/index.js", compatibility_date: "2025-04-01" };
const DIGEST = "registry.cloudflare.com/" + ACCOUNT + "/shop-web@sha256:" + "a".repeat(64);

// What the task writes and runs.

test("a plain Worker's wrangler.toml names it and serves it on workers.dev", () => {
  expect(wranglerToml(BASE)).toBe('name = "shop"\nmain = "src/index.js"\ncompatibility_date = "2025-04-01"\nworkers_dev = true\n');
});

test("bindings, vars and routes become their wrangler.toml tables", () => {
  const toml = wranglerToml({
    ...BASE,
    compatibility_flags: ["nodejs_compat"],
    vars: { APP_ENV: "production", "odd key": 'say "hi"\n' },
    r2: [{ name: "ASSETS", bucket_name: "shop-assets" }],
    kv: [{ name: "CACHE", namespace_id: "kv1" }],
    d1: [{ name: "DB", database_name: "shop", database_id: "d1" }],
    hyperdrive: [{ name: "PG", id: "hd1" }],
    queues: [{ name: "JOBS", queue_name: "shop-jobs" }],
    durable_objects: [{ name: "ROOMS", class_name: "Room", script_name: "chat" }],
    routes: [
      { pattern: "api.example.com/*", zone_name: "example.com" },
      { pattern: "admin.example.com/*", zone_id: "z1" },
      { pattern: "shop.example.com", custom_domain: true },
    ],
  });
  expect(toml).toContain('compatibility_flags = ["nodejs_compat"]');
  // Routes given: workers.dev off unless asked for.
  expect(toml).toContain("workers_dev = false");
  expect(toml).toContain(
    'routes = [\n  { pattern = "api.example.com/*", zone_name = "example.com" },\n  { pattern = "admin.example.com/*", zone_id = "z1" },\n  { pattern = "shop.example.com", custom_domain = true }\n]'
  );
  expect(toml).toContain('[vars]\nAPP_ENV = "production"\n"odd key" = "say \\"hi\\"\\n"');
  expect(toml).toContain('[[r2_buckets]]\nbinding = "ASSETS"\nbucket_name = "shop-assets"');
  expect(toml).toContain('[[kv_namespaces]]\nbinding = "CACHE"\nid = "kv1"');
  expect(toml).toContain('[[d1_databases]]\nbinding = "DB"\ndatabase_name = "shop"\ndatabase_id = "d1"');
  expect(toml).toContain('[[hyperdrive]]\nbinding = "PG"\nid = "hd1"');
  expect(toml).toContain('[[queues.producers]]\nbinding = "JOBS"\nqueue = "shop-jobs"');
  expect(toml).toContain('[[durable_objects.bindings]]\nname = "ROOMS"\nclass_name = "Room"\nscript_name = "chat"');
  // A class from another Worker isn't declared here.
  expect(toml.includes("[exports.")).toBe(false);
  expect(wranglerToml({ ...BASE, routes: [{ pattern: "a.example.com/*", zone_name: "example.com" }], workers_dev: true })).toContain("workers_dev = true");
});

test("a default-policy container gets its image, size, binding and an exports declaration", () => {
  const toml = wranglerToml({
    ...BASE,
    containers: [
      { class_name: "Api", image: "docker.io/library/nginx:alpine", instance_type: "lite", max_instances: 2, binding: "API" },
      { class_name: "Worker", image: "registry.cloudflare.com/acc/worker:1", vcpu: 1, memory_mib: 4096, disk_mb: 8000, name: "shop-jobs" },
    ],
  });
  expect(toml).toContain('[[durable_objects.bindings]]\nname = "API"\nclass_name = "Api"');
  expect(toml).toContain('[[containers]]\nclass_name = "Api"\nimage = "docker.io/library/nginx:alpine"\ninstance_type = "lite"\nmax_instances = 2');
  expect(toml).toContain('[[containers]]\nclass_name = "Worker"\nname = "shop-jobs"\nimage = "registry.cloudflare.com/acc/worker:1"\ninstance_type = { vcpu = 1, memory_mib = 4096, disk_mb = 8000 }');
  expect(toml).toContain('[exports.Api]\ntype = "durable-object"\nstorage = "sqlite"');
  expect(toml).toContain('[exports.Worker]\ntype = "durable-object"\nstorage = "sqlite"');
});

test("Durable Object classes are declared as exports, a migration, or not at all", () => {
  const c: WranglerConfig = { ...BASE, containers: [{ class_name: "Api", image: "docker.io/library/nginx:alpine" }] };
  expect(wranglerToml({ ...c, durable_object_declaration: "migrations" })).toContain('[[migrations]]\ntag = "v1"\nnew_sqlite_classes = ["Api"]');
  expect(wranglerToml({ ...c, durable_object_declaration: "migrations", durable_object_migration_tag: "v2" })).toContain('tag = "v2"');
  const none = wranglerToml({ ...c, durable_object_declaration: "none" });
  expect(none.includes("[exports.") || none.includes("[[migrations]]")).toBe(false);
  // durable_object_classes replaces the containers' classes.
  const listed = wranglerToml({ ...c, durable_object_classes: ["Api", "Room"] });
  expect(listed).toContain("[exports.Room]");
  expect(listed).toContain("[exports.Api]");
});

test("a durable_object container gets its digest-pinned images and nothing of the default policy", () => {
  const c: WranglerConfig = {
    ...BASE,
    containers: [{ class_name: "Sandbox", scheduling_policy: "durable_object", images: { web: DIGEST, "tool.v2": DIGEST }, binding: "SANDBOX" }],
  };
  validate(c);
  const toml = wranglerToml(c);
  expect(toml).toContain('[[containers]]\nclass_name = "Sandbox"\nscheduling_policy = "durable_object"');
  expect(toml).toContain(`[containers.images.web]\nimage = "${DIGEST}"`);
  expect(toml).toContain(`[containers.images."tool.v2"]\nimage = "${DIGEST}"`);
  expect(toml.includes("instance_type") || toml.includes("max_instances")).toBe(false);
  expect(toml).toContain('[exports.Sandbox]\ntype = "durable-object"\nstorage = "sqlite"');
  // Images can be left out: wrangler deploy provisions the application.
  validate({ ...BASE, containers: [{ class_name: "Sandbox", scheduling_policy: "durable_object" }] });
});

test("containers that can't deploy from the task, or mix the policies up, are refused with every reason", () => {
  const bad = (containers: any[]) => () => validate({ ...BASE, containers });
  expect(bad([{ class_name: "Api", image: "./Dockerfile" }])).toThrow(/Dockerfile; the deploy task has no Docker daemon/);
  expect(bad([{ class_name: "Api", image: "containers/Dockerfile.prod" }])).toThrow(/Dockerfile/);
  expect(bad([{ class_name: "Api", image: "nginx:alpine" }])).toThrow(/must be a registry reference/);
  expect(bad([{ class_name: "Api" }])).toThrow(/image is required/);
  expect(bad([{ image: "docker.io/library/nginx:alpine" }])).toThrow(/class_name is required/);
  expect(bad([{ class_name: "Api", image: "docker.io/library/nginx:alpine", instance_type: "lite", vcpu: 1 }])).toThrow(/not both/);
  expect(bad([{ class_name: "Api", image: "docker.io/library/nginx:alpine", instance_type: "huge" }])).toThrow(/instance_type must be one of/);
  expect(bad([{ class_name: "Api", image: "docker.io/library/nginx:alpine", images: { a: DIGEST } }])).toThrow(/images is for scheduling_policy: durable_object/);
  expect(bad([{ class_name: "S", scheduling_policy: "durable_object", image: "docker.io/library/nginx:alpine", max_instances: 3 }])).toThrow(
    /image is for the default scheduling policy[\s\S]*max_instances is for the default scheduling policy/
  );
  expect(bad([{ class_name: "S", scheduling_policy: "durable_object", images: { web: "registry.cloudflare.com/acc/web:latest" } }])).toThrow(/pinned by digest/);
  expect(bad([{ class_name: "S", scheduling_policy: "durable_object", images: { web: "docker.io/acc/web@sha256:" + "a".repeat(64) } }])).toThrow(/pinned by digest/);
  expect(bad([{ class_name: "S", scheduling_policy: "durable_object", images: {} }])).toThrow(/images is empty/);
  expect(bad([{ class_name: "S", scheduling_policy: "regional", image: "docker.io/library/nginx:alpine" }])).toThrow(/default or durable_object/);
  expect(() => validate({ ...BASE, routes: [{ pattern: "a.example.com/*" }] })).toThrow(/zone_name or zone_id, or custom_domain/);
  expect(() => validate({ ...BASE, durable_object_declaration: "both" })).toThrow(/exports, migrations or none/);
  expect(() => validate({ ...BASE, main: "" })).toThrow(/main is required/);
});

test("the deploy task gets the config and token as files, the source as a blob and its other inputs in the environment", () => {
  const spec = deploySpec({
    config: { ...BASE, vars: { APP_ENV: "prod" } },
    source_blob: "blobs://9f2c1e",
    deploy_dir: "dist",
    build_command: "npm ci",
    account_id: ACCOUNT,
    token: "cf-token-123",
  });
  expect(spec.image).toBe(IMAGE);
  expect(spec.entrypoint).toEqual(["sh", "-c"]);
  expect(spec.env).toEqual({
    CLOUDFLARE_ACCOUNT_ID: ACCOUNT,
    WORKER_NAME: "shop",
    DEPLOY_DIR: "dist",
    WRANGLER_VERSION,
    BUILD_COMMAND: "npm ci",
  });
  expect(spec.files[TOML_PATH]).toBe(wranglerToml({ ...BASE, vars: { APP_ENV: "prod" } }));
  // The token is a file the script reads and deletes first, and only the
  // wrangler line gets it: build_command (npm ci and its install scripts)
  // runs without it in its environment.
  expect(spec.files[TOKEN_PATH]).toBe("cf-token-123");
  const script: string = spec.command[0];
  const lines = script.split("\n");
  const at = (re: RegExp) => lines.findIndex((l) => re.test(l));
  expect(at(/^rm -f "\/tmp\/monk-secret/)).toBeLessThan(at(/sh -c "\$BUILD_COMMAND"/));
  expect(at(/sh -c "\$BUILD_COMMAND"/)).toBeLessThan(at(/CLOUDFLARE_API_TOKEN=/));
  expect(lines.filter((l) => l.includes("CLOUDFLARE_API_TOKEN")).length).toBe(1);
  expect(at(/CLOUDFLARE_API_TOKEN="\$token" .*wrangler@/)).toBeGreaterThan(-1);
  expect(/export[^\n]*\btoken\b/.test(script)).toBe(false);
  // monk load leaves blobs://<hash>; the tasks module takes the bare name or hash.
  expect(spec.blobs).toEqual({ [SRC_DIR]: "9f2c1e" });
  expect(spec.outputs).toEqual([OUTPUT_PATH]);
  expect(spec.command[0]).toContain(`WRANGLER_OUTPUT_FILE_PATH="${OUTPUT_PATH}"`);
  // Inputs never reach the script's text.
  expect(["cf-token-123", "shop", "npm ci", "prod"].some((v) => spec.command[0].includes(v))).toBe(false);
  const plain = deploySpec({ config: BASE, source_blob: "worker", account_id: ACCOUNT, token: "t", image: "node:22", wrangler_version: "4.100.0" });
  expect(plain.image).toBe("node:22");
  expect(plain.env.DEPLOY_DIR).toBe(".");
  expect(plain.env.WRANGLER_VERSION).toBe("4.100.0");
  expect(plain.env.BUILD_COMMAND).toBeUndefined();
  expect(blobRef("blobs://worker")).toBe("worker");
});

test("a deploy task is refused before it starts for a bad deploy_dir, no blob, or a bad definition", () => {
  const spec = (over: any) => () => deploySpec({ config: BASE, source_blob: "worker", account_id: ACCOUNT, token: "t", ...over });
  expect(spec({ deploy_dir: "/etc" })).toThrow(/inside the source/);
  expect(spec({ deploy_dir: "../up" })).toThrow(/inside the source/);
  expect(spec({ source_blob: "" })).toThrow(/source_blob is required/);
  expect(spec({ config: { ...BASE, containers: [{ class_name: "A", image: "Dockerfile" }] } })).toThrow(/Dockerfile/);
});

const WRANGLER_OUTPUT =
  '{"type":"wrangler-session","version":1,"wrangler_version":"4.173.1","command_line_args":["deploy"],"log_file_path":"/tmp/monk-home/.wrangler/logs/x.log","timestamp":"2026-12-16T02:07:54.671Z"}\n' +
  '{"type":"deploy","version":1,"worker_name":"monk-test-wd-probe","worker_tag":"0123","version_id":"1f74286a-a009-4420-8e95-0ece62394f18","targets":["https://monk-test-wd-probe.monk-io.workers.dev"],"worker_name_overridden":false,"bundle_size":{"raw_bytes":482,"gzip_bytes":304},"timestamp":"2026-12-16T02:08:05.120Z"}\n';

test("wrangler's output file says the deployed version and where it runs", () => {
  expect(parseOutput(WRANGLER_OUTPUT)).toEqual({
    version_id: "1f74286a-a009-4420-8e95-0ece62394f18",
    targets: ["https://monk-test-wd-probe.monk-io.workers.dev"],
    worker_name: "monk-test-wd-probe",
  });
  expect(parseOutput('{"type":"wrangler-session"}\nnot json\n')).toBeUndefined();
  expect(parseOutput(undefined)).toBeUndefined();
});

test("a deploy run's outcome: waiting, deployed, or failed with the end of its output and no token", () => {
  expect(outcome({ state: "pending" })).toEqual({ kind: "waiting", why: "deploy task is pending" });
  expect(outcome({ state: "running" }).kind).toBe("waiting");
  expect(outcome({ state: "succeeded", outputs: { [OUTPUT_PATH]: WRANGLER_OUTPUT } })).toEqual({
    kind: "done",
    deployed: { version_id: "1f74286a-a009-4420-8e95-0ece62394f18", targets: ["https://monk-test-wd-probe.monk-io.workers.dev"], worker_name: "monk-test-wd-probe" },
  });
  const noVersion = outcome({ state: "succeeded", outputs: {}, stderr: "something odd" });
  expect(noVersion).toEqual({ kind: "failed", why: "wrangler deploy ended without reporting a deployed version: something odd" });
  const failed = outcome(
    { state: "failed", exitCode: 1, stderr: "installing\n✘ [ERROR] Authentication error [code: 10000] for token tok-secret\n" },
    ["tok-secret"]
  );
  expect(failed).toEqual({ kind: "failed", why: "deploy task failed (exit 1): installing\n✘ [ERROR] Authentication error [code: 10000] for token [redacted]" });
  expect(outcome({ state: "lost", error: "monkd on its node stopped" })).toEqual({ kind: "failed", why: "deploy task lost: monkd on its node stopped" });
  expect(outcome(undefined).kind).toBe("failed");
});

test("a readiness check starts a deploy only when no other deploy holds the task", () => {
  expect(step(undefined, [])).toEqual({ kind: "start" });
  expect(step(undefined, [{ name: "deploy-old", state: "succeeded" }, { name: "deploy-x", state: "failed" }])).toEqual({ kind: "start" });
  expect(step(undefined, [{ name: "deploy-old", state: "stopping" }])).toEqual({
    kind: "waiting",
    why: "an earlier deploy (deploy-old) is stopping; deploying once it has ended",
  });
  expect(step({ name: "deploy-new", state: "running" }, []).kind).toBe("waiting");
  expect(step({ name: "deploy-new", state: "failed", exitCode: 2 }, []).kind).toBe("failed");
  expect(taskName("0123456789abcdef")).toBe("deploy-0123456789abcdef");
  expect(/^[a-z0-9-]{1,63}$/.test(taskName("0123456789abcdef"))).toBe(true);
});

test("a version deployed outside Monk is drift; a secret change is not", () => {
  const dep = (by: string, ...versions: string[]) => ({ annotations: { "workers/triggered_by": by }, versions: versions.map((version_id) => ({ version_id, percentage: 100 })) });
  expect(driftedVersions([dep("upload", "v1")], "v1")).toBeUndefined();
  expect(driftedVersions([dep("secret", "v2"), dep("upload", "v1")], "v1")).toBeUndefined();
  expect(driftedVersions([dep("upload", "v3"), dep("upload", "v1")], "v1")).toEqual(["v3"]);
  expect(driftedVersions([dep("rollback", "v0"), dep("upload", "v1")], "v1")).toEqual(["v0"]);
  // A gradual deploy that still sends some traffic to ours.
  expect(driftedVersions([dep("upload", "v4", "v1")], "v1")).toBeUndefined();
  expect(driftedVersions([], "v1")).toBeUndefined();
});

// The entity against the real API, around a deploy made outside the test.
//
// Before recording, deploy monk-test-wd-e2e as the deploy task would (the
// spec deploySpec builds for this definition, with a lite nginx container),
// and set its tags to
// ["monk.io/owner=templates/local/enttest/cloudflare-workers-deployment-1"].
// Then record with test/.env as test/recorded.ts says.
const RECORDED = "recorded: a deployed Worker's secrets are kept, and deleting it deletes its container application";

function recordedDef(t: Test): CloudflareWorkersDeploymentDefinition {
  return {
    account_id: testAccount(t),
    script_name: "monk-test-wd-e2e",
    source_blob: "blobs://e2e",
    deploy_dir: "app",
    main: "index.js",
    compatibility_date: "2025-04-01",
    vars: { APP_ENV: "e2e" },
    containers: [{ class_name: "MonkTestContainer", image: "docker.io/library/nginx:alpine", instance_type: "lite", max_instances: 1, binding: "C" }],
    secrets: { MONK_TEST_SECRET: "monk-test-wd-secret" },
  };
}

test(RECORDED, (t) => {
  live(t);
  const d = t.entity(CloudflareWorkersDeployment, recordedDef(t));
  token(t, d);
  d.secret("monk-test-wd-secret", "monk-test-secret-value");
  d.create();
  expect(d.state.existing).toBe(false);
  expect(d.state.id).toBe("monk-test-wd-e2e");
  expect(Object.keys(d.state.secret_hashes ?? {})).toEqual(["MONK_TEST_SECRET"]);
  // The same secret again: nothing is sent.
  const writes = () => t.http.requests().filter((q) => !q.startsWith("GET ") && !q.startsWith("POST https://api.cloudflare.com/client/v4/graphql")).length;
  const before = writes();
  d.update();
  if (!t.exploring) expect(writes()).toBe(before);
  d.do("get-info");
  expect(d.output.join("\n")).toContain("monk.io/owner=templates/local/enttest/cloudflare-workers-deployment-1");
  d.delete();
  if (!t.exploring) {
    const out = d.output.join("\n");
    expect(out).toContain("Deleted container application monk-test-wd-e2e-monktestcontainer");
    expect(out).toContain("Deleted Worker script monk-test-wd-e2e");
  }
});

// The entity, with the fake API.

const DEF: CloudflareWorkersDeploymentDefinition = {
  account_id: ACCOUNT,
  script_name: "shop",
  source_blob: "blobs://shop-worker",
  main: "src/index.js",
  compatibility_date: "2025-04-01",
};

function setup(t: Test, over: Partial<CloudflareWorkersDeploymentDefinition> = {}) {
  const api = t.use(cloudflare);
  const d = t.entity(CloudflareWorkersDeployment, { ...DEF, ...over } as CloudflareWorkersDeploymentDefinition);
  d.secret("cloudflare-api-token", "t");
  return { api, d };
}

test("a deployment reserves its script with a stub carrying Monk's owner tag, and sets its secrets through the API", (t) => {
  const { api, d } = setup(t, { secrets: { DATABASE_URL: "shop-db-url" } });
  d.secret("shop-db-url", "postgres://user:pw@db/shop");
  d.create();
  const s = scripts(api.state).get("shop");
  expect(s?.tags).toEqual([`monk.io/owner=${(s?.tags[0] ?? "").slice("monk.io/owner=".length)}`]);
  expect(s?.tags[0]).toMatch(/^monk\.io\/owner=templates\/local\/\S+/);
  expect(s?.code).toContain("monk: pending");
  expect(s?.secrets.get("DATABASE_URL")).toBe("postgres://user:pw@db/shop");
  expect(d.state.id).toBe("shop");
  expect(d.state.existing).toBe(false);
  // State keeps a keyed hash, never the value.
  expect(Object.keys(d.state.secret_hashes ?? {})).toEqual(["DATABASE_URL"]);
  expect(JSON.stringify(d.state).includes("postgres://")).toBe(false);
  // The harness has no tasks: the deploy isn't started, and readiness says why.
  if (!t.exploring) expect(d.output.join("\n")).toContain("Deploy not started yet");
  expect(() => d.checkReadiness()).toThrow(/tasks/);
});

test("a deployment refuses a definition that can't deploy before touching anything", (t) => {
  const { api, d } = setup(t, { containers: [{ class_name: "Api", image: "./Dockerfile" }] });
  expect(() => d.create()).toThrow(/Dockerfile; the deploy task has no Docker daemon/);
  expect(api.state.changes).toEqual([]);
});

test("a deployment whose Monk secret is missing fails clearly", (t) => {
  const { d } = setup(t, { secrets: { DATABASE_URL: "shop-db-url" } });
  expect(() => d.create()).toThrow(/secrets.DATABASE_URL: Monk secret shop-db-url is not set/);
});

test("an update sends a changed secret again, removes a dropped one, and leaves the rest", (t) => {
  const { api, d } = setup(t, { secrets: { A: "sec-a", B: "sec-b" } });
  d.secret("sec-a", "one");
  d.secret("sec-b", "two");
  d.create();
  const writes = () => api.state.changes.filter((c) => c.startsWith("PUT secret") || c.startsWith("DELETE secret"));
  const before = writes().length;
  d.update();
  expect(writes().length).toBe(before);

  d.secret("sec-a", "uno");
  d.update();
  expect(scripts(api.state).get("shop")?.secrets.get("A")).toBe("uno");
  if (!t.exploring) expect(writes().slice(before)).toEqual(["PUT secret shop A"]);

  d.redefine({ ...DEF, secrets: { A: "sec-a" } });
  d.update();
  expect([...(scripts(api.state).get("shop")?.secrets.keys() ?? [])]).toEqual(["A"]);
  expect(Object.keys(d.state.secret_hashes ?? {})).toEqual(["A"]);

  // Removed outside Monk: set again.
  scripts(api.state).get("shop")?.secrets.clear();
  d.update();
  expect(scripts(api.state).get("shop")?.secrets.get("A")).toBe("uno");
});

test("a deployment renamed in its definition is refused, and its Worker is left running", (t) => {
  const { api, d } = setup(t);
  d.create();
  d.redefine({ ...DEF, script_name: "shop-2" });
  expect(() => d.update()).toThrow(/Worker shop can't be renamed to shop-2/);
  expect(d.state.id).toBe("shop");
  expect(scripts(api.state).has("shop")).toBe(true);
  expect(scripts(api.state).has("shop-2")).toBe(false);
});

test("a deployment whose script was deleted outside Monk reserves it again on update", (t) => {
  const { api, d } = setup(t);
  d.create();
  scripts(api.state).clear();
  d.update();
  expect(scripts(api.state).get("shop")?.tags[0]).toMatch(/^monk\.io\/owner=/);
  expect(d.state.id).toBe("shop");
});

test("an adopted script is watched: never deployed to, changed or deleted", (t) => {
  const { api, d } = setup(t, { adopt: true, secrets: { A: "sec-a" } });
  d.secret("sec-a", "one");
  addScript(api.state, "shop", { tags: ["team=web"], code: "their code" });
  d.create();
  expect(d.state.existing).toBe(true);
  // Ready while the script exists; no deploy is started.
  d.waitReady();
  d.update();
  d.delete();
  expect(api.state.changes).toEqual([]);
  expect(scripts(api.state).get("shop")?.code).toBe("their code");
  expect(scripts(api.state).get("shop")?.secrets.size).toBe(0);
});

test("deleting a deployment deletes its script and its container applications, and no one else's", (t) => {
  const { api, d } = setup(t);
  d.create();
  const web = addNamespace(api.state, "shop", "Api", true);
  const sandbox = addNamespace(api.state, "shop", "Sandbox", true);
  addApplication(api.state, "shop-api", { durable_objects: { namespace_id: web.id } });
  addApplication(api.state, "shop-sandbox", { scheduling_policy: "durable_object", durable_objects: { namespace_id: sandbox.id } } as any);
  addScript(api.state, "other");
  const theirs = addNamespace(api.state, "other", "Api", true);
  addApplication(api.state, "other-api", { durable_objects: { namespace_id: theirs.id } });
  d.waitDeleted();
  expect(scripts(api.state).has("shop")).toBe(false);
  expect([...applications(api.state).values()].map((a) => a.name)).toEqual(["other-api"]);
  expect(scripts(api.state).has("other")).toBe(true);
  if (!t.exploring) {
    expect(api.state.changes.filter((c) => c.startsWith("DELETE"))).toEqual([
      "DELETE container application shop-api",
      "DELETE container application shop-sandbox",
      "DELETE script shop",
    ]);
  }
});

test("deleting a deployment whose script is already gone deletes the container applications it left", (t) => {
  const { api, d } = setup(t);
  d.create();
  const ns = addNamespace(api.state, "shop", "Api", true);
  addApplication(api.state, "shop-api", { durable_objects: { namespace_id: ns.id } });
  // Deleted outside Monk: Cloudflare removed the namespace and kept the application.
  scripts(api.state).delete("shop");
  api.state.stores.do_namespaces.delete(ns.id);
  // An application of another live script with the same prefix stays.
  addScript(api.state, "shop-admin");
  const admin = addNamespace(api.state, "shop-admin", "Ui", true);
  addApplication(api.state, "shop-admin-ui", { durable_objects: { namespace_id: admin.id } });
  d.delete();
  expect([...applications(api.state).values()].map((a) => a.name)).toEqual(["shop-admin-ui"]);
  expect(d.output.join("\n")).toContain("already gone");
});

test("deleting a deployment leaves a script that now carries another owner's marker", (t) => {
  const { api, d } = setup(t);
  d.create();
  const s = scripts(api.state).get("shop");
  if (s) s.tags = ["monk.io/owner=templates/local/elsewhere/other"];
  d.delete();
  expect(scripts(api.state).has("shop")).toBe(true);
  expect(d.output.join("\n")).toContain("another owner's marker");
});

test("a deployment's costs are its Worker's usage at Workers Paid rates", (t) => {
  const { api, d } = setup(t);
  d.create();
  usage(api.state).set("shop", { requests: 20_000_000, cpuTimeUs: 100_000_000_000 });
  d.do("costs");
  if (!t.exploring) {
    expect(JSON.parse(d.output[d.output.length - 1])).toEqual({ type: "cloudflare-workers-deployment", costs: { month: { amount: "8.00", currency: "USD" } } });
  }
  d.do("get-cost-estimate");
  expect(d.output.join("\n")).toContain("Total:");
  d.do("get-info");
  expect(d.output.join("\n")).toContain('"script"');
});

let contractApi: any;
adoptionContract("a Worker deployment's script", {
  entity: CloudflareWorkersDeployment,
  definition: { ...DEF, permissions: { secrets: ["cloudflare-api-token"] } } as CloudflareWorkersDeploymentDefinition,
  setup: (t) => {
    contractApi = t.use(cloudflare);
    t.secret("cloudflare-api-token", "t");
  },
  foreign: (_t) => {
    addScript(contractApi.state, "shop", { tags: ["cf:service=other"] });
  },
  exists: (_t) => scripts(contractApi.state).has("shop"),
  writes: (_t) => contractApi.state.changes.length,
  loseCreate: (_t) => contractApi.fault("PUT /accounts/:account/workers/scripts/:name", "lost", { times: 1 }),
});
