// Common types and utilities for AWS SES entities
import type { SESTag } from "./ses-base.ts";

/**
 * Validate email address format
 */
export function validateEmailAddress(email: string): boolean {
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    return emailRegex.test(email);
}

/**
 * Validate domain name format
 */
export function validateDomainName(domain: string): boolean {
    const domainRegex = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/i;
    return domainRegex.test(domain);
}

/**
 * Verification status types
 */
export type VerificationStatus = "PENDING" | "SUCCESS" | "FAILED" | "TEMPORARY_FAILURE" | "NOT_STARTED";

export interface SESDkimAttributes {
    SigningEnabled?: boolean;
    Status?: string;
    Tokens?: string[];
    SigningAttributesOrigin?: string;
    NextSigningKeyLength?: string;
    CurrentSigningKeyLength?: string;
}

/**
 * GetConfigurationSet response
 */
export interface SESConfigurationSet {
    ConfigurationSetName?: string;
    TrackingOptions?: {
        CustomRedirectDomain?: string;
        HttpsPolicy?: string;
    };
    DeliveryOptions?: {
        TlsPolicy?: string;
        SendingPoolName?: string;
    };
    ReputationOptions?: {
        ReputationMetricsEnabled?: boolean;
        LastFreshStart?: string;
    };
    SendingOptions?: {
        SendingEnabled?: boolean;
    };
    SuppressionOptions?: {
        SuppressedReasons?: string[];
    };
    Tags?: SESTag[];
}

/**
 * GetEmailIdentity response
 */
export interface SESEmailIdentityResponse {
    IdentityType?: string;
    VerificationStatus?: VerificationStatus;
    VerifiedForSendingStatus?: boolean;
    SendingEnabled?: boolean;
    DkimAttributes?: SESDkimAttributes;
    MailFromAttributes?: {
        MailFromDomain?: string;
        MailFromDomainStatus?: string;
        BehaviorOnMxFailure?: string;
    };
    ConfigurationSetName?: string;
    Tags?: SESTag[];
}

/**
 * A DNS record to publish for an identity.
 */
export interface DnsRecord {
    /** @description Record name, e.g. abc._domainkey.example.com */
    name: string;
    /** @description Record type, e.g. CNAME */
    record_type: string;
    /** @description Record value, e.g. abc.dkim.amazonses.com */
    value: string;
}

/**
 * The Easy DKIM CNAME records for a domain's DKIM tokens.
 */
export function dkimRecords(domain: string, tokens: string[] | undefined): DnsRecord[] {
    return (tokens ?? []).map((token) => ({
        name: `${token}._domainkey.${domain}`,
        record_type: "CNAME",
        value: `${token}.dkim.amazonses.com`,
    }));
}

/**
 * DNS records as zone file lines, one per line.
 */
export function zoneLines(records: DnsRecord[]): string {
    return records.map((r) => `${r.name}. ${r.record_type} ${r.value}.`).join("\n");
}
