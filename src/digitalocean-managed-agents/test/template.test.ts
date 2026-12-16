// Tests for the template entity, run by `monk entity test src/digitalocean-managed-agents`
// against the fake in fake-do-managed-agents.ts.
import { test, expect, Test } from "monk/test";
import { Template, TemplateDefinition } from "../template.ts";
import { fake, expectUnset } from "./harness.ts";

// ------------------------------------------------------------ template

function template(t: Test, extra: Partial<TemplateDefinition> = {}) {
    return t.entity(Template, {
        name: "agent-base", base_template: "coding-opencode", source_oci_ref: "registry.digitalocean.com/my-team/agent-base:1.0", ...extra,
    } as any);
}

test("a template goes through its lifecycle: build, rebuild on change, delete", (t) => {
    const api = fake(t);
    const tp = template(t);
    tp.create();
    tp.waitReady();
    expect(api.state.templates.size).toBe(1);
    expectUnset(tp.state.existing);
    expect(tp.state.status).toBe("TEMPLATE_STATUS_READY");
    tp.redefine({ ...tp.definition, source_oci_ref: "registry.digitalocean.com/my-team/agent-base:1.1" });
    tp.update();
    const made = [...api.state.templates.values()][0];
    expect(made.spec.image.tag).toBe("1.1");
    if (!t.exploring) expect(made._builds.length).toBe(2);
    tp.waitReady();
    // An update that changes nothing starts no build. (A PUT whose answer is
    // lost is sent again, as PUTs are, and so builds twice.)
    const builds = made._builds.length;
    tp.redefine({ ...tp.definition });
    tp.update();
    expect(made._builds.length).toBe(builds);
    tp.waitDeleted();
    expect(api.state.templates.size).toBe(0);
});

test("a template deleted while it builds is deleted once the build ends", (t) => {
    const api = fake(t);
    const tp = template(t);
    tp.create();
    expect([...api.state.templates.values()][0].status).toBe("TEMPLATE_STATUS_PENDING");
    tp.delete();
    expect(api.state.templates.size).toBe(0);
    expect(tp.output.join("\n")).toContain("still building; waiting for the build to end");
    expect(tp.state.template_id ?? undefined).toBe(undefined);
}, { explore: false }); // waits on the fake's build, which a fault's retries also move on; the lifecycle test explores delete

test("a template whose build doesn't end in ten minutes isn't deleted, and says why", (t) => {
    const api = fake(t);
    api.state.buildReads = 1000;
    const tp = template(t);
    tp.create();
    expect(() => tp.delete()).toThrow(/still building after the 10 minutes a delete waits for builds.*delete it again once its build ends/);
    expect(api.state.templates.size).toBe(1);
}, { explore: false }); // expects the delete to fail

test("a failed build fails the readiness check with the build's error", (t) => {
    const api = fake(t);
    api.state.failingBuilds.set("agent-base", "image not found: registry.digitalocean.com/my-team/agent-base:1.0");
    const tp = template(t);
    tp.create();
    expect(() => tp.waitReady()).toThrow(/failed to build: image not found/);
}, { explore: false }); // expects the readiness check to throw

test("a template someone else made is refused, and with adopt: true used, not rebuilt, and left in place", (t) => {
    const api = fake(t);
    const first = template(t);
    first.create();
    first.waitReady();
    expect(() => template(t).create()).toThrow(/template agent-base exists already and was not created by this entity; set adopt: true/);
    const tp = template(t, { adopt: true });
    tp.create();
    expect(tp.state.existing).toBe(true);
    tp.redefine({ ...tp.definition, source_oci_ref: "registry.digitalocean.com/other/image:2" });
    tp.update();
    expect(api.state.bodies.some((b) => b.route.startsWith("PUT"))).toBe(false);
    tp.waitDeleted();
    expect(api.state.templates.size).toBe(1);
});

test("a lost template create makes one template", (t) => {
    const api = fake(t);
    api.fault("POST /harness-runtime/templates", "lost", { times: 1 });
    const tp = template(t);
    tp.create();
    tp.waitReady();
    expect(api.state.templates.size).toBe(1);
    expectUnset(tp.state.existing);
});

test("a template deleted outside Monk is made again by an update of the same definition", (t) => {
    const api = fake(t);
    const tp = template(t);
    tp.create();
    tp.waitReady();
    const old = tp.state.template_id!;
    api.state.templates.delete(old);
    tp.update();
    tp.waitReady();
    expect(api.state.templates.size).toBe(1);
    expect(tp.state.template_id === old).toBe(false);
    expect([...api.state.templates.values()][0].spec.base_template).toBe("coding-opencode");
});

test("a template's new name or unknown base is refused", (t) => {
    fake(t);
    const tp = template(t);
    tp.create();
    tp.redefine({ ...tp.definition, name: "renamed" });
    expect(() => tp.update()).toThrow(/name can't change/);
    expect(() => template(t, { base_template: "nope" }).create()).toThrow(/base_template must be one of/);
}, { explore: false }); // makes the lifecycle test's requests, explored there

test("an image changed while a lost create is pending is built once the create is found", (t) => {
    const api = fake(t);
    api.fault("POST /harness-runtime/templates", "lost", { times: 1 });
    api.fault("GET /harness-runtime/templates", 400, { times: 3, after: 1 });
    const tp = template(t);
    tp.create();
    expect(tp.state.create_sent ?? undefined).toBeDefined();
    tp.redefine({ ...tp.definition, source_oci_ref: "registry.digitalocean.com/my-team/agent-base:2.0" });
    tp.update();
    tp.update();
    const puts = api.state.bodies.filter((b: any) => b.route === "PUT /harness-runtime/templates/:id");
    expect(puts.map((b: any) => b.body.source_oci_ref)).toEqual(["registry.digitalocean.com/my-team/agent-base:2.0"]);
    tp.waitDeleted();
    expect(api.state.templates.size).toBe(0);
}, { explore: false }); // injects its own faults

test("a template whose last build failed is built again by an update of the same definition", (t) => {
    const api = fake(t);
    api.state.failingBuilds.set("agent-base", "registry unavailable");
    const tp = template(t);
    tp.create();
    expect(() => tp.waitReady()).toThrow(/failed to build: registry unavailable/);
    // The registry is back: the same definition builds again.
    api.state.failingBuilds.delete("agent-base");
    tp.update();
    expect(api.state.bodies.filter((b: any) => b.route === "PUT /harness-runtime/templates/:id")).toHaveLength(1);
    expect(tp.output.join("\n")).toContain("last build failed; building it again");
    tp.waitReady();
    expect(tp.state.status).toBe("TEMPLATE_STATUS_READY");
    // Ready, it is up to date again: no other build.
    tp.update();
    expect(api.state.bodies.filter((b: any) => b.route === "PUT /harness-runtime/templates/:id")).toHaveLength(1);
}, { explore: false }); // expects the readiness check to throw
