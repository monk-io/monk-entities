// End-to-end: a certificate requested by Monk from e2e/certificate.yaml
// against the cluster's AWS credentials, and an app wired to it:
//
//   monk entity test --e2e src/aws-acm
//
// The name is in no zone the account holds, so the certificate stays
// PENDING_VALIDATION and is never ready: the run checks the request, its
// validation records and what an app is given, a tag change, and actions,
// not issuing. It is deleted with the rest when the test ends.
import { e2e, expect } from "monk/e2e";
import { Certificate } from "../certificate.ts";

const CERT = "aws-acm-e2e/certificate";

e2e("a requested certificate shows its validation records to an app", (c) => {
    c.load("e2e/certificate.yaml", { vars: { step: "created" } });
    // Never ISSUED here, so not waited for; its create is done when this
    // returns, and has waited for ACM to fill in the validation records.
    c.run(CERT, { wait: false });
    c.run("aws-acm-e2e/app");

    const domain = `e2e-${c.id}.monk-entities-test-zone.com`;
    const logs = c.waitLogs("aws-acm-e2e/app", /certificate-arn=arn:aws:acm:\S+ record=_\S+ CNAME _\S+acm-validations\.aws\./, { timeout: 300 });

    const cert = c.entity(Certificate, CERT);
    expect(cert.ready).toBe(false);
    expect(cert.state.certificate_arn).toContain(":certificate/");
    expect(cert.state.status).toBe("PENDING_VALIDATION");
    expect(cert.state.domain_name).toBe(domain);
    const records = cert.state.validation_records ?? [];
    expect(records.length).toBe(2);
    expect(records.map((r) => r.domain_name).sort()).toEqual([domain, `www.${domain}`]);
    expect(cert.state.validation_record_type).toBe("CNAME");
    expect(cert.state.validation_record_name).toContain(`.${domain}.`);
    expect(logs).toContain(`certificate-arn=${cert.state.certificate_arn} record=${cert.state.validation_record_name} CNAME ${cert.state.validation_record_value}`);

    c.do(CERT, "get-validation-records");
    c.do(CERT, "get-info");
    c.do(CERT, "get-cost-estimate");
    c.do(CERT, "costs");

    // A tag change is an update of the same certificate.
    c.load("e2e/certificate.yaml", { vars: { step: "updated" } });
    c.update(CERT, { wait: false });
    const after = c.entity(Certificate, CERT);
    expect(after.state.certificate_arn).toBe(cert.state.certificate_arn);
    expect(after.state.status).toBe("PENDING_VALIDATION");
});
