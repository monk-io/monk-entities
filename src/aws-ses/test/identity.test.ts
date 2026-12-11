// Tests for the aws-ses email and domain identities, run by
// `monk entity test src/aws-ses`, against the fake in fake-ses.ts.
import { test, expect, Test } from "monk/test";
import { adoptionContract } from "../../monkec/test/adoption.ts";
import { SESEmailIdentity, SESEmailIdentityDefinition } from "../email-identity.ts";
import { SESDomainIdentity, SESDomainIdentityDefinition } from "../domain-identity.ts";
import { ses, pricing, FakeIdentity } from "./fake-ses.ts";

const EMAIL: SESEmailIdentityDefinition = { region: "us-east-1", email_address: "noreply@shop.example" };
const DOMAIN: SESDomainIdentityDefinition = { region: "us-east-1", domain_name: "shop.example" };

function aws(t: Test) {
    t.provider("aws", { Access: "AKIAEXAMPLE", Secret: "secret" });
}

function someoneElses(name: string, extra: Partial<FakeIdentity> = {}): FakeIdentity {
    const email = name.indexOf("@") >= 0;
    return {
        name,
        kind: email ? "EMAIL_ADDRESS" : "DOMAIN",
        status: "SUCCESS",
        dkim: email ? { SigningEnabled: false, Status: "NOT_STARTED" } : { SigningEnabled: true, Status: "SUCCESS", Tokens: ["a1", "b2", "c3"] },
        tags: [{ Key: "owner", Value: "someone-else" }],
        ...extra,
    };
}

test("an email identity is created with its owner tag, and is ready while verification is pending", (t) => {
    aws(t);
    const api = t.use(ses);
    const id = t.entity(SESEmailIdentity, EMAIL);
    id.create();
    expect(id.state.email_address).toBe("noreply@shop.example");
    expect(id.state.existing).toBe(false);
    expect(id.state.verification_status).toBe("PENDING");
    expect(id.state.verified).toBe(false);
    id.waitReady();
    expect(id.output.join("\n")).toContain("verification is PENDING");
    const live = api.state.identities.get("noreply@shop.example")!;
    expect(live.tags[0].Key).toBe("monk.io/owner");
    if (!t.exploring) expect(api.state.changes).toEqual(["POST identities noreply@shop.example"]);
});

test("a bad email address or domain fails before any call", (t) => {
    aws(t);
    const api = t.use(ses);
    expect(() => t.entity(SESEmailIdentity, { region: "us-east-1", email_address: "not-an-address" }).create()).toThrow(/Invalid email address/);
    expect(() => t.entity(SESDomainIdentity, { region: "us-east-1", domain_name: "bad_domain!" }).create()).toThrow(/Invalid domain name/);
    expect(() => t.entity(SESDomainIdentity, { ...DOMAIN, mail_from_domain: "mail.other.example" }).create()).toThrow(/must be a subdomain/);
    expect(api.state.changes).toEqual([]);
});

test("an email identity that exists already is adopted with adopt: true, never changed, and left in place on delete", (t) => {
    aws(t);
    const api = t.use(ses);
    api.state.sets.set("transactional", { name: "transactional", options: {}, tags: [] });
    api.state.identities.set(EMAIL.email_address, someoneElses(EMAIL.email_address));
    const id = t.entity(SESEmailIdentity, { ...EMAIL, configuration_set_name: "transactional", adopt: true });
    id.create();
    expect(id.state.existing).toBe(true);
    expect(id.state.verified).toBe(true);
    id.update();
    expect(api.state.identities.get(EMAIL.email_address)?.configSet).toBe(undefined);
    id.delete();
    expect(api.state.identities.has(EMAIL.email_address)).toBe(true);
    expect(api.state.changes).toEqual([]);
});

test("an identity this entity made earlier is its own, not adopted", (t) => {
    aws(t);
    const api = t.use(ses);
    const id = t.entity(SESEmailIdentity, EMAIL);
    id.create();
    // The same entity runs create again, as after a step that failed later.
    id.create();
    expect(id.state.existing).toBe(false);
    id.delete();
    expect(api.state.identities.has(EMAIL.email_address)).toBe(false);
});

test("an email identity gets its default configuration set, and update changes it", (t) => {
    aws(t);
    const api = t.use(ses);
    api.state.sets.set("transactional", { name: "transactional", options: {}, tags: [] });
    api.state.sets.set("marketing", { name: "marketing", options: {}, tags: [] });
    const id = t.entity(SESEmailIdentity, { ...EMAIL, configuration_set_name: "transactional", dkim_signing_enabled: true });
    id.create();
    expect(id.state.configuration_set_name).toBe("transactional");
    id.redefine({ ...id.definition, configuration_set_name: "marketing" });
    id.update();
    expect(id.state.configuration_set_name).toBe("marketing");
    expect(api.state.identities.get(EMAIL.email_address)?.configSet).toBe("marketing");
    // Removing it from the definition leaves it as it is.
    id.redefine({ region: "us-east-1", email_address: EMAIL.email_address });
    id.update();
    expect(id.state.configuration_set_name).toBe("marketing");
    // DKIM of an address is never touched (SES refuses it).
    if (!t.exploring) {
        expect(api.state.changes).toEqual([
            "POST identities noreply@shop.example",
            "PUT identities noreply@shop.example configuration-set marketing",
        ]);
    }
});

test("an unknown configuration set fails the create with SES's message", (t) => {
    aws(t);
    t.use(ses);
    const id = t.entity(SESEmailIdentity, { ...EMAIL, configuration_set_name: "missing" });
    expect(() => id.create()).toThrow(/NotFoundException.*missing/);
});

test("an identity deleted behind Monk's back is not ready, and update makes it again", (t) => {
    aws(t);
    const api = t.use(ses);
    const id = t.entity(SESEmailIdentity, EMAIL);
    id.create();
    api.state.identities.delete(EMAIL.email_address);
    expect(() => id.checkReadiness()).toThrow();
    id.update();
    expect(api.state.identities.has(EMAIL.email_address)).toBe(true);
    id.waitReady();
});

test("an identity whose verification failed is not ready", (t) => {
    aws(t);
    const api = t.use(ses);
    const id = t.entity(SESEmailIdentity, EMAIL);
    id.create();
    api.state.identities.get(EMAIL.email_address)!.status = "FAILED";
    expect(() => id.checkReadiness()).toThrow();
    expect(id.output.join("\n")).toContain("verification failed");
});

test("delete removes the identity, and one gone already counts as deleted", (t) => {
    aws(t);
    const api = t.use(ses);
    const id = t.entity(SESEmailIdentity, EMAIL);
    id.create();
    id.delete();
    expect(api.state.identities.size).toBe(0);
    expect(id.state.email_address).toBeFalsy();

    const other = t.entity(SESEmailIdentity, { ...EMAIL, email_address: "info@shop.example" });
    other.create();
    api.state.identities.delete("info@shop.example");
    other.delete();
    expect(other.output.join("\n")).toContain("already deleted");
});

test("send-test-email refuses an unverified identity, and sends once it is verified", (t) => {
    aws(t);
    const api = t.use(ses);
    api.state.sets.set("transactional", { name: "transactional", options: {}, tags: [] });
    const id = t.entity(SESEmailIdentity, { ...EMAIL, configuration_set_name: "transactional" });
    id.create();
    expect(() => id.do("send-test-email", { to: "success@simulator.amazonses.com" })).toThrow(/not verified \(status: PENDING\)/);
    expect(api.state.sent.length).toBe(0);
    api.state.identities.get(EMAIL.email_address)!.status = "SUCCESS";
    id.do("send-test-email", { to: "success@simulator.amazonses.com" });
    expect(id.output.join("\n")).toContain("Message ID: msg-1");
    expect(api.state.sent).toEqual([{ from: EMAIL.email_address, to: "success@simulator.amazonses.com", configSet: "transactional" }]);
    expect(id.state.verified).toBe(true);
});

test("an email identity's actions print its status and say it has no DKIM tokens", (t) => {
    aws(t);
    t.use(ses);
    const id = t.entity(SESEmailIdentity, EMAIL);
    id.create();
    id.do("get-verification-status");
    expect(id.output.join("\n")).toContain("Verification Status: PENDING");
    id.do("get-dkim-tokens");
    expect(id.output.join("\n")).toContain("No DKIM tokens");
});

test("a domain identity is created with DKIM off and a MAIL FROM domain, and its DKIM records are in state", (t) => {
    aws(t);
    const api = t.use(ses);
    const d = t.entity(SESDomainIdentity, {
        ...DOMAIN,
        dkim_signing_enabled: false,
        mail_from_domain: "mail.shop.example",
        mail_from_behavior_on_mx_failure: "RejectMessage",
    });
    d.create();
    d.waitReady();
    expect(d.state.existing).toBe(false);
    expect(d.state.verified).toBe(false);
    expect(d.state.dkim_tokens?.length).toBe(3);
    const tok = d.state.dkim_tokens![0];
    expect(d.state.dkim_records?.[0]).toEqual({ name: `${tok}._domainkey.shop.example`, record_type: "CNAME", value: `${tok}.dkim.amazonses.com` });
    expect(d.state.dkim_zone_records?.split("\n")[0]).toBe(`${tok}._domainkey.shop.example. CNAME ${tok}.dkim.amazonses.com.`);
    expect(d.state.mail_from_domain).toBe("mail.shop.example");
    expect(d.state.mail_from_domain_status).toBe("PENDING");
    const live = api.state.identities.get("shop.example")!;
    expect(live.dkim.SigningEnabled).toBe(false);
    expect(live.mailFrom?.BehaviorOnMxFailure).toBe("REJECT_MESSAGE");

    d.do("get-dns-records");
    const out = d.output.join("\n");
    expect(out).toContain(`${tok}._domainkey.shop.example CNAME ${tok}.dkim.amazonses.com`);
    expect(out).toContain("mail.shop.example MX \"10 feedback-smtp.us-east-1.amazonses.com\"");
});

test("domain update changes only what differs from the definition", (t) => {
    aws(t);
    const api = t.use(ses);
    const d = t.entity(SESDomainIdentity, { ...DOMAIN, dkim_signing_enabled: true });
    d.create();
    d.update();
    d.redefine({ ...DOMAIN, dkim_signing_enabled: false, mail_from_domain: "bounce.shop.example" });
    d.update();
    d.update();
    if (!t.exploring) {
        expect(api.state.changes).toEqual([
            "POST identities shop.example",
            "PUT identities shop.example dkim false",
            "PUT identities shop.example mail-from bounce.shop.example",
        ]);
    }
    expect(d.state.mail_from_domain).toBe("bounce.shop.example");
});

test("an adopted domain keeps its DKIM and MAIL FROM settings", (t) => {
    aws(t);
    const api = t.use(ses);
    api.state.identities.set("shop.example", someoneElses("shop.example"));
    const d = t.entity(SESDomainIdentity, { ...DOMAIN, dkim_signing_enabled: false, mail_from_domain: "mail.shop.example", adopt: true });
    d.create();
    expect(d.state.existing).toBe(true);
    expect(d.state.verified).toBe(true);
    expect(d.state.dkim_records?.length).toBe(3);
    d.update();
    d.delete();
    expect(api.state.changes).toEqual([]);
    expect(api.state.identities.get("shop.example")?.dkim.SigningEnabled).toBe(true);
});

test("domain send-test-email needs a recipient and a verified domain", (t) => {
    aws(t);
    const api = t.use(ses);
    const d = t.entity(SESDomainIdentity, DOMAIN);
    d.create();
    expect(() => d.do("send-test-email", {})).toThrow(/Recipient email address required/);
    expect(() => d.do("send-test-email", { to: "success@simulator.amazonses.com" })).toThrow(/not verified/);
    api.state.identities.get("shop.example")!.status = "SUCCESS";
    d.do("send-test-email", { to: "success@simulator.amazonses.com" });
    expect(api.state.sent[0].from).toBe("noreply@shop.example");
});

test("cost actions price estimated_monthly_messages, and are zero without it", (t) => {
    aws(t);
    t.use(ses);
    pricing(t);
    const id = t.entity(SESEmailIdentity, { ...EMAIL, estimated_monthly_messages: 50000 });
    id.create();
    id.do("get-cost-estimate");
    const out = id.output.join("\n");
    expect(out).toContain("Prices (AWS Price List API)");
    expect(out).toContain("$0.10 per 1,000 recipients");
    expect(out).toContain("Total: $5.00 per month");
    id.do("costs");
    expect(JSON.parse(id.output[id.output.length - 1])).toEqual({ type: "aws-ses-email-identity", costs: { month: { amount: "5.00", currency: "USD" } } });

    const d = t.entity(SESDomainIdentity, DOMAIN);
    d.create();
    d.do("costs");
    expect(JSON.parse(d.output[d.output.length - 1]).costs.month.amount).toBe("0.00");
});

test("cost estimates fall back to list prices when the Price List API fails", (t) => {
    aws(t);
    t.use(ses);
    t.fault("POST https://api.pricing.us-east-1.amazonaws.com/", 403);
    const id = t.entity(SESEmailIdentity, { ...EMAIL, estimated_monthly_messages: 1000 });
    id.do("get-cost-estimate");
    expect(id.output.join("\n")).toContain("us-east-1 list prices (Price List API failed");
    expect(id.output.join("\n")).toContain("Total: $0.10 per month");
});

// The adoption rule (doc/resilience.md): someone else's identity is refused
// without adopt: true, used as it is with it, and one whose create answer
// was lost is this entity's.
let contractApi: any;
adoptionContract("an SES email identity", {
    entity: SESEmailIdentity,
    definition: EMAIL,
    setup: (t) => { aws(t); contractApi = t.use(ses); },
    foreign: (_t) => { contractApi.state.identities.set(EMAIL.email_address, someoneElses(EMAIL.email_address)); },
    exists: (_t) => contractApi.state.identities.has(EMAIL.email_address),
    writes: (_t) => contractApi.state.changes.length,
    loseCreate: (_t) => contractApi.fault("POST /identities", "lost", { times: 1 }),
});

adoptionContract("an SES domain identity", {
    entity: SESDomainIdentity,
    definition: DOMAIN,
    setup: (t) => { aws(t); contractApi = t.use(ses); },
    foreign: (_t) => { contractApi.state.identities.set(DOMAIN.domain_name, someoneElses(DOMAIN.domain_name)); },
    exists: (_t) => contractApi.state.identities.has(DOMAIN.domain_name),
    writes: (_t) => contractApi.state.changes.length,
    loseCreate: (_t) => contractApi.fault("POST /identities", "lost", { times: 1 }),
});
