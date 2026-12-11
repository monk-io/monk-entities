import { SESIdentityEntity, SESIdentityDefinition, SESIdentityState, identityPath } from "./identity-base.ts";
import { action, Args } from "monkec/base";
import cli from "cli";
import { validateDomainName, dkimRecords, zoneLines, type DnsRecord, type SESEmailIdentityResponse } from "./common.ts";
import { printCostEstimate, printCosts } from "./ses-pricing.ts";

export interface SESDomainIdentityDefinition extends SESIdentityDefinition {
    /** @description Domain name to verify and use for sending */
    domain_name: string;
    /** @description DKIM signing of mail from the domain; SES enables it on new domains, so leave out to keep that */
    dkim_signing_enabled?: boolean;
    /** @description Custom MAIL FROM domain, a subdomain of domain_name, e.g. mail.example.com */
    mail_from_domain?: string;
    /** @description What SES does when the MAIL FROM domain has no MX record: USE_DEFAULT_VALUE or REJECT_MESSAGE (UseDefaultValue and RejectMessage work too) */
    mail_from_behavior_on_mx_failure?: "USE_DEFAULT_VALUE" | "REJECT_MESSAGE" | "UseDefaultValue" | "RejectMessage";
}

export interface SESDomainIdentityState extends SESIdentityState {
    /** @description Domain name identity */
    domain_name?: string;
    /** @description DKIM CNAME records to publish in the domain's DNS; SES verifies the domain by them */
    dkim_records?: DnsRecord[];
    /** @description The DKIM CNAME records as zone file lines, one per line */
    dkim_zone_records?: string;
    /** @description Custom MAIL FROM domain, as SES has it */
    mail_from_domain?: string;
    /** @description Status of the MAIL FROM domain: PENDING, SUCCESS, FAILED or TEMPORARY_FAILURE */
    mail_from_domain_status?: string;
    /** @description Not used: SES verifies domains by their DKIM records (dkim_records), not a TXT token */
    verification_token?: string;
}

function mxFailureBehavior(v: string | undefined): string {
    if (v === "RejectMessage" || v === "REJECT_MESSAGE") return "REJECT_MESSAGE";
    return "USE_DEFAULT_VALUE";
}

/**
 * @description AWS SES Domain Identity entity.
 * Creates and manages an SES domain identity for sending email from any
 * address at the domain, with Easy DKIM.
 *
 * ## Secrets
 * - Reads: none (authenticated via AWS provider)
 * - Writes: none
 *
 * ## DNS Configuration
 * SES verifies the domain once the DKIM CNAME records in `state.dkim_records`
 * (also `state.dkim_zone_records`, as zone file lines) are published in its
 * DNS. The identity is ready before that: verification may take up to 72
 * hours, or never come. `state.verified` says whether it can send.
 *
 * ## Adoption
 * A domain SES already has, not made by this entity, is refused unless the
 * definition sets `adopt: true`; then it is read, never changed and never
 * deleted (`state.existing`).
 *
 * ## State Fields for Composition
 * - `state.domain_name` - Domain for sending emails
 * - `state.verified` - Whether domain verification is complete
 * - `state.dkim_tokens` - DKIM tokens
 * - `state.dkim_records`, `state.dkim_zone_records` - DKIM CNAME records for DNS
 *
 * ## Composing with Other Entities
 * Works with:
 * - `aws-ses/ses-configuration-set` - Default configuration set of the domain
 * - `aws-route53` or `cloudflare` DNS records - publish the DKIM records
 */
export class SESDomainIdentity extends SESIdentityEntity<SESDomainIdentityDefinition, SESDomainIdentityState> {

    static readonly readiness = { period: 10, initialDelay: 2, attempts: 30 };

    protected desiredName(): string {
        const domain = this.definition.domain_name;
        if (!validateDomainName(domain)) {
            throw new Error(`Invalid domain name format: ${domain}`);
        }
        const mailFrom = this.definition.mail_from_domain;
        if (mailFrom && !mailFrom.toLowerCase().endsWith(`.${domain.toLowerCase()}`)) {
            throw new Error(`mail_from_domain ${mailFrom} must be a subdomain of ${domain}`);
        }
        return domain;
    }

    protected stateName(): string | undefined {
        return this.state.domain_name;
    }

    protected setStateName(name: string | undefined): void {
        this.state.domain_name = name;
    }

    protected label(): string {
        return "Domain identity";
    }

    protected verificationHint(name: string): string {
        return `publish its DKIM CNAME records (state.dkim_records, or the get-dns-records action) in the DNS of ${name}`;
    }

    protected reconcileOwn(name: string, live: SESEmailIdentityResponse): boolean {
        let changed = false;
        const dkim = this.definition.dkim_signing_enabled;
        if (dkim !== undefined && (live.DkimAttributes?.SigningEnabled ?? false) !== dkim) {
            this.send("PUT", `${identityPath(name)}/dkim`, { SigningEnabled: dkim });
            cli.output(`DKIM signing of ${name} ${dkim ? "enabled" : "disabled"}`);
            changed = true;
        }
        const mailFrom = this.definition.mail_from_domain;
        if (mailFrom) {
            const behavior = mxFailureBehavior(this.definition.mail_from_behavior_on_mx_failure);
            const cur = live.MailFromAttributes ?? {};
            if (cur.MailFromDomain !== mailFrom || cur.BehaviorOnMxFailure !== behavior) {
                this.send("PUT", `${identityPath(name)}/mail-from`, { MailFromDomain: mailFrom, BehaviorOnMxFailure: behavior });
                cli.output(`MAIL FROM domain of ${name} set to ${mailFrom}`);
                changed = true;
            }
        }
        return changed;
    }

    protected fillOwnState(name: string, live: SESEmailIdentityResponse | undefined): void {
        const records = live ? dkimRecords(name, live.DkimAttributes?.Tokens) : [];
        this.state.dkim_records = live ? records : undefined;
        this.state.dkim_zone_records = live ? zoneLines(records) : undefined;
        this.state.mail_from_domain = live?.MailFromAttributes?.MailFromDomain;
        this.state.mail_from_domain_status = live?.MailFromAttributes?.MailFromDomainStatus;
        this.state.verification_token = undefined;
    }

    @action("get-verification-status")
    getVerificationStatus(_args?: Args): void {
        const identity = this.liveIdentity();
        cli.output(`Domain Identity: ${this.state.domain_name}`);
        cli.output(`Verification Status: ${identity.VerificationStatus}`);
        cli.output(`Verified: ${identity.VerificationStatus === "SUCCESS" ? "Yes" : "No"}`);
        cli.output(`Verified For Sending: ${identity.VerifiedForSendingStatus ? "Yes" : "No"}`);
        if (identity.ConfigurationSetName) cli.output(`Configuration Set: ${identity.ConfigurationSetName}`);
        if (identity.DkimAttributes) {
            cli.output(`DKIM Signing: ${identity.DkimAttributes.SigningEnabled ? "Enabled" : "Disabled"}`);
            cli.output(`DKIM Status: ${identity.DkimAttributes.Status || "N/A"}`);
        }
        if (identity.MailFromAttributes?.MailFromDomain) {
            cli.output(`MAIL FROM Domain: ${identity.MailFromAttributes.MailFromDomain} (${identity.MailFromAttributes.MailFromDomainStatus || "N/A"})`);
        }
    }

    @action("get-dns-records")
    getDnsRecords(_args?: Args): void {
        const identity = this.liveIdentity();
        const domain = this.state.domain_name!;
        cli.output(`DNS records for ${domain} (verification ${identity.VerificationStatus}, DKIM ${identity.DkimAttributes?.Status || "N/A"})`);
        const records = dkimRecords(domain, identity.DkimAttributes?.Tokens);
        if (records.length > 0) {
            cli.output(`DKIM (required, verifies the domain):`);
            for (const r of records) cli.output(`  ${r.name} ${r.record_type} ${r.value}`);
        }
        cli.output(`SPF (recommended):`);
        cli.output(`  ${domain} TXT "v=spf1 include:amazonses.com ~all"`);
        cli.output(`DMARC (recommended):`);
        cli.output(`  _dmarc.${domain} TXT "v=DMARC1; p=none;"`);
        const mailFrom = identity.MailFromAttributes?.MailFromDomain;
        if (mailFrom) {
            cli.output(`MAIL FROM domain (required for ${mailFrom}):`);
            cli.output(`  ${mailFrom} MX "10 feedback-smtp.${this.region}.amazonses.com"`);
            cli.output(`  ${mailFrom} TXT "v=spf1 include:amazonses.com ~all"`);
        }
    }

    /**
     * Sends one email from an address at the domain. Args: to (required),
     * from (default noreply@<domain>), subject, body. SES refuses to send
     * from an unverified domain, and in its sandbox to unverified recipients
     * other than its mailbox simulator (e.g. success@simulator.amazonses.com).
     */
    @action("send-test-email")
    sendTestEmail(args?: Args): void {
        const domain = this.state.domain_name;
        if (!domain) throw new Error("Domain identity not created yet");
        const to = args?.to;
        if (!to) throw new Error("Recipient email address required (use: to=user@example.com)");
        const from = args?.from || `noreply@${domain}`;
        const id = this.sendEmail(
            from,
            to,
            args?.subject || `Test email from ${domain}`,
            args?.body || `This is a test email sent from ${domain} via AWS SES.`,
        );
        cli.output(`Test email sent from ${from} to ${to}`);
        cli.output(`Message ID: ${id}`);
    }

    @action("get-cost-estimate")
    getCostEstimate(_args?: Args): void {
        printCostEstimate(`SES domain identity ${this.state.domain_name ?? this.definition.domain_name}`, this.region, this.definition.estimated_monthly_messages);
    }

    @action("costs")
    costs(_args?: Args): void {
        printCosts("aws-ses-domain-identity", this.region, this.definition.estimated_monthly_messages, !!this.state.domain_name && !this.state.existing);
    }
}
