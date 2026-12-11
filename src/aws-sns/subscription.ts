/**
 * @fileoverview AWS SNS Subscription entity for managing topic subscriptions.
 */

// ownership: state-only. SNS subscriptions take no tags; one is this entity's
// when its ARN is the one state records (and not as adopted). Any other
// confirmed subscription of the same topic, protocol and endpoint is someone
// else's. A pending subscription isn't listed with an ARN, so it can't be
// told apart: Subscribe returns its ARN, and it is taken as made here.

import { AWSSNSEntity, AWSSNSDefinition, AWSSNSState, isNotFound, snsErrorCode, sameJson, xmlValue, xmlEntries, flatStrings, entryParams } from "./sns-base.ts";
import { action, Args } from "monkec/base";
import { ensureOwned, leaveAdopted, deleteIfExists } from "monkec/resilience";
import { isSubscriptionArn } from "./common.ts";
import cli from "cli";

/**
 * Valid SNS subscription protocols
 */
export type SNSSubscriptionProtocol =
    | "http"
    | "https"
    | "email"
    | "email-json"
    | "sms"
    | "sqs"
    | "lambda"
    | "application"
    | "firehose";

/**
 * Definition interface for AWS SNS Subscription entity.
 * Configures subscription properties including protocol, endpoint, and filtering policies.
 * @interface SNSSubscriptionDefinition
 */
export interface SNSSubscriptionDefinition extends AWSSNSDefinition {
    /** @description ARN of the SNS topic to subscribe to */
    topic_arn: string;

    /** @description Protocol for the subscription */
    protocol: SNSSubscriptionProtocol;

    /** @description Endpoint for the subscription (email address, URL, queue ARN, function ARN, etc.) */
    endpoint: string;

    /** @description JSON message filtering policy */
    filter_policy?: string;

    /** @description JSON delivery retry policy (HTTP/HTTPS) */
    delivery_policy?: string;

    /** @description Dead letter queue configuration (JSON string with deadLetterTargetArn) */
    redrive_policy?: string;

    /** @description Enable raw message delivery (for SQS/HTTP/Firehose) */
    raw_message_delivery?: boolean;

    /** @description Additional subscription attributes, e.g. FilterPolicyScope or SubscriptionRoleArn */
    attributes?: Record<string, string>;

    /** @description Report the subscription ready only once its endpoint has confirmed it (email, HTTP/HTTPS); by default a pending subscription is ready */
    wait_for_confirmation?: boolean;

    /** @description Use a subscription of this endpoint to the topic that someone else made, as it is: Monk never changes or deletes it. Without it, such a subscription is refused */
    adopt?: boolean;
}

/**
 * State interface for AWS SNS Subscription entity.
 * Contains runtime information about the created subscription.
 * @interface SNSSubscriptionState
 */
export interface SNSSubscriptionState extends AWSSNSState {
    /** @description ARN of the subscription (a real ARN also while confirmation is pending) */
    subscription_arn: string;

    /** @description Whether the subscription is pending confirmation by its endpoint */
    pending_confirmation: boolean;

    /** @description Protocol of the subscription */
    protocol: string;

    /** @description Endpoint of the subscription */
    endpoint: string;

    /** @description ARN of the topic subscribed to */
    topic_arn?: string;
}

/** A subscription of a topic, as ListSubscriptionsByTopic reports it. */
interface Listed {
    arn: string;
    protocol: string;
    endpoint: string;
}

/** Subscription attributes whose values are JSON documents. */
const JSON_ATTRIBUTES = ["FilterPolicy", "DeliveryPolicy", "RedrivePolicy"];

/**
 * @description AWS SNS Subscription entity.
 * Creates and manages subscriptions to Amazon SNS topics for message delivery.
 * Supports protocols: HTTP/HTTPS, email, SMS, SQS, Lambda, application, and Firehose.
 * Email and HTTP/HTTPS subscriptions stay pending until their endpoint confirms them;
 * SQS and Lambda subscriptions are confirmed at once.
 * A confirmed subscription of the same endpoint to the topic that someone else
 * made is refused, unless the definition sets `adopt: true`: then it is used
 * as it is, never changed or deleted.
 *
 * ## Secrets
 * - Reads: none (authenticated via AWS provider)
 * - Writes: none
 *
 * ## State Fields for Composition
 * - `state.subscription_arn` - Subscription ARN for management operations
 * - `state.protocol` - Subscription protocol (email, sqs, lambda, etc.)
 * - `state.endpoint` - Target endpoint receiving messages
 * - `state.pending_confirmation` - Whether subscription awaits confirmation
 *
 * ## Composing with Other Entities
 * Works with:
 * - `aws-sns/sns-topic` - The topic to subscribe to
 * - `aws-sqs/sqs-queue` - Use queue ARN as endpoint for SQS subscriptions (the queue policy must let SNS send to it)
 * - `aws-lambda/lambda-function` - Use function ARN for Lambda subscriptions
 */
export class SNSSubscription extends AWSSNSEntity<SNSSubscriptionDefinition, SNSSubscriptionState> {

    static readiness = {
        period: 5,         // Check every 5 seconds
        initialDelay: 3,   // Wait 3 seconds before first check
        attempts: 20       // Up to 100 seconds of checking
    };

    /** update() also applies attributes held back while the subscription was pending, so it runs every time. */
    protected override isIdempotentUpdateEnabled(): boolean {
        return false;
    }

    /**
     * Create a new subscription or adopt an existing one
     */
    override create(): void {
        const { topic_arn, protocol, endpoint } = this.definition;
        const recorded = this.state.existing ? undefined : this.state.subscription_arn;
        const { resource: arn, existing, created } = ensureOwned<string>({
            find: () => this.findSubscription()?.arn,
            create: () => this.subscribe(),
            ownerOf: (found) => (recorded && found === recorded ? this.path : undefined),
            owner: this.path,
            adopt: this.definition.adopt,
            what: `subscription ${protocol}:${endpoint} of ${topic_arn}`,
        });
        // Recorded before anything else can fail, so a retry knows it as this entity's.
        this.state.subscription_arn = arn;
        this.state.existing = existing;
        this.state.protocol = protocol;
        this.state.endpoint = endpoint;
        this.state.topic_arn = topic_arn;
        const attrs = this.getSubscriptionAttributes(arn) ?? {};
        const pending = attrs.PendingConfirmation === "true";
        this.state.pending_confirmation = pending;
        if (created) cli.output(`SNS subscription created: ${arn}`);
        if (pending) {
            cli.output(`The subscription is pending until ${endpoint} confirms it.`);
        }
    }

    /**
     * Update subscription attributes
     */
    override update(): void {
        const d = this.definition;
        const arn = this.state.subscription_arn;
        if (leaveAdopted(this.state.existing, `subscription ${arn}`, "update")) return;
        if (!isSubscriptionArn(arn)) {
            this.create();
            return;
        }
        const moved = (this.state.topic_arn !== undefined && this.state.topic_arn !== d.topic_arn)
            || (this.state.protocol !== undefined && this.state.protocol !== d.protocol)
            || (this.state.endpoint !== undefined && this.state.endpoint !== d.endpoint);
        if (moved) {
            cli.output("Topic, protocol or endpoint changed; replacing the subscription");
            this.unsubscribe(arn);
            this.create();
            return;
        }
        const live = this.getSubscriptionAttributes(arn);
        if (live === null) {
            cli.output("Subscription not found; subscribing again");
            this.create();
            return;
        }
        this.state.pending_confirmation = live.PendingConfirmation === "true";
        if (this.state.pending_confirmation) {
            cli.output("Subscription is pending confirmation; its attributes are set once it is confirmed");
            return;
        }
        let changed = 0;
        for (const [name, value] of Object.entries(this.desiredAttributes())) {
            const have = live[name] ?? "";
            if (JSON_ATTRIBUTES.indexOf(name) >= 0 ? sameJson(have, value) : have === value) continue;
            this.setSubscriptionAttribute(arn, name, value);
            changed++;
        }
        cli.output(changed > 0 ? `Updated ${changed} attribute(s) of ${arn}` : `Subscription ${arn} is up to date`);
    }

    /**
     * Delete the subscription
     */
    override delete(): void {
        const arn = this.state.subscription_arn;
        if (!arn) {
            cli.output("No subscription to delete");
            return;
        }
        if (leaveAdopted(this.state.existing, `subscription ${arn}`, "delete")) return;
        if (!isSubscriptionArn(arn)) {
            cli.output("Subscription has no ARN (it was never confirmed); SNS removes unconfirmed subscriptions itself after a few days");
            return;
        }
        this.unsubscribe(arn);
    }

    /**
     * Ready once the subscription exists; with wait_for_confirmation, once
     * its endpoint has confirmed it too.
     */
    override checkReadiness(): boolean {
        const arn = this.state.subscription_arn;
        if (!isSubscriptionArn(arn)) return false;
        const attrs = this.getSubscriptionAttributes(arn);
        if (attrs === null) return false;
        this.state.pending_confirmation = attrs.PendingConfirmation === "true";
        if (this.state.pending_confirmation && this.definition.wait_for_confirmation) return false;
        return true;
    }

    checkLiveness(): boolean {
        return this.checkReadiness();
    }

    /**
     * Custom action: Get subscription attributes
     */
    @action("get-attributes")
    getAttributes(_args?: Args): Record<string, any> {
        const arn = this.state.subscription_arn;
        if (!isSubscriptionArn(arn)) throw new Error("Subscription not created yet");
        const attrs = this.getSubscriptionAttributes(arn);
        if (attrs === null) throw new Error(`Subscription ${arn} not found`);
        const out: Record<string, any> = {};
        for (const [k, v] of Object.entries(attrs)) {
            if (JSON_ATTRIBUTES.indexOf(k) >= 0 || k === "EffectiveDeliveryPolicy") {
                try {
                    out[k] = JSON.parse(v);
                    continue;
                } catch (_e) {
                    // not JSON: kept as it is
                }
            }
            out[k] = k === "RawMessageDelivery" || k === "PendingConfirmation" ? v === "true" : v;
        }
        cli.output(JSON.stringify(out, null, 2));
        return out;
    }

    /**
     * Custom action: Set filter policy
     */
    @action("set-filter-policy")
    setFilterPolicy(args?: Args): void {
        const filterPolicy = args?.filter_policy;
        if (!filterPolicy) {
            throw new Error("Required: filter_policy (JSON string)");
        }
        this.setSubscriptionAttribute(this.confirmedArn(), "FilterPolicy", filterPolicy);
        cli.output("Filter policy updated");
    }

    /**
     * Custom action: Set redrive policy (DLQ)
     */
    @action("set-redrive-policy")
    setRedrivePolicy(args?: Args): void {
        const redrivePolicy = args?.redrive_policy;
        if (!redrivePolicy) {
            throw new Error("Required: redrive_policy (JSON string with deadLetterTargetArn)");
        }
        this.setSubscriptionAttribute(this.confirmedArn(), "RedrivePolicy", redrivePolicy);
        cli.output("Redrive policy updated");
    }

    /**
     * Custom action: Confirm subscription (for HTTP/HTTPS endpoints)
     */
    @action("confirm-subscription")
    confirmSubscription(args?: Args): void {
        const token = args?.token;
        if (!token) {
            throw new Error("Required: token (confirmation token from SNS message)");
        }
        const xml = this.send("ConfirmSubscription", { TopicArn: this.definition.topic_arn, Token: token }, false);
        const arn = xmlValue(xml, "SubscriptionArn");
        if (arn) {
            this.state.subscription_arn = arn;
            this.state.pending_confirmation = false;
            cli.output(`Subscription confirmed: ${arn}`);
        }
    }

    /** The subscription's ARN, if it is confirmed. */
    private confirmedArn(): string {
        const arn = this.state.subscription_arn;
        if (!isSubscriptionArn(arn)) throw new Error("Subscription not created yet");
        const attrs = this.getSubscriptionAttributes(arn);
        if (attrs === null) throw new Error(`Subscription ${arn} not found`);
        if (attrs.PendingConfirmation === "true") throw new Error("Subscription is pending confirmation");
        return arn;
    }

    /** The attributes the definition asks for. */
    private desiredAttributes(): Record<string, string> {
        const d = this.definition;
        const attrs: Record<string, string> = {};
        if (d.filter_policy !== undefined) attrs.FilterPolicy = d.filter_policy;
        if (d.delivery_policy !== undefined) attrs.DeliveryPolicy = d.delivery_policy;
        if (d.redrive_policy !== undefined) attrs.RedrivePolicy = d.redrive_policy;
        if (d.raw_message_delivery !== undefined) attrs.RawMessageDelivery = String(d.raw_message_delivery);
        Object.assign(attrs, flatStrings(d.attributes));
        return attrs;
    }

    /** Subscribes the endpoint; returns the subscription's ARN, pending or not. */
    private subscribe(): string {
        const { topic_arn, protocol, endpoint } = this.definition;
        const params: Record<string, string> = {
            TopicArn: topic_arn,
            Protocol: protocol,
            Endpoint: endpoint,
            // Without it SNS answers "pending confirmation" instead of an
            // ARN until the endpoint confirms.
            ReturnSubscriptionArn: "true",
        };
        entryParams(params, "Attributes", this.desiredAttributes());
        cli.output(`Subscribing ${protocol}:${endpoint} to ${topic_arn}`);
        const arn = xmlValue(this.send("Subscribe", params, false), "SubscriptionArn");
        if (!isSubscriptionArn(arn)) throw new Error(`Subscribe answered without a subscription ARN (${arn ?? "none"})`);
        return arn!;
    }

    private unsubscribe(arn: string): void {
        let done: boolean;
        try {
            done = deleteIfExists(() => { this.send("Unsubscribe", { SubscriptionArn: arn }, true); });
        } catch (e) {
            // SNS refuses to remove a subscription its endpoint never
            // confirmed; it removes it itself after a few days.
            if (snsErrorCode(e) === "InvalidParameter" && /pending confirmation/i.test(String((e as Error).message))) {
                cli.output(`SNS subscription ${arn} is pending confirmation, which SNS won't unsubscribe; SNS removes it itself after a few days`);
                return;
            }
            throw e;
        }
        cli.output(done ? `SNS subscription ${arn} deleted` : `SNS subscription ${arn} is gone already`);
    }

    /**
     * The confirmed subscription of the definition's endpoint to its topic,
     * if there is one. Pending ones are listed without an ARN; subscribing
     * again gives theirs.
     */
    private findSubscription(): Listed | undefined {
        const { topic_arn, protocol, endpoint } = this.definition;
        for (const m of this.listAll("ListSubscriptionsByTopic", { TopicArn: topic_arn }, "member")) {
            const sub: Listed = {
                arn: xmlValue(m, "SubscriptionArn") ?? "",
                protocol: xmlValue(m, "Protocol") ?? "",
                endpoint: xmlValue(m, "Endpoint") ?? "",
            };
            if (sub.protocol === protocol && sub.endpoint === endpoint && isSubscriptionArn(sub.arn)) return sub;
        }
        return undefined;
    }

    /** The subscription's attributes, or null when there is no such subscription. */
    private getSubscriptionAttributes(arn: string): Record<string, string> | null {
        try {
            return xmlEntries(this.send("GetSubscriptionAttributes", { SubscriptionArn: arn }, true));
        } catch (e) {
            if (isNotFound(e)) return null;
            throw e;
        }
    }

    private setSubscriptionAttribute(arn: string, name: string, value: string): void {
        this.sendSoonAfterCreate("SetSubscriptionAttributes", { SubscriptionArn: arn, AttributeName: name, AttributeValue: value });
        cli.output(`Set ${name} of ${arn}`);
    }
}
