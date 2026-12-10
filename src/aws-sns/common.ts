/**
 * Whether name is a valid SNS topic name: 1-256 ASCII letters, digits,
 * hyphens and underscores, with an optional .fifo suffix for FIFO topics.
 */
export function validateTopicName(name: string): boolean {
    if (!name || name.length < 1 || name.length > 256) {
        return false;
    }
    return /^[a-zA-Z0-9_-]+(\.fifo)?$/.test(name);
}

/**
 * Validate SNS topic display name
 * Display names must be at most 100 characters long
 */
export function validateDisplayName(name: string): boolean {
    return name.length <= 100;
}

/**
 * The topic name of a topic ARN (arn:aws:sns:region:account-id:topic-name).
 */
export function parseTopicArn(arn: string): string | undefined {
    const parts = arn.split(":");
    return parts.length >= 6 ? parts[5] : undefined;
}

/**
 * Whether a subscription ARN as SNS reports it is a real ARN, not the
 * "PendingConfirmation" / "pending confirmation" placeholder SNS gives for a
 * subscription that is not confirmed yet.
 */
export function isSubscriptionArn(arn: string | undefined): boolean {
    return typeof arn === "string" && arn.startsWith("arn:");
}

/**
 * SNS subscription protocol types
 */
export type SNSProtocol = "http" | "https" | "email" | "email-json" | "sms" | "sqs" | "application" | "lambda" | "firehose";

/**
 * SNS topic attribute names
 */
export const TopicAttributes = {
    POLICY: "Policy",
    DISPLAY_NAME: "DisplayName",
    DELIVERY_POLICY: "DeliveryPolicy",
    KMS_MASTER_KEY_ID: "KmsMasterKeyId",
    FIFO_TOPIC: "FifoTopic",
    CONTENT_BASED_DEDUPLICATION: "ContentBasedDeduplication",
    SIGNATURE_VERSION: "SignatureVersion"
} as const;

/**
 * SNS message attribute data types
 */
export type MessageAttributeDataType = "String" | "Number" | "Binary" | "String.Array" | "Number.Array" | "Binary.Array";
