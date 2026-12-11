import { SESIdentityEntity, SESIdentityDefinition, SESIdentityState } from "./identity-base.ts";
import { action, Args } from "monkec/base";
import cli from "cli";
import { validateEmailAddress, type SESEmailIdentityResponse } from "./common.ts";
import { printCostEstimate, printCosts } from "./ses-pricing.ts";

/**
 * Definition interface for AWS SES Email Identity entity.
 * @interface SESEmailIdentityDefinition
 */
export interface SESEmailIdentityDefinition extends SESIdentityDefinition {
    /** @description Email address to verify and use for sending */
    email_address: string;
    /** @description Not used: an address is DKIM-signed by its domain's identity, so set dkim_signing_enabled on aws-ses/ses-domain-identity instead */
    dkim_signing_enabled?: boolean;
}

/**
 * State interface for AWS SES Email Identity entity.
 * @interface SESEmailIdentityState
 */
export interface SESEmailIdentityState extends SESIdentityState {
    /** @description Email address identity */
    email_address?: string;
}

/**
 * @description AWS SES Email Identity entity.
 * Creates and manages an Amazon SES email address identity. Creating it makes
 * SES send a verification email to the address; the identity can send once
 * the owner clicks its link.
 *
 * ## Secrets
 * - Reads: none (authenticated via AWS provider)
 * - Writes: none
 *
 * ## Verification
 * The identity is ready as soon as SES has it, verified or not: verification
 * needs a person and may never happen. `state.verification_status` is PENDING
 * until then and `state.verified` says whether it can send. SES marks it
 * FAILED after 72 hours unverified; it is then not ready.
 *
 * ## Adoption
 * An address SES already has, not made by this entity, is refused unless
 * the definition sets `adopt: true`; then it is read, never changed and never
 * deleted (`state.existing`).
 *
 * ## State Fields for Composition
 * - `state.email_address` - Email address for sending
 * - `state.verified` - Whether the identity is verified and ready for sending
 * - `state.verification_status` - PENDING, SUCCESS, FAILED, ...
 *
 * ## Composing with Other Entities
 * Works with:
 * - `aws-ses/ses-configuration-set` - Default configuration set of the identity
 * - `aws-ses/ses-domain-identity` - DKIM signing for the address's domain
 */
export class SESEmailIdentity extends SESIdentityEntity<SESEmailIdentityDefinition, SESEmailIdentityState> {

    static readonly readiness = { period: 10, initialDelay: 2, attempts: 30 };

    protected desiredName(): string {
        const email = this.definition.email_address;
        if (!validateEmailAddress(email)) {
            throw new Error(`Invalid email address format: ${email}`);
        }
        return email;
    }

    protected stateName(): string | undefined {
        return this.state.email_address;
    }

    protected setStateName(name: string | undefined): void {
        this.state.email_address = name;
    }

    protected label(): string {
        return "Email identity";
    }

    protected verificationHint(name: string): string {
        return `SES sent a verification email to ${name}; the identity can send once its link is clicked`;
    }

    protected reconcileOwn(_name: string, _live: SESEmailIdentityResponse): boolean {
        // DKIM of an address follows its domain: SES refuses to change it here.
        return false;
    }

    protected fillOwnState(_name: string, _live: SESEmailIdentityResponse | undefined): void {
        // No fields beyond the shared ones.
    }

    @action("get-verification-status")
    getVerificationStatus(_args?: Args): void {
        const identity = this.liveIdentity();
        cli.output(`Email Identity: ${this.state.email_address}`);
        cli.output(`Verification Status: ${identity.VerificationStatus}`);
        cli.output(`Verified: ${identity.VerificationStatus === "SUCCESS" ? "Yes" : "No"}`);
        cli.output(`Verified For Sending: ${identity.VerifiedForSendingStatus ? "Yes" : "No"}`);
        if (identity.ConfigurationSetName) cli.output(`Configuration Set: ${identity.ConfigurationSetName}`);
        if (identity.DkimAttributes) {
            cli.output(`DKIM Signing: ${identity.DkimAttributes.SigningEnabled ? "Enabled" : "Disabled"}`);
            cli.output(`DKIM Status: ${identity.DkimAttributes.Status || "N/A"}`);
        }
    }

    /**
     * Sends one email from the address. Args: to (defaults to the address
     * itself), subject, body. SES refuses to send from an unverified
     * identity, and in its sandbox to unverified recipients other than its
     * mailbox simulator (e.g. success@simulator.amazonses.com).
     */
    @action("send-test-email")
    sendTestEmail(args?: Args): void {
        const from = this.state.email_address;
        if (!from) throw new Error("Email identity not created yet");
        const to = args?.to || from;
        const id = this.sendEmail(
            from,
            to,
            args?.subject || "Test email from AWS SES",
            args?.body || "This is a test email sent via AWS SES.",
        );
        cli.output(`Test email sent to ${to}`);
        cli.output(`Message ID: ${id}`);
    }

    @action("get-dkim-tokens")
    getDkimTokens(_args?: Args): void {
        const identity = this.liveIdentity();
        const tokens = identity.DkimAttributes?.Tokens ?? [];
        if (tokens.length === 0) {
            cli.output(`No DKIM tokens for ${this.state.email_address}: an address is DKIM-signed by its domain's identity (aws-ses/ses-domain-identity).`);
            return;
        }
        const domain = this.state.email_address!.split("@")[1];
        cli.output(`DKIM Tokens for ${this.state.email_address} (status ${identity.DkimAttributes?.Status}):`);
        tokens.forEach((token: string, i: number) => {
            cli.output(`Record ${i + 1}: ${token}._domainkey.${domain} CNAME ${token}.dkim.amazonses.com`);
        });
    }

    @action("get-cost-estimate")
    getCostEstimate(_args?: Args): void {
        printCostEstimate(`SES email identity ${this.state.email_address ?? this.definition.email_address}`, this.region, this.definition.estimated_monthly_messages);
    }

    @action("costs")
    costs(_args?: Args): void {
        printCosts("aws-ses-email-identity", this.region, this.definition.estimated_monthly_messages, !!this.state.email_address && !this.state.existing);
    }
}
