// Fakes for the aws-acm package's tests: the ACM JSON API (every call a
// POST to / told apart by X-Amz-Target) and Route 53's record changes.
// ACM fills in a certificate's validation records from its second read on,
// and issues it once every record is in DNS: in the Route 53 fake, when a
// test links the two (see link), or set by the test in dns.
import { fakeApi, json, Request, Response } from "monk/test";

export const ACM = "https://acm.us-east-1.amazonaws.com";
export const ROUTE53 = "https://route53.amazonaws.com";

export interface FakeCert {
    arn: string;
    domain: string;
    sans: string[];
    status: string;
    tags: { Key: string; Value: string }[];
    reads: number;
    inUseBy: string[];
}

export interface ACMState {
    certs: Map<string, FakeCert>;
    /** Idempotency token -> ARN, as ACM remembers them for an hour. */
    tokens: Map<string, string>;
    /** DNS records that exist: "name value". */
    dns: Set<string>;
    next: number;
    /** Certificates requested, by domain. */
    requested: string[];
}

export interface Route53State {
    zones: Set<string>;
    /** "zone name" -> record. */
    records: Map<string, { name: string; recordType: string; value: string; ttl: string }>;
    changes: string[];
    /** Shared with an ACM fake by link(). */
    dns: Set<string>;
}

function acmError(type: string, message: string): Response {
    return json(400, { __type: type, message });
}

function header(req: Request, name: string): string {
    for (const k of Object.keys(req.headers ?? {})) if (k.toLowerCase() === name) return req.headers[k];
    return "";
}

/** The validation record ACM asks for to prove a name; the same for a.com and *.a.com. */
export function validationRecord(name: string): { name: string; value: string } {
    const base = name.replace(/^\*\./, "");
    let h = 0;
    for (let i = 0; i < base.length; i++) h = (h * 31 + base.charCodeAt(i)) >>> 0;
    return { name: `_${h.toString(16)}.${base}.`, value: `_${(h ^ 0xabcdef).toString(16)}.xyz.acm-validations.aws.` };
}

function names(c: FakeCert): string[] {
    return [c.domain, ...c.sans.filter((n) => n !== c.domain)];
}

function describe(s: ACMState, c: FakeCert): any {
    const options = names(c).map((n) => {
        const r = validationRecord(n);
        const o: any = { DomainName: n, ValidationMethod: "DNS", ValidationStatus: c.status === "ISSUED" ? "SUCCESS" : "PENDING_VALIDATION" };
        if (c.reads >= 2) o.ResourceRecord = { Name: r.name, Type: "CNAME", Value: r.value };
        return o;
    });
    return {
        CertificateArn: c.arn,
        DomainName: c.domain,
        SubjectAlternativeNames: names(c),
        Status: c.status,
        DomainValidationOptions: options,
        InUseBy: c.inUseBy,
        KeyAlgorithm: "RSA-2048",
        ...(c.status === "ISSUED" ? { NotAfter: 1798761600 } : {}),
    };
}

function acmCall(s: ACMState, req: Request): Response {
    const action = header(req, "x-amz-target").replace(/^CertificateManager\./, "");
    const b = req.json();
    const c = b.CertificateArn ? s.certs.get(b.CertificateArn) : undefined;
    const missing = () => acmError("ResourceNotFoundException", `Could not find certificate ${b.CertificateArn}.`);
    switch (action) {
        case "RequestCertificate": {
            if (b.IdempotencyToken && !/^\w{1,32}$/.test(b.IdempotencyToken)) return acmError("ValidationException", "IdempotencyToken must match \\w+ and be at most 32 characters");
            const seen = b.IdempotencyToken ? s.tokens.get(b.IdempotencyToken) : undefined;
            if (seen) return json(200, { CertificateArn: seen });
            const nc: FakeCert = {
                arn: `arn:aws:acm:us-east-1:123456789012:certificate/c-${++s.next}`,
                domain: b.DomainName,
                sans: b.SubjectAlternativeNames ?? [b.DomainName],
                status: "PENDING_VALIDATION",
                tags: b.Tags ?? [],
                reads: 0,
                inUseBy: [],
            };
            s.certs.set(nc.arn, nc);
            if (b.IdempotencyToken) s.tokens.set(b.IdempotencyToken, nc.arn);
            s.requested.push(nc.domain);
            return json(200, { CertificateArn: nc.arn });
        }
        case "DescribeCertificate": {
            if (!c) return missing();
            c.reads++;
            if (c.status === "PENDING_VALIDATION" && c.reads > 2) {
                const all = names(c).every((n) => {
                    const r = validationRecord(n);
                    return s.dns.has(`${r.name} ${r.value}`);
                });
                if (all) c.status = "ISSUED";
            }
            return json(200, { Certificate: describe(s, c) });
        }
        case "ListCertificates": {
            const statuses: string[] = b.CertificateStatuses ?? [];
            const list = [...s.certs.values()]
                .filter((x) => statuses.length === 0 || statuses.indexOf(x.status) >= 0)
                .map((x) => ({ CertificateArn: x.arn, DomainName: x.domain, Status: x.status }));
            return json(200, { CertificateSummaryList: list });
        }
        case "ListTagsForCertificate":
            if (!c) return missing();
            return json(200, { Tags: c.tags });
        case "AddTagsToCertificate":
            if (!c) return missing();
            for (const t of b.Tags ?? []) {
                c.tags = c.tags.filter((x) => x.Key !== t.Key);
                c.tags.push(t);
            }
            return json(200, {});
        case "RemoveTagsFromCertificate":
            if (!c) return missing();
            for (const t of b.Tags ?? []) c.tags = c.tags.filter((x) => !(x.Key === t.Key && (t.Value === undefined || x.Value === t.Value)));
            return json(200, {});
        case "DeleteCertificate":
            if (!c) return missing();
            if (c.inUseBy.length > 0) return acmError("ResourceInUseException", `Certificate ${c.arn} in account 123456789012 is in use.`);
            s.certs.delete(c.arn);
            return json(200, {});
        default:
            return acmError("UnknownOperationException", `unknown operation ${action}`);
    }
}

function r53Error(status: number, code: string, message: string): Response {
    return {
        status,
        headers: { "Content-Type": "text/xml" },
        body: `<?xml version="1.0"?>\n<ErrorResponse xmlns="https://route53.amazonaws.com/doc/2013-04-01/"><Error><Type>Sender</Type><Code>${code}</Code><Message>${message}</Message></Error><RequestId>r-1</RequestId></ErrorResponse>`,
    };
}

function tagValue(xml: string, tag: string): string {
    const m = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(xml);
    return m ? m[1] : "";
}

function changeRecords(s: Route53State, req: Request): Response {
    const zone = req.params.zone;
    if (!s.zones.has(zone)) return r53Error(404, "NoSuchHostedZone", `No hosted zone found with ID: ${zone}`);
    const changes = req.body.split("<Change>").slice(1);
    // A batch is applied whole or not at all.
    const next = new Map(s.records);
    for (const ch of changes) {
        const act = tagValue(ch, "Action");
        const rec = { name: tagValue(ch, "Name"), recordType: tagValue(ch, "Type"), value: tagValue(ch, "Value"), ttl: tagValue(ch, "TTL") };
        const key = `${zone} ${rec.name}`;
        if (act === "UPSERT") {
            next.set(key, rec);
        } else if (act === "DELETE") {
            const old = next.get(key);
            if (!old || old.value !== rec.value || old.ttl !== rec.ttl || old.recordType !== rec.recordType) {
                return r53Error(400, "InvalidChangeBatch", `[Tried to delete resource record set [name='${rec.name}', type='${rec.recordType}'] but it was not found]`);
            }
            next.delete(key);
        } else {
            return r53Error(400, "InvalidInput", `unknown action ${act}`);
        }
    }
    s.records.clear();
    for (const [k, v] of next) s.records.set(k, v);
    s.dns.clear();
    for (const v of s.records.values()) s.dns.add(`${v.name} ${v.value}`);
    for (const ch of changes) s.changes.push(`${tagValue(ch, "Action")} ${tagValue(ch, "Name")}`);
    return {
        status: 200,
        headers: { "Content-Type": "text/xml" },
        body: `<?xml version="1.0"?>\n<ChangeResourceRecordSetsResponse xmlns="https://route53.amazonaws.com/doc/2013-04-01/"><ChangeInfo><Id>/change/C1</Id><Status>PENDING</Status><SubmittedAt>2026-01-01T00:00:00Z</SubmittedAt></ChangeInfo></ChangeResourceRecordSetsResponse>`,
    };
}

export const acm = fakeApi<ACMState>(ACM, () => {
    const st: ACMState = { certs: new Map(), tokens: new Map(), dns: new Set(), next: 0, requested: [] };
    return { state: st, routes: { "POST /": (req) => acmCall(st, req) } };
});

export const route53 = fakeApi<Route53State>(ROUTE53, () => {
    const st: Route53State = { zones: new Set(["Z123EXAMPLE"]), records: new Map(), changes: [], dns: new Set() };
    return { state: st, routes: { "POST /2013-04-01/hostedzone/:zone/rrset/": (req) => changeRecords(st, req) } };
});

/** Makes ACM see the records in the Route 53 fake as DNS. */
export function link(a: ACMState, r: Route53State): void {
    r.dns = a.dns;
}
