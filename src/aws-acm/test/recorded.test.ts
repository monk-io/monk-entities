// A certificate's lifecycle against the real ACM, replayed from
// test/recordings/ on plain runs. The name is in no zone the account
// holds (example.com is refused by ACM with ADDITIONAL_VERIFICATION_REQUIRED;
// this domain is unregistered), so it stays PENDING_VALIDATION: the run checks the request, its
// validation records, a tag change and delete, not issuing. Record it
// again with:
//   set -a; . <file with AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY>; set +a
//   monk entity test --record --run recorded src/aws-acm
import { test, expect, Test } from "monk/test";
import { Certificate, CertificateDefinition } from "../certificate.ts";

const API = "https://acm.us-east-1.amazonaws.com";

function live(t: Test) {
    t.recorded(API);
    t.provider("aws", {
        Access: t.env("AWS_ACCESS_KEY_ID", "AKIAEXAMPLE", { secret: true }),
        Secret: t.env("AWS_SECRET_ACCESS_KEY", "secret", { secret: true }),
    });
}

const CERT: CertificateDefinition = {
    region: "us-east-1",
    domain_name: "monk-entities-test.monk-entities-test-zone.com",
    subject_alternative_names: ["www.monk-entities-test.monk-entities-test-zone.com"],
    tags: { purpose: "monk-entities-test" },
};

test("recorded: a certificate is requested, shows its validation records, is retagged, and is deleted", (t) => {
    live(t);
    const c = t.entity(Certificate, CERT);
    c.create();
    expect(c.state.certificate_arn).toContain(":certificate/");
    expect(c.state.status).toBe("PENDING_VALIDATION");
    const records = c.state.validation_records ?? [];
    expect(records.length).toBe(2);
    expect(c.state.validation_record_type).toBe("CNAME");
    expect(c.state.validation_record_name).toContain(".monk-entities-test.monk-entities-test-zone.com.");
    expect(c.state.validation_record_value).toContain("acm-validations.aws.");

    // Not issued: nothing creates the records.
    expect(() => c.checkReadiness()).toThrow();
    expect(c.state.status).toBe("PENDING_VALIDATION");

    c.redefine({ ...CERT, tags: { purpose: "monk-entities-test", step: "updated" } });
    c.update();

    c.do("get-validation-records");
    expect(c.output.join("\n")).toContain("CNAME");

    c.delete();
});
