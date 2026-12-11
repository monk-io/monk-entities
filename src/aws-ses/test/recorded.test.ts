// The aws-ses entities against the real SES v2 API, replayed from
// test/recordings/ on plain runs. Record again with:
//   set -a; . <file with AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY>; set +a
//   monk entity test --record --run recorded src/aws-ses
// then replace the account ID in test/recordings/ with 123456789012 (the
// repository is public).
//
// The account is in the SES sandbox and has no verified domain, so the
// identities stay PENDING: the email address identity is an address of the
// SES mailbox simulator, which gets the verification email but never clicks
// its link, and the domain one a domain that isn't registered. SES won't
// send from them, which the test checks; no other email is sent.
import { test, expect, Test } from "monk/test";
import { SESEmailIdentity } from "../email-identity.ts";
import { SESDomainIdentity } from "../domain-identity.ts";
import { SESConfigurationSet } from "../configuration-set.ts";

const SES = "https://email.us-east-1.amazonaws.com";
const PRICING = "https://api.pricing.us-east-1.amazonaws.com";

function live(t: Test) {
    t.recorded(SES);
    t.recorded(PRICING);
    t.provider("aws", {
        Access: t.env("AWS_ACCESS_KEY_ID", "AKIAEXAMPLE", { secret: true }),
        Secret: t.env("AWS_SECRET_ACCESS_KEY", "secret", { secret: true }),
    });
}

type Reason = "BOUNCE" | "COMPLAINT";

const SET = "monk-entities-test-ses-set";
const SET2 = "monk-entities-test-ses-set-2";
const EMAIL = "success+monk-entities-test-ses@simulator.amazonses.com";
const DOMAIN = "monk-entities-test-ses.example";

test("recorded: a configuration set and an email identity that uses it", (t) => {
    live(t);
    const set = t.entity(SESConfigurationSet, {
        region: "us-east-1",
        configuration_set_name: SET,
        reputation_metrics_enabled: true,
        sending_enabled: true,
        tls_policy: "REQUIRE",
        suppression_list_reasons: ["BOUNCE", "COMPLAINT"] as Reason[],
        estimated_monthly_messages: 20000,
    });
    set.create();
    set.waitReady();
    expect(set.state.existing).toBe(false);
    expect(set.state.tls_policy).toBe("REQUIRE");
    expect(set.state.reputation_metrics_enabled).toBe(true);

    set.redefine({ ...set.definition, sending_enabled: false, tls_policy: "OPTIONAL", suppression_list_reasons: ["BOUNCE"] as Reason[] });
    set.update();
    expect(set.state.sending_enabled).toBe(false);
    expect(set.state.tls_policy).toBe("OPTIONAL");
    set.do("get-info");
    expect(set.output.join("\n")).toContain("Suppressed Reasons: BOUNCE");
    set.do("enable-sending");
    expect(set.state.sending_enabled).toBe(true);

    const set2 = t.entity(SESConfigurationSet, { region: "us-east-1", configuration_set_name: SET2 });
    set2.create();

    const id = t.entity(SESEmailIdentity, { region: "us-east-1", email_address: EMAIL, configuration_set_name: SET });
    id.create();
    id.waitReady();
    expect(id.state.existing).toBe(false);
    expect(id.state.verification_status).toBe("PENDING");
    expect(id.state.verified).toBe(false);
    expect(id.state.configuration_set_name).toBe(SET);

    id.redefine({ ...id.definition, configuration_set_name: SET2 });
    id.update();
    expect(id.state.configuration_set_name).toBe(SET2);
    id.do("get-verification-status");
    expect(id.output.join("\n")).toContain("Verification Status: PENDING");

    // SES won't send from an unverified identity; the action says so.
    expect(() => id.do("send-test-email", { to: "success@simulator.amazonses.com" })).toThrow(/not verified \(status: PENDING\)/);

    set.do("get-cost-estimate");
    expect(set.output.join("\n")).toContain("Prices (AWS Price List API)");
    expect(set.output.join("\n")).toContain("Total: $2.00 per month");
    set.do("costs");
    expect(JSON.parse(set.output[set.output.length - 1]).costs.month.amount).toBe("2.00");

    id.delete();
    set2.delete();
    set.delete();
});

test("recorded: a domain identity's DKIM records are in state while it stays pending", (t) => {
    live(t);
    const d = t.entity(SESDomainIdentity, {
        region: "us-east-1",
        domain_name: DOMAIN,
        mail_from_domain: `mail.${DOMAIN}`,
        mail_from_behavior_on_mx_failure: "UseDefaultValue",
    });
    d.create();
    d.waitReady();
    expect(d.state.existing).toBe(false);
    expect(d.state.verification_status).toBe("PENDING");
    expect(d.state.dkim_tokens?.length).toBe(3);
    expect(d.state.dkim_records?.[0].name).toBe(`${d.state.dkim_tokens![0]}._domainkey.${DOMAIN}`);
    expect(d.state.dkim_records?.[0].value).toBe(`${d.state.dkim_tokens![0]}.dkim.amazonses.com`);
    expect(d.state.mail_from_domain).toBe(`mail.${DOMAIN}`);

    d.redefine({ ...d.definition, dkim_signing_enabled: false, mail_from_behavior_on_mx_failure: "REJECT_MESSAGE" });
    d.update();
    d.do("get-verification-status");
    const out = d.output.join("\n");
    expect(out).toContain("DKIM Signing: Disabled");
    d.do("get-dns-records");
    expect(d.output.join("\n")).toContain(`mail.${DOMAIN} MX "10 feedback-smtp.us-east-1.amazonses.com"`);

    expect(() => d.do("send-test-email", { to: "success@simulator.amazonses.com" })).toThrow(/not verified/);

    d.delete();
});

test("recorded: an identity that exists already is adopted and left alone", (t) => {
    live(t);
    // Someone else's identity: made by another entity, so it has another owner tag.
    const theirs = t.entity(SESDomainIdentity, { region: "us-east-1", domain_name: `adopted.${DOMAIN}` });
    theirs.create();
    const ours = t.entity(SESDomainIdentity, { region: "us-east-1", domain_name: `adopted.${DOMAIN}`, dkim_signing_enabled: false, adopt: true });
    ours.create();
    expect(ours.state.existing).toBe(true);
    ours.update();
    ours.do("get-verification-status");
    expect(ours.output.join("\n")).toContain("DKIM Signing: Enabled");
    ours.delete();
    // Still there after the adopter's delete; its maker deletes it.
    theirs.waitReady();
    theirs.delete();
});
