// Tests for cloudflare-container-application, run by `monk entity test src/cloudflare`.
//
// The recorded test read a real application once: the Worker
// monk-test-containers, deployed with one lite nginx container
// (class MonkTestContainer) through cloudflare/wrangler-deploy's script,
// then deleted. To record it again, deploy such a Worker first (the entity
// only reads), then record with test/.env as test/recorded.ts says.
import { test, expect, Test } from "monk/test";
import { CloudflareContainerApplication, CloudflareContainerApplicationDefinition, monthlyCost } from "../container-application.ts";
import { cloudflare, ACCOUNT } from "./fake-cloudflare.ts";
import { addApplication, addInstance, startRollout, finishRollout, applications } from "./fake/containers.ts";
import { live, token } from "./recorded.ts";

const RECORDED = "recorded: a Worker's container application is found, watched and costed";

function recordedDef(t: Test): CloudflareContainerApplicationDefinition {
  // Account routes carry the account in the path. A secret t.env value is
  // redacted in the recording and replays wouldn't match, so it is recorded
  // as is and scrub-recordings.py replaces it with the fake ACCOUNT.
  return { account_id: t.env("CLOUDFLARE_ACCOUNT_ID", ACCOUNT), worker_name: "monk-test-containers", class_name: "MonkTestContainer" };
}

/** The costs action's JSON: its last line (retries print before it). */
function costsOf(output: string[]): any {
  return JSON.parse(output[output.length - 1]);
}

/** Requests that could change something: the entity must send none. */
function writes(t: Test): string[] {
  return t.http.requests().filter((q) => !q.startsWith("GET "));
}

test(RECORDED, (t) => {
  live(t);
  const a = t.entity(CloudflareContainerApplication, recordedDef(t));
  token(t, a);
  a.create();
  a.waitReady(20);
  expect(a.state.name).toBe("monk-test-containers-monktestcontainer");
  expect(a.state.id).toBeTruthy();
  expect(a.state.instance_type).toBe("lite");
  expect(a.state.max_instances).toBe(1);
  // Recordings redact fields named image (as pictures of people), so the
  // image itself is checked on live runs only.
  expect(a.state.image).toBeTruthy();
  if (t.live) expect(a.state.image).toMatch(/^docker\.io\/library\/nginx:/);
  if (!t.exploring) expect(a.state.rollout_status).toBe("completed");

  a.update();
  a.do("get-info");
  expect(a.output.join("\n")).toContain("monk-test-containers-monktestcontainer");
  a.do("list-instances");
  if (!t.exploring) expect(a.output.join("\n")).toContain("Instances of monk-test-containers-monktestcontainer");
  a.do("get-cost-estimate");
  expect(a.output.join("\n")).toContain("Total:");
  a.do("costs");
  expect(costsOf(a.output).costs.month.amount).toBe("4.57");

  a.delete();
  expect(a.output.join("\n")).toContain("left as it is");
  expect(writes(t)).toEqual([]);
});

// The fake API, for what a recording can't show.

const DEF: CloudflareContainerApplicationDefinition = { account_id: ACCOUNT, worker_name: "shop", class_name: "ApiContainer" };

function setup(t: Test) {
  const api = t.use(cloudflare);
  const a = t.entity(CloudflareContainerApplication, DEF);
  a.secret("cloudflare-api-token", "t");
  return { api, a };
}

test("an application is found by the name Cloudflare gives it, and nothing is changed", (t) => {
  const { api, a } = setup(t);
  const app = addApplication(api.state, "shop-apicontainer");
  addApplication(api.state, "shop-other");
  a.create();
  a.waitReady();
  expect(a.state.id).toBe(app.id);
  expect(a.state.instance_type).toBe("lite");
  expect(a.state.rollout_status).toBe("none");
  expect(a.state.instances_healthy).toBe(1);
  a.update();
  a.delete();
  expect(applications(api.state).size).toBe(2);
  expect(api.state.changes).toEqual([]);
  expect(writes(t)).toEqual([]);
});

test("an application named in the definition, or with an environment, is found by that name", (t) => {
  const api = t.use(cloudflare);
  const app = addApplication(api.state, "custom-app", {
    configuration: { image: "registry.cloudflare.com/x/app:2", vcpu: 1, memory: "6GiB", memory_mib: 6144, disk: { size_mb: 12000, size: "12GB" } },
  });
  const staging = addApplication(api.state, "shop-apicontainer-staging");
  const named = t.entity(CloudflareContainerApplication, { account_id: ACCOUNT, name: "custom-app" });
  named.secret("cloudflare-api-token", "t");
  named.create();
  expect(named.state.id).toBe(app.id);
  expect(named.state.instance_type).toBe("standard-2");
  const env = t.entity(CloudflareContainerApplication, { ...DEF, environment: "staging" });
  env.secret("cloudflare-api-token", "t");
  env.create();
  expect(env.state.id).toBe(staging.id);
});

test("an application that isn't there fails clearly and costs nothing", (t) => {
  const { a } = setup(t);
  expect(() => a.create()).toThrow(/No container application shop-apicontainer in the account/);
  expect(() => a.checkReadiness()).toThrow();
  a.do("costs");
  expect(costsOf(a.output).costs.month.amount).toBe("0.00");
  a.do("get-cost-estimate");
  expect(a.output.join("\n")).toContain("not found");
});

test("a definition with neither name nor worker_name and class_name is refused", (t) => {
  t.use(cloudflare);
  const a = t.entity(CloudflareContainerApplication, { account_id: ACCOUNT, worker_name: "shop" });
  a.secret("cloudflare-api-token", "t");
  expect(() => a.create()).toThrow(/Give name, or worker_name and class_name/);
});

test("an application is not ready while a rollout is in progress, and ready once it finished", (t) => {
  const { api, a } = setup(t);
  const app = addApplication(api.state, "shop-apicontainer");
  a.create();
  startRollout(api.state, app, "docker.io/library/nginx:stable-alpine");
  expect(() => a.checkReadiness()).toThrow();
  a.update();
  expect(a.state.rollout_status).toBe("progressing");
  finishRollout(api.state, app);
  a.checkReadiness();
  expect(a.state.rollout_status).toBe("completed");
  expect(a.state.version).toBe(2);
  expect(a.state.image).toBe("docker.io/library/nginx:stable-alpine");
});

test("an application with instances starting or failed, or a reverted rollout, is not ready", (t) => {
  const { api, a } = setup(t);
  const app = addApplication(api.state, "shop-apicontainer");
  app.health.instances.scheduling = 1;
  a.create();
  expect(() => a.checkReadiness()).toThrow();
  app.health.instances.scheduling = 0;
  app.health.instances.failed = 1;
  expect(() => a.checkReadiness()).toThrow();
  app.health.instances.failed = 0;
  a.checkReadiness();
  startRollout(api.state, app, "docker.io/library/nginx:broken");
  finishRollout(api.state, app, "reverted");
  expect(() => a.checkReadiness()).toThrow();
  a.update();
  expect(a.state.rollout_status).toBe("reverted");
  expect(a.state.image).toBe("docker.io/library/nginx:alpine");
});

test("running instances are listed", (t) => {
  const { api, a } = setup(t);
  const app = addApplication(api.state, "shop-apicontainer");
  a.create();
  a.do("list-instances");
  expect(a.output.join("\n")).toContain("No instances");
  addInstance(api.state, app, "tenant-a");
  a.do("list-instances");
  expect(a.output.join("\n")).toMatch(/tenant-a\s+running\s+iad19 ENAM/);
});

test("a listing that fails is not taken for no application", (t) => {
  const { api, a } = setup(t);
  addApplication(api.state, "shop-apicontainer");
  api.fault("GET /accounts/:account/containers/applications", 403, { times: 10 });
  expect(() => a.create()).toThrow(/403/);
  a.do("costs");
  const month = costsOf(a.output).costs.month;
  expect(month.amount).toBe("0.00");
  expect(month.error).toBeTruthy();
});

test("costs follow the instance size and the assumptions", (t) => {
  const lite = { vcpu: 1 / 16, memory_mib: 256, disk_mb: 2000 };
  // 730 h of one lite instance: 182.5 GiB-h memory, 2737.5 vCPU-min, 1460 GB-h disk.
  expect(monthlyCost(lite, 730, 1, 1, true).total.toFixed(2)).toBe("4.57");
  expect(monthlyCost(lite, 730, 1, 1, false).total.toFixed(2)).toBe("5.30");
  // Within the included usage: nothing to pay.
  expect(monthlyCost(lite, 10, 1, 1, true).total).toBe(0);
  const std1 = { vcpu: 0.5, memory_mib: 4096, disk_mb: 8000 };
  const c = monthlyCost(std1, 100, 2, 0.5, true);
  expect(c.memory.toFixed(3)).toBe("6.975");
  expect(c.cpu.toFixed(2)).toBe("3.15");
  expect(c.disk.toFixed(4)).toBe("0.3528");

  const { api, a } = setup(t);
  addApplication(api.state, "shop-apicontainer", {
    configuration: { image: "docker.io/library/nginx:alpine", vcpu: 0.5, memory: "4GiB", memory_mib: 4096, disk: { size_mb: 8000, size: "8GB" } },
  });
  a.redefine({ ...DEF, active_hours_per_month: 100, active_instances: 2, cpu_utilization: 0.5 });
  a.do("costs");
  expect(costsOf(a.output)).toEqual({ type: "cloudflare-container-application", costs: { month: { amount: "10.48", currency: "USD" } } });
  a.do("get-cost-estimate");
  const out = a.output.join("\n");
  expect(out).toContain("standard-1");
  expect(out).toContain("2 instance(s) awake 100 h a month, using 50% of the vCPU");
  expect(out).toContain("$10.48 per month");
});
