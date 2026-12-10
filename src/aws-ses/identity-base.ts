import { AWSSESEntity, AWSSESDefinition, AWSSESState } from "./ses-base.ts";
import { ensureCreated, deleteIfExists, httpFailure } from "monkec/resilience";
import cli from "cli";
import type { VerificationStatus, SESEmailIdentityResponse } from "./common.ts";

export interface SESIdentityDefinition extends AWSSESDefinition {
    /** @description Configuration set to send through by default; changed on update, left as is when removed from the definition */
    configuration_set_name?: string;
    /** @description Expected messages sent a month, for cost estimates */
    estimated_monthly_messages?: number;
}

export interface SESIdentityState extends AWSSESState {
    /** @description Current verification status: PENDING until the owner verifies, then SUCCESS (FAILED after 72 hours without it) */
    verification_status?: VerificationStatus;
    /** @description Whether the identity is verified and can send */
    verified?: boolean;
    /** @description DKIM status: NOT_STARTED, PENDING, SUCCESS, FAILED or TEMPORARY_FAILURE */
    dkim_status?: string;
    /** @description DKIM tokens for DNS configuration */
    dkim_tokens?: string[];
    /** @description Default configuration set of the identity, as SES has it */
    configuration_set_name?: string;
}

/** The SES API path of an identity. */
export function identityPath(name: string): string {
    return `/v2/email/identities/${encodeURIComponent(name)}`;
}

/**
 * Shared lifecycle of email address and domain identities: both are SES
 * "email identities", made and read through the same calls.
 *
 * An identity that exists already and wasn't made by this entity is adopted
 * (existing: true): it is read, never changed and never deleted. One this
 * entity made carries its monk.io/owner tag, so a create retried after a lost
 * answer finds its own identity rather than adopting it.
 *
 * Readiness doesn't wait for verification, which needs someone to click a
 * link or publish DNS records and may never happen: an identity is ready
 * once SES has it and verification hasn't failed. state.verified says
 * whether it can send.
 */
export abstract class SESIdentityEntity<
    TDefinition extends SESIdentityDefinition,
    TState extends SESIdentityState
> extends AWSSESEntity<TDefinition, TState> {

    /** The identity's name from the definition, checked. */
    protected abstract desiredName(): string;
    /** The identity's name in state. */
    protected abstract stateName(): string | undefined;
    protected abstract setStateName(name: string | undefined): void;
    /** What the identity is called in messages, e.g. "Email identity". */
    protected abstract label(): string;
    /** Changes the identity's own settings to the definition; true if any was changed. */
    protected abstract reconcileOwn(name: string, live: SESEmailIdentityResponse): boolean;
    /** Sets the kind's own state fields from what SES has. */
    protected abstract fillOwnState(name: string, live: SESEmailIdentityResponse | undefined): void;

    override create(): void {
        const name = this.desiredName();
        const body: any = { EmailIdentity: name, Tags: this.ownerTags() };
        if (this.definition.configuration_set_name) body.ConfigurationSetName = this.definition.configuration_set_name;
        const { resource, adopted } = ensureCreated<any>({
            find: () => this.find(identityPath(name)),
            create: () => this.send("POST", "/v2/email/identities", body),
            what: `SES identity ${name}`,
        });
        // An identity found first is this entity's only if it carries its
        // owner tag: one it made on an earlier try whose answer was lost.
        const owned = !adopted || this.madeByThis(resource?.Tags);
        this.state.existing = !owned;
        this.setStateName(name);
        let live = this.readIdentity(name);
        if (owned) {
            if (this.reconcile(name, live)) live = this.readIdentity(name);
            cli.output(`${this.label()} ${name} ${adopted ? "found (made by this entity earlier)" : "created"}; ${this.verificationHint(name)}`);
        } else {
            cli.output(`${this.label()} ${name} already exists; adopting it as is. It is not changed, and left in place on delete`);
        }
        this.fillState(name, live);
    }

    override start(): void {
        // Nothing to start; readiness is checked by Monk.
    }

    override stop(): void {
        // An identity can't be stopped.
    }

    override update(): void {
        const name = this.stateName();
        const live = name ? this.find(identityPath(name)) as SESEmailIdentityResponse | undefined : undefined;
        if (!name || live === undefined) {
            cli.output(`${this.label()} not found in SES; creating it`);
            this.create();
            return;
        }
        if (this.state.existing) {
            cli.output(`${this.label()} ${name} was adopted; leaving it unchanged`);
            this.fillState(name, live);
            return;
        }
        const after = this.reconcile(name, live) ? this.readIdentity(name) : live;
        this.fillState(name, after);
        cli.output(`${this.label()} ${name} is up to date`);
    }

    override delete(): void {
        const name = this.stateName();
        if (!name) {
            cli.output(`${this.label()} was never created; nothing to delete`);
            return;
        }
        if (this.state.existing) {
            cli.output(`${this.label()} ${name} was adopted; leaving it in place`);
        } else if (deleteIfExists(() => this.send("DELETE", identityPath(name)))) {
            cli.output(`${this.label()} ${name} deleted`);
        } else {
            cli.output(`${this.label()} ${name} was already deleted`);
        }
        this.setStateName(undefined);
        this.fillState(name, undefined);
    }

    override checkReadiness(): boolean {
        const name = this.stateName();
        if (!name) return false;
        const live = this.find(identityPath(name)) as SESEmailIdentityResponse | undefined;
        this.fillState(name, live);
        if (!live) {
            cli.output(`${this.label()} ${name} is not in SES`);
            return false;
        }
        if (live.VerificationStatus === "FAILED") {
            cli.output(`${this.label()} ${name}: verification failed; ${this.verificationHint(name)}`);
            return false;
        }
        if (live.VerificationStatus !== "SUCCESS") {
            cli.output(`${this.label()} ${name} is ready; verification is ${live.VerificationStatus ?? "pending"}: ${this.verificationHint(name)}`);
        }
        return true;
    }

    checkLiveness(): boolean {
        return this.checkReadiness();
    }

    /** What the owner has to do to verify the identity. */
    protected abstract verificationHint(name: string): string;

    /** GetEmailIdentity, retried as a read. */
    protected readIdentity(name: string): SESEmailIdentityResponse {
        return this.read(identityPath(name));
    }

    /** Brings an identity this entity owns to the definition; true if anything changed. */
    private reconcile(name: string, live: SESEmailIdentityResponse): boolean {
        let changed = false;
        const want = this.definition.configuration_set_name;
        if (want && want !== live.ConfigurationSetName) {
            this.send("PUT", `${identityPath(name)}/configuration-set`, { ConfigurationSetName: want });
            cli.output(`Default configuration set of ${name} set to ${want}`);
            changed = true;
        }
        if (this.reconcileOwn(name, live)) changed = true;
        return changed;
    }

    private fillState(name: string, live: SESEmailIdentityResponse | undefined): void {
        const s: SESIdentityState = this.state;
        s.verification_status = live?.VerificationStatus as SESIdentityState["verification_status"];
        s.verified = live?.VerificationStatus === "SUCCESS";
        s.dkim_status = live?.DkimAttributes?.Status;
        s.dkim_tokens = live?.DkimAttributes?.Tokens;
        s.configuration_set_name = live?.ConfigurationSetName;
        this.fillOwnState(name, live);
    }

    /** The live identity, for actions; throws if it was never created. */
    protected liveIdentity(): SESEmailIdentityResponse {
        const name = this.stateName();
        if (!name) throw new Error(`${this.label()} not created yet`);
        return this.readIdentity(name);
    }

    /**
     * Sends one email from fromAddress. Checks first that the identity is
     * verified, since SES refuses anything else. The send is never repeated
     * after a failure that may have gone through, so no email goes twice.
     */
    protected sendEmail(fromAddress: string, toAddress: string, subject: string, body: string): string {
        const live = this.liveIdentity();
        this.fillState(this.stateName()!, live);
        if (live.VerificationStatus !== "SUCCESS") {
            throw new Error(`Cannot send email: ${this.stateName()} is not verified (status: ${live.VerificationStatus ?? "unknown"}); ${this.verificationHint(this.stateName()!)}`);
        }
        const request: any = {
            FromEmailAddress: fromAddress,
            Destination: { ToAddresses: [toAddress] },
            Content: {
                Simple: {
                    Subject: { Data: subject, Charset: "UTF-8" },
                    Body: { Text: { Data: body, Charset: "UTF-8" } },
                },
            },
        };
        if (this.definition.configuration_set_name) request.ConfigurationSetName = this.definition.configuration_set_name;
        let resp: any;
        try {
            resp = this.send("POST", "/v2/email/outbound-emails", request);
        } catch (e) {
            // No answer, a 5xx or a garbled one: SES may have sent it.
            const f = httpFailure(e);
            if (f && (f.kind !== "status" || f.status >= 500) && e instanceof Error) {
                e.message += " (the email may have been sent anyway; check before sending again)";
            }
            throw e;
        }
        return resp?.MessageId ?? "N/A";
    }
}
