import {
    AWSSNSEntity, AWSSNSDefinition, AWSSNSState,
    isNotFound, sameJson, snsErrorCode, xmlBlocks, xmlValue, xmlEntries, flatStrings, entryParams, tagParams,
} from "./sns-base.ts";
import { action, Args } from "monkec/base";
import { ensureOwned, leaveAdopted, deleteIfExists, OWNER_TAG } from "monkec/resilience";
import cli from "cli";
import { validateTopicName, parseTopicArn, isSubscriptionArn, TopicAttributes, type SNSProtocol } from "./common.ts";
import { fetchSNSRates, topicMetric, SNSRates } from "./sns-pricing.ts";

/**
 * Definition interface for AWS SNS Topic entity.
 * Configures topic properties including FIFO settings, encryption, and delivery policies.
 * @interface SNSTopicDefinition
 */
export interface SNSTopicDefinition extends AWSSNSDefinition {
    /** @description Name of the SNS topic; .fifo is appended for FIFO topics when missing */
    topic_name: string;
    /** @description Display name for the topic (max 100 characters), used as the sender of SMS and email */
    display_name?: string;
    /** @description Whether this is a FIFO topic (set at creation, can't be changed) */
    fifo_topic?: boolean;
    /** @description Enable content-based deduplication for FIFO topics */
    content_based_deduplication?: boolean;
    /** @description KMS key ID, ARN or alias for server-side encryption, e.g. alias/aws/sns */
    kms_master_key_id?: string;
    /** @description JSON access policy document for the topic */
    policy?: string;
    /** @description JSON delivery policy for HTTP/HTTPS subscriptions of the topic */
    delivery_policy?: string;
    /** @description Resource tags for the topic */
    tags?: Record<string, string>;
    /** @description Expected messages published per month, for cost estimates; CloudWatch usage of the last 30 days is used when left out */
    estimated_monthly_messages?: number;
    /** @description Use a topic of this name that someone else made, as it is: Monk never changes or deletes it. Without it, such a topic is refused */
    adopt?: boolean;
}

/**
 * State interface for AWS SNS Topic entity.
 * Contains runtime information about the created topic.
 * @interface SNSTopicState
 */
export interface SNSTopicState extends AWSSNSState {
    /** @description SNS topic name */
    topic_name?: string;
    /** @description SNS topic ARN */
    topic_arn?: string;
    /** @description Whether the topic is FIFO */
    is_fifo?: boolean;
}

/** A subscription as ListSubscriptionsByTopic reports it. */
export interface TopicSubscription {
    arn: string;
    protocol: string;
    endpoint: string;
    pending: boolean;
}

/**
 * @description AWS SNS Topic entity.
 * Creates and manages Amazon SNS topics for publish/subscribe messaging patterns.
 * Supports standard topics (high throughput) and FIFO topics (ordered delivery).
 * A topic of that name that someone else made is refused, unless the
 * definition sets `adopt: true`: then it is used as it is, never changed or
 * deleted.
 *
 * ## Secrets
 * - Reads: none (authenticated via AWS provider)
 * - Writes: none
 *
 * ## State Fields for Composition
 * - `state.topic_arn` - Topic ARN for subscriptions and publishing
 * - `state.topic_name` - Topic name
 * - `state.is_fifo` - Whether this is a FIFO topic
 *
 * ## Composing with Other Entities
 * Works with:
 * - `aws-sqs/sqs-queue` - Subscribe queues for fanout message distribution
 * - `aws-lambda/lambda-function` - Invoke functions on message publish
 * - `aws-sns/sns-subscription` - Add SQS, Lambda, email, HTTP, or other endpoint subscriptions
 */
export class SNSTopic extends AWSSNSEntity<SNSTopicDefinition, SNSTopicState> {

    static readonly readiness = { period: 5, initialDelay: 2, attempts: 10 };

    /** update() reconciles the topic with AWS (a topic deleted elsewhere, changed attributes), so it runs every time. */
    protected override isIdempotentUpdateEnabled(): boolean {
        return false;
    }

    override create(): void {
        const name = this.topicName();
        const isFifo = this.definition.fifo_topic === true;
        const { resource: arn, existing, created } = ensureOwned<string>({
            find: () => this.findTopic(name),
            create: () => this.createTopic(name, isFifo),
            ownerOf: (found) => this.ownerOf(found),
            owner: this.path,
            adopt: this.definition.adopt,
            ownedBefore: !!this.state.topic_arn && !this.state.existing,
            what: `SNS topic ${name}`,
        });
        this.state.existing = existing;
        this.state.topic_name = name;
        this.state.topic_arn = arn;
        this.state.is_fifo = name.endsWith(".fifo");
        if (created) cli.output(`SNS topic created: ${arn}`);
    }

    override update(): void {
        if (leaveAdopted(this.state.existing, `SNS topic ${this.state.topic_name ?? this.definition.topic_name}`, "update")) return;
        const arn = this.state.topic_arn;
        const live = arn ? this.getTopicAttributes(arn) : null;
        if (!arn || live === null) {
            cli.output("SNS topic not found; creating it");
            this.create();
            return;
        }
        this.applyAttributes(arn, live);
        this.syncTags(arn);
        cli.output(`SNS topic ${this.state.topic_name} is up to date`);
    }

    override delete(): void {
        const arn = this.state.topic_arn;
        if (!arn) {
            cli.output("SNS topic was never created; nothing to delete");
            return;
        }
        if (leaveAdopted(this.state.existing, `SNS topic ${arn}`, "delete")) return;
        const deleted = deleteIfExists(() => { this.send("DeleteTopic", { TopicArn: arn }, true); });
        cli.output(deleted ? `SNS topic ${arn} deleted` : `SNS topic ${arn} is gone already`);
        this.state.topic_name = undefined;
        this.state.topic_arn = undefined;
        this.state.is_fifo = undefined;
    }

    override checkReadiness(): boolean {
        if (!this.state.topic_arn) return false;
        return this.getTopicAttributes(this.state.topic_arn) !== null;
    }

    checkLiveness(): boolean {
        return this.checkReadiness();
    }

    /** The topic name to create: validated, with .fifo for FIFO topics. */
    private topicName(): string {
        let name = this.definition.topic_name;
        const isFifo = this.definition.fifo_topic === true;
        if (isFifo && !name?.endsWith(".fifo")) {
            name = `${name}.fifo`;
        } else if (!isFifo && name?.endsWith(".fifo")) {
            throw new Error("A topic whose name ends with .fifo must set fifo_topic: true");
        }
        if (!validateTopicName(name)) {
            throw new Error(`Invalid topic name: ${name}. Must be 1-256 characters: letters, digits, hyphens and underscores, and .fifo at the end of a FIFO topic's`);
        }
        return name;
    }

    /** The ARN of the topic named name, if there is one. */
    private findTopic(name: string): string | undefined {
        for (const member of this.listAll("ListTopics", {}, "member")) {
            const arn = xmlValue(member, "TopicArn");
            if (arn && parseTopicArn(arn) === name) return arn;
        }
        return undefined;
    }

    private createTopic(name: string, isFifo: boolean): string {
        const attrs: Record<string, string> = {};
        const d = this.definition;
        if (d.display_name) attrs[TopicAttributes.DISPLAY_NAME] = d.display_name;
        if (isFifo) {
            attrs[TopicAttributes.FIFO_TOPIC] = "true";
            if (d.content_based_deduplication) attrs[TopicAttributes.CONTENT_BASED_DEDUPLICATION] = "true";
        }
        if (d.kms_master_key_id) attrs[TopicAttributes.KMS_MASTER_KEY_ID] = d.kms_master_key_id;
        if (d.policy) attrs[TopicAttributes.POLICY] = d.policy;
        if (d.delivery_policy) attrs[TopicAttributes.DELIVERY_POLICY] = d.delivery_policy;

        const params: Record<string, string> = { Name: name };
        entryParams(params, "Attributes", attrs);
        tagParams(params, { ...flatStrings(d.tags), [OWNER_TAG]: this.path });
        cli.output(`Creating SNS topic: ${name}`);
        const arn = xmlValue(this.send("CreateTopic", params, false), "TopicArn");
        if (!arn) throw new Error("CreateTopic answered without a TopicArn");
        return arn;
    }

    /** The topic's owner tag, if it has one and its tags can be read. */
    private ownerOf(arn: string): string | undefined {
        try {
            return this.listTags(arn)[OWNER_TAG];
        } catch (e) {
            if (snsErrorCode(e) === "AuthorizationError") return undefined;
            throw e;
        }
    }

    /** Sets the attributes the definition gives where the topic's differ. */
    private applyAttributes(arn: string, live: Record<string, string>): void {
        const d = this.definition;
        const want: [string, string | undefined, boolean][] = [
            [TopicAttributes.DISPLAY_NAME, d.display_name, false],
            [TopicAttributes.KMS_MASTER_KEY_ID, d.kms_master_key_id, false],
            [TopicAttributes.POLICY, d.policy, true],
            [TopicAttributes.DELIVERY_POLICY, d.delivery_policy, true],
        ];
        if (live.FifoTopic === "true" && d.content_based_deduplication !== undefined) {
            want.push([TopicAttributes.CONTENT_BASED_DEDUPLICATION, String(d.content_based_deduplication), false]);
        }
        for (const [name, value, isJson] of want) {
            if (value === undefined) continue;
            const have = live[name] ?? "";
            if (isJson ? sameJson(have, value) : have === value) continue;
            this.sendSoonAfterCreate("SetTopicAttributes", { TopicArn: arn, AttributeName: name, AttributeValue: value });
            cli.output(`Set ${name} of SNS topic ${arn}`);
        }
    }

    /** Brings the topic's tags to the definition's, leaving the owner tag alone. */
    private syncTags(arn: string): void {
        const want = flatStrings(this.definition.tags);
        const have = this.listTags(arn);
        const remove = Object.keys(have).filter((k) => k !== OWNER_TAG && !(k in want));
        const set: Record<string, string> = {};
        for (const k of Object.keys(want)) if (have[k] !== want[k]) set[k] = want[k];
        if (remove.length > 0) {
            const params: Record<string, string> = { ResourceArn: arn };
            remove.forEach((k, i) => { params[`TagKeys.member.${i + 1}`] = k; });
            this.send("UntagResource", params, true);
        }
        if (Object.keys(set).length > 0) {
            const params: Record<string, string> = { ResourceArn: arn };
            tagParams(params, set);
            this.send("TagResource", params, true);
        }
    }

    private listTags(arn: string): Record<string, string> {
        const xml = this.send("ListTagsForResource", { ResourceArn: arn }, true);
        const tags: Record<string, string> = {};
        for (const m of xmlBlocks(xml, "member")) {
            const k = xmlValue(m, "Key");
            if (k !== undefined) tags[k] = xmlValue(m, "Value") ?? "";
        }
        return tags;
    }

    /** The topic's attributes, or null when there is no such topic. */
    private getTopicAttributes(arn: string): Record<string, string> | null {
        try {
            return xmlEntries(this.send("GetTopicAttributes", { TopicArn: arn }, true));
        } catch (e) {
            if (isNotFound(e)) return null;
            throw e;
        }
    }

    /** The topic's subscriptions, confirmed or not. */
    private listSubscriptionsByTopic(arn: string): TopicSubscription[] {
        return this.listAll("ListSubscriptionsByTopic", { TopicArn: arn }, "member").map((m) => {
            const subArn = xmlValue(m, "SubscriptionArn") ?? "";
            return {
                arn: subArn,
                protocol: xmlValue(m, "Protocol") ?? "",
                endpoint: xmlValue(m, "Endpoint") ?? "",
                pending: !isSubscriptionArn(subArn),
            };
        });
    }

    private requireArn(): string {
        if (!this.state.topic_arn) throw new Error("Topic not created yet");
        return this.state.topic_arn;
    }

    // Custom Actions

    @action("get-attributes")
    getAttributes(_args?: Args): Record<string, string> {
        const arn = this.requireArn();
        const attributes = this.getTopicAttributes(arn);
        if (attributes === null) throw new Error(`SNS topic ${arn} not found`);
        cli.output(`Topic ARN: ${arn}`);
        cli.output(JSON.stringify(attributes, null, 2));
        return attributes;
    }

    @action("list-subscriptions")
    listSubscriptions(_args?: Args): TopicSubscription[] {
        const arn = this.requireArn();
        const subscriptions = this.listSubscriptionsByTopic(arn);
        cli.output(`Subscriptions of topic ${arn}: ${subscriptions.length}`);
        for (const s of subscriptions) {
            cli.output(`  ${s.protocol} ${s.endpoint} ${s.pending ? "(pending confirmation)" : s.arn}`);
        }
        return subscriptions;
    }

    @action("subscribe")
    subscribe(args?: Args): string {
        const arn = this.requireArn();
        const protocol = args?.protocol as SNSProtocol;
        const endpoint = args?.endpoint;
        if (!protocol || !endpoint) {
            throw new Error("Both 'protocol' and 'endpoint' are required (e.g., protocol=email endpoint=user@example.com)");
        }
        cli.output(`Subscribing ${protocol} ${endpoint}`);
        const xml = this.send("Subscribe", { TopicArn: arn, Protocol: protocol, Endpoint: endpoint, ReturnSubscriptionArn: "true" }, false);
        const subArn = xmlValue(xml, "SubscriptionArn") ?? "";
        cli.output(`Subscription: ${subArn}`);
        if (protocol === "email" || protocol === "email-json" || protocol === "http" || protocol === "https") {
            cli.output(`The subscription is pending until ${endpoint} confirms it.`);
        }
        return subArn;
    }

    @action("unsubscribe")
    unsubscribe(args?: Args): void {
        const subscriptionArn = args?.subscription_arn;
        if (!subscriptionArn) {
            throw new Error("'subscription_arn' is required (use list-subscriptions to find ARN)");
        }
        const done = deleteIfExists(() => { this.send("Unsubscribe", { SubscriptionArn: subscriptionArn }, true); });
        cli.output(done ? `Unsubscribed ${subscriptionArn}` : `${subscriptionArn} is gone already`);
    }

    @action("publish")
    publish(args?: Args): string {
        const arn = this.requireArn();
        const message = args?.message;
        if (!message) {
            throw new Error("'message' is required (e.g., message='Hello World')");
        }
        const params: Record<string, string> = {
            TopicArn: arn,
            Message: message,
            Subject: args?.subject || "SNS Message",
        };
        if (this.state.is_fifo) {
            params.MessageGroupId = args?.message_group_id || "default";
            if (args?.message_deduplication_id) {
                params.MessageDeduplicationId = args.message_deduplication_id;
            } else if (!this.definition.content_based_deduplication) {
                params.MessageDeduplicationId = `${Date.now()}-${Math.floor(Math.random() * 1e9)}`;
            }
        }
        // Not resent after a failure that may have gone through: it would
        // publish the message twice.
        const messageId = xmlValue(this.send("Publish", params, false), "MessageId") ?? "";
        cli.output(`Message published to ${arn}`);
        cli.output(`Message ID: ${messageId}`);
        return messageId;
    }

    @action("add-permission")
    addPermission(args?: Args): void {
        const arn = this.requireArn();
        const label = args?.label;
        const awsAccountId = args?.aws_account_id;
        const actionName = args?.action_name;
        if (!label || !awsAccountId || !actionName) {
            throw new Error("Required: label, aws_account_id, action_name (e.g., label=MyPermission aws_account_id=123456789012 action_name=Publish)");
        }
        this.send("AddPermission", {
            TopicArn: arn,
            Label: label,
            "AWSAccountId.member.1": awsAccountId,
            "ActionName.member.1": actionName,
        }, false);
        cli.output(`Permission ${label} added`);
    }

    @action("remove-permission")
    removePermission(args?: Args): void {
        const arn = this.requireArn();
        const label = args?.label;
        if (!label) {
            throw new Error("'label' is required (permission label to remove)");
        }
        this.send("RemovePermission", { TopicArn: arn, Label: label }, true);
        cli.output(`Permission ${label} removed`);
    }

    // ==================== COST ESTIMATION ====================

    /**
     * The topic's monthly cost: publishes, and deliveries priced by the
     * protocols of its confirmed subscriptions (SNS doesn't report
     * deliveries per protocol, so they are split evenly among them).
     */
    private estimate(rates: SNSRates): {
        published: number;
        delivered: number;
        fromCloudWatch: boolean;
        byProtocol: Record<string, number>;
        publishCost: number;
        deliveryCost: number;
        unpriced: string[];
    } {
        const name = this.state.topic_name ?? this.definition.topic_name;
        const fifo = this.state.is_fifo === true || this.definition.fifo_topic === true;
        let published = this.definition.estimated_monthly_messages ?? 0;
        let delivered = 0;
        let fromCloudWatch = false;
        const subs = this.state.topic_arn
            ? this.listSubscriptionsByTopic(this.state.topic_arn).filter((s) => !s.pending)
            : [];
        if (this.definition.estimated_monthly_messages !== undefined) {
            delivered = published * subs.length;
        } else {
            const p = topicMetric(this.region, name, "NumberOfMessagesPublished");
            const dl = topicMetric(this.region, name, "NumberOfNotificationsDelivered");
            if (p !== undefined && dl !== undefined) {
                published = p;
                delivered = dl;
                fromCloudWatch = true;
            }
        }
        const byProtocol: Record<string, number> = {};
        for (const s of subs) byProtocol[s.protocol] = (byProtocol[s.protocol] ?? 0) + 1;
        const unpriced: string[] = [];
        let deliveryCost = 0;
        for (const [protocol, count] of Object.entries(byProtocol)) {
            const share = subs.length > 0 ? (delivered * count) / subs.length : 0;
            let rate = 0;
            switch (protocol) {
                case "http": case "https": rate = rates.http; break;
                case "email": case "email-json": rate = rates.email; break;
                case "firehose": rate = rates.firehose; break;
                case "application": rate = rates.mobile; break;
                case "sqs": rate = fifo ? rates.fifoDelivery : 0; break;
                case "lambda": rate = 0; break;
                default: unpriced.push(protocol);
            }
            deliveryCost += share * rate;
        }
        const publishCost = published * (fifo ? rates.fifoPublish : rates.publish);
        return { published, delivered, fromCloudWatch, byProtocol, publishCost, deliveryCost, unpriced };
    }

    /**
     * Get detailed cost estimate for the SNS topic
     */
    @action("get-cost-estimate")
    getCostEstimate(_args?: Args): void {
        const fifo = this.state.is_fifo === true || this.definition.fifo_topic === true;
        const rates = fetchSNSRates(this.region);
        const e = this.estimate(rates);
        const total = e.publishCost + e.deliveryCost;
        cli.output(`Cost estimate for SNS topic ${this.state.topic_name ?? this.definition.topic_name} (${fifo ? "FIFO" : "standard"}, ${this.region})`);
        if (this.state.existing) cli.output("The topic was adopted (adopt: true): it is someone else's, and its cost is not counted as this entity's");
        cli.output(`Prices (${rates.source}):`);
        cli.output(`  Publish:              $${((fifo ? rates.fifoPublish : rates.publish) * 1e6).toFixed(2)} per million`);
        cli.output(`  HTTP/HTTPS delivery:  $${(rates.http * 1e5).toFixed(2)} per 100,000`);
        cli.output(`  Email delivery:       $${(rates.email * 1e5).toFixed(2)} per 100,000`);
        cli.output(`  Firehose delivery:    $${(rates.firehose * 1e6).toFixed(2)} per million`);
        cli.output(`  Mobile push delivery: $${(rates.mobile * 1e6).toFixed(2)} per million`);
        cli.output(`  SQS delivery:         ${fifo ? `$${(rates.fifoDelivery * 1e6).toFixed(2)} per million` : "free"}`);
        cli.output(`  Lambda delivery:      free`);
        const source = this.definition.estimated_monthly_messages !== undefined
            ? "estimated_monthly_messages"
            : e.fromCloudWatch ? "CloudWatch, last 30 days" : "CloudWatch unavailable: no usage counted";
        cli.output(`Usage (${source}):`);
        cli.output(`  Messages published:      ${Math.round(e.published)}`);
        cli.output(`  Notifications delivered: ${Math.round(e.delivered)}`);
        const protocols = Object.entries(e.byProtocol).map(([p, n]) => `${p} x${n}`).join(", ");
        cli.output(`  Confirmed subscriptions: ${protocols || "none"}`);
        cli.output(`Cost:`);
        cli.output(`  Publishes:  $${e.publishCost.toFixed(4)}`);
        cli.output(`  Deliveries: $${e.deliveryCost.toFixed(4)}`);
        cli.output(`  Total:      $${total.toFixed(2)} per month`);
        cli.output("Notes: SNS has no fixed cost; free tiers (1M publishes, 100K HTTP and 1K email deliveries a month per account) are not subtracted; payload and filtering charges per GB are not included.");
        if (e.unpriced.length > 0) cli.output(`  Not estimated: ${e.unpriced.join(", ")} deliveries (SMS is priced per destination country).`);
    }

    /**
     * Returns cost information in standardized format for Monk's billing system.
     */
    @action("costs")
    costs(_args?: Args): void {
        let amount = 0;
        let error: string | undefined;
        // An adopted topic is someone else's, and billed to them.
        if (this.state.topic_arn && !this.state.existing) {
            try {
                const e = this.estimate(fetchSNSRates(this.region));
                amount = e.publishCost + e.deliveryCost;
            } catch (err) {
                error = err instanceof Error ? err.message : String(err);
            }
        }
        const month: Record<string, string> = { amount: amount.toFixed(2), currency: "USD" };
        if (error) month.error = error;
        cli.output(JSON.stringify({ type: "aws-sns-topic", costs: { month } }));
    }
}
