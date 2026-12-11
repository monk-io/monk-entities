import { AWSSESEntity, AWSSESDefinition, AWSSESState } from "./ses-base.ts";
import { action, Args } from "monkec/base";
import { ensureOwned, leaveAdopted, deleteIfExists } from "monkec/resilience";
import cli from "cli";
import type { SESConfigurationSet as SESConfigurationSetResponse } from "./common.ts";
import { printCostEstimate, printCosts } from "./ses-pricing.ts";

export interface SESConfigurationSetDefinition extends AWSSESDefinition {
    /** @description Name of the configuration set: 1-64 letters, digits, _ and - */
    configuration_set_name: string;
    /** @description Enable reputation metrics (bounce and complaint rates) in CloudWatch */
    reputation_metrics_enabled?: boolean;
    /** @description Enable sending through this configuration set (default true) */
    sending_enabled?: boolean;
    /** @description Custom redirect domain for tracking opens and clicks */
    custom_redirect_domain?: string;
    /** @description TLS policy (REQUIRE or OPTIONAL) */
    tls_policy?: "REQUIRE" | "OPTIONAL";
    /** @description Reasons to add recipients to the suppression list (BOUNCE, COMPLAINT); [] for none, leave out for the account's setting */
    suppression_list_reasons?: ("BOUNCE" | "COMPLAINT")[];
    /** @description Expected messages sent a month through the set, for cost estimates */
    estimated_monthly_messages?: number;
    /** @description Use a configuration set of this name that someone else made, as it is: Monk never changes or deletes it. Without it, such a set is refused */
    adopt?: boolean;
}

export interface SESConfigurationSetState extends AWSSESState {
    /** @description Configuration set name */
    configuration_set_name?: string;
    /** @description Whether sending is currently enabled, as SES has it */
    sending_enabled?: boolean;
    /** @description Whether reputation metrics are enabled, as SES has it */
    reputation_metrics_enabled?: boolean;
    /** @description TLS policy, as SES has it */
    tls_policy?: string;
}

function setPath(name: string): string {
    return `/v2/email/configuration-sets/${encodeURIComponent(name)}`;
}

function sameReasons(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
    return [...(a ?? [])].sort().join(",") === [...(b ?? [])].sort().join(",");
}

/**
 * @description AWS SES Configuration Set entity.
 * Creates and manages an SES configuration set: sending, reputation,
 * delivery, tracking and suppression options applied to the email sent
 * through it.
 *
 * ## Secrets
 * - Reads: none (authenticated via AWS provider)
 * - Writes: none
 *
 * ## Adoption
 * Sets this entity makes carry a `monk.io/owner` tag. A configuration set SES
 * already has without it is someone else's, and is refused unless the
 * definition sets `adopt: true`; then it is read, never changed and never
 * deleted (`state.existing`).
 *
 * ## State Fields for Composition
 * - `state.configuration_set_name` - Configuration set name
 * - `state.sending_enabled` - Whether sending is enabled
 *
 * ## Composing with Other Entities
 * Works with:
 * - `aws-ses/ses-email-identity` - Default configuration set of an identity
 * - `aws-ses/ses-domain-identity` - Default configuration set of a domain
 */
export class SESConfigurationSet extends AWSSESEntity<SESConfigurationSetDefinition, SESConfigurationSetState> {

    static readonly readiness = { period: 5, initialDelay: 1, attempts: 12 };

    override create(): void {
        const name = this.definition.configuration_set_name;
        if (!/^[a-zA-Z0-9_-]{1,64}$/.test(name)) {
            throw new Error(`Invalid configuration set name: ${name}. Must be 1-64 characters, letters, numbers, underscore, or dash.`);
        }
        const { existing, created } = ensureOwned<any>({
            find: () => this.find(setPath(name)),
            create: () => this.send("POST", "/v2/email/configuration-sets", this.createBody(name)),
            ownerOf: (found) => this.ownerIn(found?.Tags),
            owner: this.path,
            adopt: this.definition.adopt,
            ownedBefore: !!this.state.configuration_set_name && !this.state.existing,
            what: `SES configuration set ${name}`,
        });
        this.state.existing = existing;
        this.state.configuration_set_name = name;
        let live: SESConfigurationSetResponse = this.read(setPath(name));
        if (!existing) {
            if (!created && this.reconcile(name, live)) live = this.read(setPath(name));
            cli.output(`Configuration set ${name} ${created ? "created" : "found (made by this entity earlier)"}`);
        }
        this.fillState(live);
    }

    override start(): void {
        // Nothing to start; readiness is checked by Monk.
    }

    override stop(): void {
        // A configuration set can't be stopped.
    }

    override update(): void {
        if (leaveAdopted(this.state.existing, `Configuration set ${this.state.configuration_set_name ?? this.definition.configuration_set_name}`, "update")) return;
        const name = this.state.configuration_set_name;
        const live: SESConfigurationSetResponse | undefined = name ? this.find(setPath(name)) : undefined;
        if (!name || live === undefined) {
            cli.output("Configuration set not found in SES; creating it");
            this.create();
            return;
        }
        this.fillState(this.reconcile(name, live) ? this.read(setPath(name)) : live);
        cli.output(`Configuration set ${name} is up to date`);
    }

    override delete(): void {
        const name = this.state.configuration_set_name;
        if (!name) {
            cli.output("Configuration set was never created; nothing to delete");
            return;
        }
        if (leaveAdopted(this.state.existing, `Configuration set ${name}`, "delete")) {
            // left in place
        } else if (deleteIfExists(() => this.send("DELETE", setPath(name)))) {
            cli.output(`Configuration set ${name} deleted`);
        } else {
            cli.output(`Configuration set ${name} was already deleted`);
        }
        this.state.configuration_set_name = undefined;
        this.fillState(undefined);
    }

    override checkReadiness(): boolean {
        const name = this.state.configuration_set_name;
        if (!name) return false;
        const live = this.find(setPath(name));
        this.fillState(live);
        return live !== undefined;
    }

    checkLiveness(): boolean {
        return this.checkReadiness();
    }

    private createBody(name: string): any {
        const d = this.definition;
        const body: any = { ConfigurationSetName: name, Tags: this.ownerTags() };
        if (d.reputation_metrics_enabled !== undefined) body.ReputationOptions = { ReputationMetricsEnabled: d.reputation_metrics_enabled };
        if (d.sending_enabled !== undefined) body.SendingOptions = { SendingEnabled: d.sending_enabled };
        if (d.custom_redirect_domain) body.TrackingOptions = { CustomRedirectDomain: d.custom_redirect_domain };
        if (d.tls_policy) body.DeliveryOptions = { TlsPolicy: d.tls_policy };
        if (d.suppression_list_reasons !== undefined) body.SuppressionOptions = { SuppressedReasons: d.suppression_list_reasons };
        return body;
    }

    /** Sets the options that differ from the definition; true if any did. Options left out of the definition are left as they are. */
    private reconcile(name: string, live: SESConfigurationSetResponse): boolean {
        const d = this.definition;
        const path = setPath(name);
        let changed = false;
        if (d.reputation_metrics_enabled !== undefined && (live.ReputationOptions?.ReputationMetricsEnabled ?? false) !== d.reputation_metrics_enabled) {
            this.send("PUT", `${path}/reputation-options`, { ReputationMetricsEnabled: d.reputation_metrics_enabled });
            changed = true;
        }
        if (d.sending_enabled !== undefined && (live.SendingOptions?.SendingEnabled ?? true) !== d.sending_enabled) {
            this.send("PUT", `${path}/sending`, { SendingEnabled: d.sending_enabled });
            changed = true;
        }
        if (d.custom_redirect_domain && live.TrackingOptions?.CustomRedirectDomain !== d.custom_redirect_domain) {
            this.send("PUT", `${path}/tracking-options`, { CustomRedirectDomain: d.custom_redirect_domain });
            changed = true;
        }
        if (d.tls_policy && (live.DeliveryOptions?.TlsPolicy ?? "OPTIONAL") !== d.tls_policy) {
            const body: any = { TlsPolicy: d.tls_policy };
            // Keep the dedicated IP pool the set sends through.
            if (live.DeliveryOptions?.SendingPoolName) body.SendingPoolName = live.DeliveryOptions.SendingPoolName;
            this.send("PUT", `${path}/delivery-options`, body);
            changed = true;
        }
        if (d.suppression_list_reasons !== undefined && (!live.SuppressionOptions || !sameReasons(live.SuppressionOptions.SuppressedReasons, d.suppression_list_reasons))) {
            this.send("PUT", `${path}/suppression-options`, { SuppressedReasons: d.suppression_list_reasons });
            changed = true;
        }
        return changed;
    }

    private fillState(live: SESConfigurationSetResponse | undefined): void {
        this.state.sending_enabled = live ? (live.SendingOptions?.SendingEnabled ?? true) : undefined;
        this.state.reputation_metrics_enabled = live ? (live.ReputationOptions?.ReputationMetricsEnabled ?? false) : undefined;
        this.state.tls_policy = live ? (live.DeliveryOptions?.TlsPolicy ?? "OPTIONAL") : undefined;
    }

    private liveSet(): SESConfigurationSetResponse {
        const name = this.state.configuration_set_name;
        if (!name) throw new Error("Configuration set not created yet");
        return this.read(setPath(name));
    }

    @action("get-info")
    getInfo(_args?: Args): void {
        const configSet = this.liveSet();
        cli.output(`Configuration Set: ${configSet.ConfigurationSetName}`);
        cli.output(`Sending Enabled: ${(configSet.SendingOptions?.SendingEnabled ?? true) ? "Yes" : "No"}`);
        cli.output(`Reputation Metrics Enabled: ${configSet.ReputationOptions?.ReputationMetricsEnabled ? "Yes" : "No"}`);
        if (configSet.ReputationOptions?.LastFreshStart) cli.output(`Last Fresh Start: ${configSet.ReputationOptions.LastFreshStart}`);
        cli.output(`Custom Redirect Domain: ${configSet.TrackingOptions?.CustomRedirectDomain || "Not set"}`);
        cli.output(`TLS Policy: ${configSet.DeliveryOptions?.TlsPolicy || "OPTIONAL"}`);
        if (configSet.DeliveryOptions?.SendingPoolName) cli.output(`Sending Pool: ${configSet.DeliveryOptions.SendingPoolName}`);
        const reasons = configSet.SuppressionOptions?.SuppressedReasons;
        cli.output(`Suppressed Reasons: ${reasons === undefined ? "account setting" : reasons.length > 0 ? reasons.join(", ") : "None"}`);
    }

    @action("enable-sending")
    enableSending(_args?: Args): void {
        this.setSending(true);
    }

    @action("disable-sending")
    disableSending(_args?: Args): void {
        this.setSending(false);
    }

    private setSending(enabled: boolean): void {
        const name = this.state.configuration_set_name;
        if (!name) throw new Error("Configuration set not created yet");
        this.send("PUT", `${setPath(name)}/sending`, { SendingEnabled: enabled });
        this.state.sending_enabled = enabled;
        cli.output(`Sending ${enabled ? "enabled" : "disabled"} for configuration set: ${name}`);
        if (this.definition.sending_enabled !== undefined && this.definition.sending_enabled !== enabled && !this.state.existing) {
            cli.output(`Note: the definition has sending_enabled: ${this.definition.sending_enabled}, which the next update sets again`);
        }
    }

    @action("get-cost-estimate")
    getCostEstimate(_args?: Args): void {
        printCostEstimate(`SES configuration set ${this.state.configuration_set_name ?? this.definition.configuration_set_name}`, this.region, this.definition.estimated_monthly_messages);
    }

    @action("costs")
    costs(_args?: Args): void {
        printCosts("aws-ses-configuration-set", this.region, this.definition.estimated_monthly_messages, !!this.state.configuration_set_name && !this.state.existing);
    }
}
