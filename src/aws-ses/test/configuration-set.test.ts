// Tests for the aws-ses configuration set, run by
// `monk entity test src/aws-ses`, against the fake in fake-ses.ts.
import { test, expect, Test } from "monk/test";
import { adoptionContract } from "../../monkec/test/adoption.ts";
import { SESConfigurationSet, SESConfigurationSetDefinition } from "../configuration-set.ts";
import { ses } from "./fake-ses.ts";

const SET: SESConfigurationSetDefinition = {
    region: "us-east-1",
    configuration_set_name: "transactional",
    reputation_metrics_enabled: true,
    sending_enabled: true,
    tls_policy: "REQUIRE",
    suppression_list_reasons: ["BOUNCE", "COMPLAINT"],
};

function aws(t: Test) {
    t.provider("aws", { Access: "AKIAEXAMPLE", Secret: "secret" });
}

test("a configuration set is created with all its options in one call", (t) => {
    aws(t);
    const api = t.use(ses);
    const s = t.entity(SESConfigurationSet, SET);
    s.create();
    s.waitReady();
    expect(s.state.configuration_set_name).toBe("transactional");
    expect(s.state.existing).toBe(false);
    expect(s.state.sending_enabled).toBe(true);
    expect(s.state.reputation_metrics_enabled).toBe(true);
    expect(s.state.tls_policy).toBe("REQUIRE");
    const live = api.state.sets.get("transactional")!;
    expect(live.options.SuppressionOptions).toEqual({ SuppressedReasons: ["BOUNCE", "COMPLAINT"] });
    expect(live.tags[0].Key).toBe("monk.io/owner");
    if (!t.exploring) expect(api.state.changes).toEqual(["POST configuration-sets transactional"]);
});

test("a bad configuration set name fails before any call", (t) => {
    aws(t);
    const api = t.use(ses);
    expect(() => t.entity(SESConfigurationSet, { region: "us-east-1", configuration_set_name: "bad name" }).create()).toThrow(/Invalid configuration set name/);
    expect(api.state.changes).toEqual([]);
});

test("a configuration set that exists already is adopted with adopt: true and never changed", (t) => {
    aws(t);
    const api = t.use(ses);
    api.state.sets.set("transactional", { name: "transactional", options: { SendingOptions: { SendingEnabled: false } }, tags: [] });
    const s = t.entity(SESConfigurationSet, { ...SET, adopt: true, estimated_monthly_messages: 1000 });
    s.create();
    expect(s.state.existing).toBe(true);
    expect(s.state.sending_enabled).toBe(false);
    s.update();
    s.do("costs");
    expect(JSON.parse(s.output[s.output.length - 1]).costs.month.amount).toBe("0.00");
    s.delete();
    expect(api.state.changes).toEqual([]);
    expect(api.state.sets.has("transactional")).toBe(true);
});

test("a configuration set this entity made earlier is its own, not adopted", (t) => {
    aws(t);
    const api = t.use(ses);
    const s = t.entity(SESConfigurationSet, SET);
    s.create();
    s.create();
    expect(s.state.existing).toBe(false);
    s.delete();
    expect(api.state.sets.size).toBe(0);
});

test("update sets only the options that differ", (t) => {
    aws(t);
    const api = t.use(ses);
    const s = t.entity(SESConfigurationSet, SET);
    s.create();
    s.update();
    s.redefine({ ...SET, sending_enabled: false, tls_policy: "OPTIONAL", suppression_list_reasons: ["COMPLAINT", "BOUNCE"] });
    s.update();
    expect(s.state.sending_enabled).toBe(false);
    expect(s.state.tls_policy).toBe("OPTIONAL");
    if (!t.exploring) {
        expect(api.state.changes).toEqual([
            "POST configuration-sets transactional",
            "PUT configuration-sets transactional SendingOptions",
            "PUT configuration-sets transactional DeliveryOptions",
        ]);
    }
});

test("a configuration set deleted behind Monk's back is not ready, and update makes it again", (t) => {
    aws(t);
    const api = t.use(ses);
    const s = t.entity(SESConfigurationSet, SET);
    s.create();
    api.state.sets.delete("transactional");
    expect(() => s.checkReadiness()).toThrow();
    s.update();
    expect(api.state.sets.has("transactional")).toBe(true);
    s.waitReady();
});

test("delete removes the set, and one gone already counts as deleted", (t) => {
    aws(t);
    const api = t.use(ses);
    const s = t.entity(SESConfigurationSet, SET);
    s.create();
    api.state.sets.delete("transactional");
    s.delete();
    expect(s.output.join("\n")).toContain("already deleted");
    expect(s.state.configuration_set_name).toBeFalsy();
});

test("sending can be paused and resumed by actions, and get-info shows the options", (t) => {
    aws(t);
    const api = t.use(ses);
    const s = t.entity(SESConfigurationSet, SET);
    s.create();
    s.do("disable-sending");
    expect(api.state.sets.get("transactional")?.options.SendingOptions).toEqual({ SendingEnabled: false });
    expect(s.output.join("\n")).toContain("which the next update sets again");
    s.do("enable-sending");
    expect(s.state.sending_enabled).toBe(true);
    s.do("get-info");
    const out = s.output.join("\n");
    expect(out).toContain("TLS Policy: REQUIRE");
    expect(out).toContain("Suppressed Reasons: BOUNCE, COMPLAINT");
});

test("a configuration set has no cost without estimated_monthly_messages", (t) => {
    aws(t);
    t.use(ses);
    const s = t.entity(SESConfigurationSet, SET);
    s.create();
    s.do("costs");
    expect(JSON.parse(s.output[s.output.length - 1])).toEqual({ type: "aws-ses-configuration-set", costs: { month: { amount: "0.00", currency: "USD" } } });
});

// The adoption rule (doc/resilience.md): someone else's configuration set is
// refused without adopt: true, used as it is with it, and one whose create
// answer was lost is this entity's.
let contractApi: any;
adoptionContract("an SES configuration set", {
    entity: SESConfigurationSet,
    definition: SET,
    setup: (t) => { aws(t); contractApi = t.use(ses); },
    foreign: (_t) => { contractApi.state.sets.set("transactional", { name: "transactional", options: {}, tags: [{ Key: "owner", Value: "someone-else" }] }); },
    exists: (_t) => contractApi.state.sets.has("transactional"),
    writes: (_t) => contractApi.state.changes.length,
    loseCreate: (_t) => contractApi.fault("POST /configuration-sets", "lost", { times: 1 }),
});
