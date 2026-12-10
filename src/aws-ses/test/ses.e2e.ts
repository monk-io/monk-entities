// End-to-end: a configuration set, an email identity and a domain identity
// run by Monk from e2e/ses.yaml against the cluster's AWS credentials, the
// identities given the set by connections, and an app given the domain's
// DKIM records.
//
//   monk entity test --e2e src/aws-ses
//
// The account is in the SES sandbox with no verified domain: the identities
// stay pending verification, which they are ready with, and SES won't send
// from them, which the test checks.
import { e2e, expect } from "monk/e2e";
import { SESConfigurationSet } from "../configuration-set.ts";
import { SESEmailIdentity } from "../email-identity.ts";
import { SESDomainIdentity } from "../domain-identity.ts";

e2e("identities send through a configuration set, and an app gets the domain's DKIM records", (c) => {
    c.load("e2e/ses.yaml");
    // Run without waiting, so what was made is deleted even if it fails.
    c.run("aws-ses-e2e/stack", { wait: false });
    c.waitReady("aws-ses-e2e/config-set", { timeout: 300 });
    c.waitReady("aws-ses-e2e/email", { timeout: 600 });
    c.waitReady("aws-ses-e2e/domain", { timeout: 600 });

    const name = `monk-entities-test-ses-${c.id}`;
    const set = c.entity(SESConfigurationSet, "aws-ses-e2e/config-set");
    expect(set.state.configuration_set_name).toBe(name);
    expect(set.state.existing).toBe(false);
    expect(set.state.tls_policy).toBe("REQUIRE");

    const email = c.entity(SESEmailIdentity, "aws-ses-e2e/email");
    expect(email.state.email_address).toBe(`success+${name}@simulator.amazonses.com`);
    expect(email.state.existing).toBe(false);
    expect(email.state.verification_status).toBe("PENDING");
    expect(email.state.verified).toBe(false);
    expect(email.state.configuration_set_name).toBe(name);

    const domain = c.entity(SESDomainIdentity, "aws-ses-e2e/domain");
    expect(domain.state.domain_name).toBe(`${name}.example`);
    expect(domain.state.existing).toBe(false);
    expect(domain.state.verification_status).toBe("PENDING");
    expect(domain.state.configuration_set_name).toBe(name);
    expect(domain.state.dkim_tokens?.length).toBe(3);
    expect(domain.state.mail_from_domain).toBe(`mail.${name}.example`);
    const token = domain.state.dkim_tokens![0];
    const first = `${token}._domainkey.${name}.example`;
    expect(domain.state.dkim_zone_records ?? "").toContain(`${first}. CNAME ${token}.dkim.amazonses.com.`);

    // The app got all three records.
    c.waitLogs("aws-ses-e2e/dns-app", `dkim-ok ${name}.example 3`, { timeout: 600 });
    c.waitLogs("aws-ses-e2e/dns-app", `dkim-record ${first}.`, { timeout: 60 });

    c.do("aws-ses-e2e/domain", "get-dns-records");
    c.do("aws-ses-e2e/email", "get-verification-status");
    c.do("aws-ses-e2e/config-set", "get-info");
    c.do("aws-ses-e2e/config-set", "costs");
    // SES won't send from an unverified identity.
    expect(() => c.do("aws-ses-e2e/email", "send-test-email", { to: "success@simulator.amazonses.com" })).toThrow(/not verified/);
});
