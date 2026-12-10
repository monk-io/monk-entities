// Tests for the aws-acm certificate, run by `monk entity test src/aws-acm`,
// against the ACM and Route 53 fakes in fake-acm.ts.
import { test, expect, Test } from "monk/test";
import { Certificate, CertificateDefinition } from "../certificate.ts";
import { acm, route53, link, validationRecord } from "./fake-acm.ts";

const CERT: CertificateDefinition = {
    domain_name: "shop.example.com",
    subject_alternative_names: ["www.shop.example.com"],
    tags: { team: "shop" },
};

function aws(t: Test) {
    t.provider("aws", { Access: "AKIAEXAMPLE", Secret: "secret" });
}

test("with a hosted zone, the validation records are put in Route 53 and the certificate is issued", (t) => {
    aws(t);
    const a = t.use(acm);
    const r = t.use(route53);
    link(a.state, r.state);
    const c = t.entity(Certificate, { ...CERT, hosted_zone_id: "/hostedzone/Z123EXAMPLE" });
    c.create();
    expect(c.state.status).toBe("PENDING_VALIDATION");
    const want = validationRecord("shop.example.com");
    expect(c.state.validation_record_name).toBe(want.name);
    expect(c.state.validation_record_type).toBe("CNAME");
    expect(c.state.validation_record_value).toBe(want.value);
    expect((c.state.validation_records ?? []).length).toBe(2);
    expect(r.state.records.get(`Z123EXAMPLE ${want.name}`)?.value).toBe(want.value);
    const cert = a.state.certs.get(c.state.certificate_arn ?? "");
    expect(cert?.tags.some((x) => x.Key === "monk.io/owner")).toBe(true);
    expect(cert?.tags.some((x) => x.Key === "team" && x.Value === "shop")).toBe(true);
    expect(cert?.sans).toEqual(["shop.example.com", "www.shop.example.com"]);

    c.waitReady();
    expect(c.state.status).toBe("ISSUED");
    expect(c.state.not_after).toBe("1798761600");
    if (!t.exploring) expect(a.state.requested).toEqual(["shop.example.com"]);

    c.waitDeleted();
    expect(a.state.certs.size).toBe(0);
    expect(r.state.records.size).toBe(0);
});

test("without a hosted zone, the records are in state and the certificate waits for them", (t) => {
    aws(t);
    const a = t.use(acm);
    const c = t.entity(Certificate, CERT);
    c.create();
    expect(() => c.checkReadiness()).toThrow();
    expect(c.state.status).toBe("PENDING_VALIDATION");

    c.do("get-validation-records");
    const want = validationRecord("www.shop.example.com");
    expect(c.output.join("\n")).toContain(`${want.name} CNAME ${want.value}`);

    // The records are created elsewhere, e.g. by aws-route53/record entities.
    for (const n of ["shop.example.com", "www.shop.example.com"]) {
        const rec = validationRecord(n);
        a.state.dns.add(`${rec.name} ${rec.value}`);
    }
    c.waitReady();
    expect(c.state.status).toBe("ISSUED");
});

test("a name and its wildcard share one validation record", (t) => {
    aws(t);
    const a = t.use(acm);
    const r = t.use(route53);
    link(a.state, r.state);
    const c = t.entity(Certificate, { domain_name: "example.com", subject_alternative_names: ["*.example.com"], hosted_zone_id: "Z123EXAMPLE" });
    c.create();
    expect((c.state.validation_records ?? []).length).toBe(1);
    expect(r.state.records.size).toBe(1);
    c.waitReady();
});

test("a certificate whose request answer was lost is not requested twice", (t) => {
    aws(t);
    const a = t.use(acm);
    a.fault("POST /", "lost", { times: 1, when: (req) => (req.headers["X-Amz-Target"] ?? "").indexOf("RequestCertificate") >= 0 });
    const c = t.entity(Certificate, CERT);
    c.create();
    expect(a.state.certs.size).toBe(1);
    expect(c.state.certificate_arn).toBe([...a.state.certs.keys()][0]);
}, { explore: false });

test("a certificate in use is not deleted, and says by what", (t) => {
    aws(t);
    const a = t.use(acm);
    const c = t.entity(Certificate, CERT);
    c.create();
    a.state.certs.get(c.state.certificate_arn ?? "")?.inUseBy.push("arn:aws:cloudfront::123456789012:distribution/E1");
    expect(() => c.delete()).toThrow(/in use by arn:aws:cloudfront/);
    expect(a.state.certs.size).toBe(1);
}, { explore: false });

test("a certificate that fails validation fails readiness with the reason", (t) => {
    aws(t);
    const a = t.use(acm);
    const c = t.entity(Certificate, CERT);
    c.create();
    const cert = a.state.certs.get(c.state.certificate_arn ?? "");
    if (cert) cert.status = "VALIDATION_TIMED_OUT";
    expect(() => c.checkReadiness()).toThrow(/VALIDATION_TIMED_OUT/);
}, { explore: false });

test("tags follow the definition, and changing the names is refused", (t) => {
    aws(t);
    const a = t.use(acm);
    const c = t.entity(Certificate, CERT);
    c.create();
    c.redefine({ ...CERT, tags: { env: "prod" } });
    c.update();
    const tags = a.state.certs.get(c.state.certificate_arn ?? "")?.tags ?? [];
    expect(tags.some((x) => x.Key === "env" && x.Value === "prod")).toBe(true);
    expect(tags.some((x) => x.Key === "team")).toBe(false);
    expect(tags.some((x) => x.Key === "monk.io/owner")).toBe(true);

    c.redefine({ ...CERT, subject_alternative_names: ["api.shop.example.com"] });
    expect(() => c.update()).toThrow(/names can't change/);
});

test("moving to another hosted zone moves the records", (t) => {
    aws(t);
    const a = t.use(acm);
    const r = t.use(route53);
    r.state.zones.add("Z999OTHER");
    link(a.state, r.state);
    const c = t.entity(Certificate, { ...CERT, hosted_zone_id: "Z123EXAMPLE" });
    c.create();
    c.redefine({ ...CERT, hosted_zone_id: "Z999OTHER" });
    c.update();
    const keys = [...r.state.records.keys()];
    expect(keys.length).toBe(2);
    expect(keys.every((k) => k.indexOf("Z999OTHER ") === 0)).toBe(true);
    expect(c.state.route53_zone_id).toBe("Z999OTHER");
});

test("public certificates cost nothing", (t) => {
    aws(t);
    t.use(acm);
    const c = t.entity(Certificate, CERT);
    c.do("costs");
    expect(JSON.parse(c.output.join(""))).toEqual({ type: "aws-acm-certificate", costs: { month: { amount: "0.00", currency: "USD" } } });
    c.do("get-cost-estimate");
    expect(c.output.join("\n")).toContain("$0.00 per month");
}, { explore: false });
