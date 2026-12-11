// adoption: none, it finds only a certificate carrying its own owner tag (a request whose answer was lost); ACM takes any number of certificates for a domain, so someone else's is never in the way and never used
import { action, Args } from "monkec/base";
import { ensureCreated, OWNER_TAG } from "monkec/resilience";
import cli from "cli";
import { ACMEntity, ACMDefinition, DnsRecord, awsErrorType } from "./acm-base.ts";

/** TTL of the validation records put in Route 53. */
const RECORD_TTL = 300;

/** Statuses after which a certificate will never be issued. */
const FAILED = ["FAILED", "VALIDATION_TIMED_OUT", "REVOKED", "EXPIRED", "INACTIVE"];

/**
 * A public certificate from AWS Certificate Manager.
 * @interface CertificateDefinition
 */
export interface CertificateDefinition extends ACMDefinition {
    /**
     * @description Domain name the certificate is for, e.g. example.com or *.example.com
     * @minLength 1
     * @maxLength 253
     */
    domain_name: string;

    /**
     * @description Other names the certificate covers, e.g. www.example.com
     */
    subject_alternative_names?: string[];

    /**
     * @description How domain ownership is proven: DNS (records in state, put in Route 53 when hosted_zone_id is set) or EMAIL
     */
    validation_method?: "DNS" | "EMAIL";

    /**
     * @description Key algorithm, e.g. RSA_2048 (the default), EC_prime256v1, EC_secp384r1
     */
    key_algorithm?: string;

    /**
     * @description Route 53 hosted zone to put the DNS validation records in; they are removed when the certificate is deleted
     */
    hosted_zone_id?: string;

    /**
     * @description Tags for the certificate
     */
    tags?: Record<string, string>;
}

/**
 * A DNS record ACM checks to validate one of the certificate's names.
 * @interface ValidationRecord
 */
export interface ValidationRecord {
    /** @description Name being validated */
    domain_name: string;
    /** @description Record name */
    name: string;
    /** @description Record type (CNAME) */
    record_type: string;
    /** @description Record value */
    value: string;
    /** @description PENDING_VALIDATION, SUCCESS or FAILED */
    validation_status?: string;
}

/**
 * What the certificate is in ACM.
 * @interface CertificateState
 */
export interface CertificateState {
    /** @description Certificate ARN */
    certificate_arn?: string;
    /** @description PENDING_VALIDATION, ISSUED, FAILED, ... */
    status?: string;
    /** @description Domain name */
    domain_name?: string;
    /** @description DNS validation records, one per distinct record */
    validation_records?: ValidationRecord[];
    /** @description Name of the validation record for domain_name */
    validation_record_name?: string;
    /** @description Type of the validation record for domain_name (CNAME) */
    validation_record_type?: string;
    /** @description Value of the validation record for domain_name */
    validation_record_value?: string;
    /** @description Hosted zone the validation records were put in */
    route53_zone_id?: string;
    /** @description Validation records put in route53_zone_id by this entity */
    route53_records?: DnsRecord[];
    /** @description When the certificate expires */
    not_after?: string;
    /** @description Why the certificate failed, if it did */
    failure_reason?: string;
}

/**
 * @description AWS Certificate Manager public certificate.
 * Requests a certificate, exposes the DNS records that validate it, and is
 * ready once ACM has issued it. With hosted_zone_id it puts the validation
 * records in that Route 53 zone itself and removes them on delete.
 *
 * ## Secrets
 * - Reads: none (authenticated via AWS provider)
 * - Writes: none
 *
 * ## State Fields for Composition
 * - `state.certificate_arn` - for CloudFront, load balancers and API Gateway
 * - `state.status` - ISSUED once usable
 * - `state.validation_record_name`, `state.validation_record_type`, `state.validation_record_value` - the record to create when DNS is elsewhere
 *
 * ## Composing with Other Entities
 * Works with:
 * - `aws-route53/hosted-zone` - wire its `zone_id` into hosted_zone_id
 * - `aws-cloudfront/cloudfront-distribution` - use certificate_arn (request in us-east-1)
 */
export class Certificate extends ACMEntity<CertificateDefinition, CertificateState> {
    /** DNS validation usually takes a few minutes; wait up to 30. */
    static readonly readiness = { period: 15, initialDelay: 10, attempts: 120 };

    override create(): void {
        const d = this.definition;
        if (!d.domain_name) throw new Error("domain_name is required");
        const { resource } = ensureCreated<{ CertificateArn: string }>({
            find: () => this.findOwn(),
            create: () => this.send("RequestCertificate", this.requestBody(), true),
            what: `certificate for ${d.domain_name}`,
        });
        this.state.certificate_arn = resource.CertificateArn;
        this.state.domain_name = d.domain_name;
        cli.output(`requested certificate ${resource.CertificateArn} for ${d.domain_name}`);

        // ACM fills in the validation records a few seconds after the request.
        for (let i = 0; i < 5; i++) {
            const cert = this.describe();
            if (!cert) break;
            this.note(cert);
            if (this.records().length > 0 || (d.validation_method ?? "DNS") !== "DNS" || FAILED.indexOf(cert.Status) >= 0) break;
            sleep(2000);
        }
        this.putRecords();
    }

    override update(): void {
        const d = this.definition;
        const cert = this.state.certificate_arn ? this.describe() : null;
        if (!cert) {
            this.create();
            return;
        }
        this.note(cert);
        const want = [d.domain_name, ...(d.subject_alternative_names ?? [])].sort();
        const have = (cert.SubjectAlternativeNames ?? [cert.DomainName]).slice().sort();
        if (cert.DomainName !== d.domain_name || want.join(",") !== have.join(",")) {
            throw new Error(`a certificate's names can't change (it covers ${have.join(", ")}); delete this entity and create it again to request one for ${want.join(", ")}`);
        }
        this.syncTags();
        if (this.state.route53_zone_id && this.state.route53_zone_id !== d.hosted_zone_id) {
            // The records go with the zone they were put in.
            this.removeRecords();
        }
        this.putRecords();
    }

    override delete(): void {
        const arn = this.state.certificate_arn;
        if (arn) {
            try {
                this.send("DeleteCertificate", { CertificateArn: arn }, true);
                cli.output(`deleted certificate ${arn}`);
            } catch (err) {
                if (awsErrorType(err) === "ResourceInUseException") {
                    const users = (this.describe()?.InUseBy ?? []).join(", ");
                    throw new Error(`certificate ${arn} is in use${users ? ` by ${users}` : ""}; detach it first`);
                }
                if (awsErrorType(err) !== "ResourceNotFoundException") throw err;
                cli.output(`certificate ${arn} is gone already`);
            }
        }
        this.removeRecords();
    }

    override checkReadiness(): boolean {
        if (!this.state.certificate_arn) return false;
        const cert = this.describe();
        if (!cert) throw new Error(`certificate ${this.state.certificate_arn} not found`);
        this.note(cert);
        if (FAILED.indexOf(cert.Status) >= 0) {
            throw new Error(`certificate ${cert.CertificateArn} is ${cert.Status}${cert.FailureReason ? ` (${cert.FailureReason})` : ""}`);
        }
        this.putRecords();
        return cert.Status === "ISSUED";
    }

    @action("get-validation-records")
    getValidationRecords(_args?: Args): void {
        const records = this.state.validation_records ?? [];
        if (records.length === 0) {
            cli.output("no validation records yet; ACM adds them a few seconds after the request");
            return;
        }
        cli.output("Create these DNS records to validate the certificate:");
        for (const r of records) {
            cli.output(`  ${r.name} ${r.record_type} ${r.value}   (${r.domain_name}: ${r.validation_status ?? "unknown"})`);
        }
    }

    @action("get-info")
    getInfo(_args?: Args): void {
        const cert = this.state.certificate_arn ? this.describe() : null;
        if (!cert) {
            cli.output("certificate not requested yet");
            return;
        }
        this.note(cert);
        cli.output(JSON.stringify({
            certificate_arn: cert.CertificateArn,
            domain_name: cert.DomainName,
            subject_alternative_names: cert.SubjectAlternativeNames,
            status: cert.Status,
            key_algorithm: cert.KeyAlgorithm,
            not_before: cert.NotBefore,
            not_after: cert.NotAfter,
            renewal_eligibility: cert.RenewalEligibility,
            in_use_by: cert.InUseBy,
            validation_records: this.state.validation_records,
            route53_zone_id: this.state.route53_zone_id,
        }, null, 2));
    }

    @action("get-cost-estimate")
    getCostEstimate(_args?: Args): void {
        cli.output("AWS Certificate Manager cost estimate");
        cli.output(`  Certificate: ${this.definition.domain_name} (${this.region})`);
        cli.output("  Public certificates from ACM are free.");
        cli.output("  Total:       $0.00 per month");
        if (this.definition.hosted_zone_id) cli.output("  The validation records are billed as part of the Route 53 hosted zone.");
    }

    @action("costs")
    costs(_args?: Args): void {
        cli.output(JSON.stringify({ type: "aws-acm-certificate", costs: { month: { amount: "0.00", currency: "USD" } } }));
    }

    private requestBody(): Record<string, unknown> {
        const d = this.definition;
        const tags = Object.entries(flatStrings(d.tags)).map(([Key, Value]) => ({ Key, Value }));
        tags.push({ Key: OWNER_TAG, Value: this.path });
        const body: Record<string, unknown> = {
            DomainName: d.domain_name,
            ValidationMethod: d.validation_method ?? "DNS",
            IdempotencyToken: idempotencyToken(),
            Tags: tags,
        };
        const sans = d.subject_alternative_names ?? [];
        if (sans.length > 0) body.SubjectAlternativeNames = [d.domain_name, ...sans.filter((n) => n !== d.domain_name)];
        if (d.key_algorithm) body.KeyAlgorithm = d.key_algorithm;
        return body;
    }

    /**
     * A certificate this entity requested earlier, by a request whose answer
     * was lost: one for domain_name carrying this entity's owner tag.
     */
    private findOwn(): { CertificateArn: string } | undefined {
        const d = this.definition;
        let next: string | undefined;
        do {
            const page = this.send("ListCertificates", {
                CertificateStatuses: ["PENDING_VALIDATION", "ISSUED"],
                Includes: { keyTypes: [d.key_algorithm ?? "RSA_2048"] },
                MaxItems: 1000,
                ...(next ? { NextToken: next } : {}),
            }, true);
            for (const c of page.CertificateSummaryList ?? []) {
                if (c.DomainName !== d.domain_name) continue;
                const tags = this.send("ListTagsForCertificate", { CertificateArn: c.CertificateArn }, true).Tags ?? [];
                if (tags.some((t: any) => t.Key === OWNER_TAG && t.Value === this.path)) return { CertificateArn: c.CertificateArn };
            }
            next = page.NextToken;
        } while (next);
        return undefined;
    }

    /** The certificate, or null when it is gone. */
    private describe(): any | null {
        try {
            return this.send("DescribeCertificate", { CertificateArn: this.state.certificate_arn }, true).Certificate ?? null;
        } catch (err) {
            if (awsErrorType(err) === "ResourceNotFoundException") return null;
            throw err;
        }
    }

    /** Copies what the certificate is into state. */
    private note(cert: any): void {
        this.state.certificate_arn = cert.CertificateArn;
        this.state.status = cert.Status;
        this.state.domain_name = cert.DomainName;
        this.state.not_after = cert.NotAfter !== undefined ? String(cert.NotAfter) : undefined;
        this.state.failure_reason = cert.FailureReason;
        const records: ValidationRecord[] = [];
        for (const o of cert.DomainValidationOptions ?? []) {
            const r = o.ResourceRecord;
            if (!r?.Name || !r?.Value) continue;
            // example.com and *.example.com are validated by the same record.
            if (records.some((x) => x.name === r.Name)) continue;
            records.push({ domain_name: o.DomainName, name: r.Name, record_type: r.Type ?? "CNAME", value: r.Value, validation_status: o.ValidationStatus });
        }
        this.state.validation_records = records;
        const primary = records.find((r) => r.domain_name === cert.DomainName) ?? records[0];
        this.state.validation_record_name = primary?.name;
        this.state.validation_record_type = primary?.record_type;
        this.state.validation_record_value = primary?.value;
    }

    /** The validation records, as DNS records. */
    private records(): DnsRecord[] {
        return (this.state.validation_records ?? []).map((r) => ({ name: r.name, record_type: r.record_type, value: r.value }));
    }

    /** Puts the validation records in hosted_zone_id, if set and not done already. */
    private putRecords(): void {
        const zone = this.definition.hosted_zone_id;
        if (!zone) return;
        const want = this.records();
        if (want.length === 0) return;
        const have = this.state.route53_records ?? [];
        const done = this.state.route53_zone_id === zone && want.every((r) => have.some((h) => h.name === r.name && h.value === r.value));
        if (done) return;
        this.changeRecords(zone, "UPSERT", want, RECORD_TTL);
        this.state.route53_zone_id = zone;
        this.state.route53_records = want;
        cli.output(`put ${want.length} validation record${want.length === 1 ? "" : "s"} in hosted zone ${zone}`);
    }

    /** Removes the validation records this entity put in Route 53. */
    private removeRecords(): void {
        const zone = this.state.route53_zone_id;
        const records = this.state.route53_records ?? [];
        if (!zone || records.length === 0) return;
        for (const r of records) {
            try {
                this.changeRecords(zone, "DELETE", [r], RECORD_TTL);
            } catch (err) {
                // Gone already, or changed by someone else: not this entity's to remove.
                if (awsErrorType(err) !== "InvalidChangeBatch" && awsErrorType(err) !== "NoSuchHostedZone") throw err;
                cli.output(`validation record ${r.name} is not in zone ${zone} as it was put there; leaving it`);
            }
        }
        cli.output(`removed validation records from hosted zone ${zone}`);
        this.state.route53_zone_id = undefined;
        this.state.route53_records = [];
    }

    /** Brings the certificate's tags to the definition's, leaving the owner tag alone. */
    private syncTags(): void {
        const arn = this.state.certificate_arn;
        if (!arn) return;
        const want = flatStrings(this.definition.tags);
        const have: { Key: string; Value?: string }[] = this.send("ListTagsForCertificate", { CertificateArn: arn }, true).Tags ?? [];
        const remove = have.filter((t) => t.Key !== OWNER_TAG && want[t.Key] !== (t.Value ?? ""));
        const add = Object.entries(want).filter(([k, v]) => !have.some((t) => t.Key === k && (t.Value ?? "") === v));
        if (remove.length > 0) this.send("RemoveTagsFromCertificate", { CertificateArn: arn, Tags: remove }, true);
        if (add.length > 0) this.send("AddTagsToCertificate", { CertificateArn: arn, Tags: add.map(([Key, Value]) => ({ Key, Value })) }, true);
    }
}

/** A token that makes ACM carry out a request once if it is sent again within an hour (1 to 32 word characters). */
function idempotencyToken(): string {
    let random = "";
    while (random.length < 32) random += Math.floor(Math.random() * 0x100000000).toString(16).padStart(8, "0");
    return random.slice(0, 32);
}

/**
 * A map of tags as given: Monk keeps a definition's maps as a tree, so a
 * key with slashes comes back nested, and is joined up here.
 */
function flatStrings(m: Record<string, any> | undefined, prefix = ""): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(m ?? {})) {
        const key = prefix ? `${prefix}/${k}` : k;
        if (v !== null && typeof v === "object" && !Array.isArray(v)) Object.assign(out, flatStrings(v, key));
        else if (v !== undefined && v !== null) out[key] = String(v);
    }
    return out;
}
