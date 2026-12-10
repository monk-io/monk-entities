import { queryCall, xmlBlocks, failure } from "./sns-base.ts";
import { retry, isRetryable } from "monkec/resilience";
import aws from "cloud/aws";

/** Prices of SNS usage in one region, in USD per request or notification. */
export interface SNSRates {
    /** Standard topic publish (and other API) requests, per request */
    publish: number;
    /** FIFO topic publish requests, per request */
    fifoPublish: number;
    /** HTTP/HTTPS deliveries, per notification */
    http: number;
    /** Email and email-json deliveries, per notification */
    email: number;
    /** Kinesis Data Firehose deliveries, per message */
    firehose: number;
    /** Mobile push (application) deliveries, per notification */
    mobile: number;
    /** FIFO topic deliveries (to SQS), per message */
    fifoDelivery: number;
    /** Where the prices came from */
    source: string;
}

/**
 * us-east-1 list prices, as the AWS Price List API gave them in December
 * 2026; used when the API can't be reached or lacks a price. SQS and Lambda
 * deliveries are free; SMS is priced per destination country and not
 * estimated.
 */
export const LIST_PRICES: SNSRates = {
    publish: 0.50 / 1_000_000,
    fifoPublish: 0.30 / 1_000_000,
    http: 0.06 / 100_000,
    email: 2.00 / 100_000,
    firehose: 0.19 / 1_000_000,
    mobile: 0.50 / 1_000_000,
    fifoDelivery: 0.01 / 1_000_000,
    source: "us-east-1 list prices",
};

/** The non-zero USD price of a Price List product (tiers start with a free one). */
function productPrice(product: any): number {
    let price = 0;
    for (const term of Object.values(product?.terms?.OnDemand ?? {}) as any[]) {
        for (const dim of Object.values(term?.priceDimensions ?? {}) as any[]) {
            const p = parseFloat(dim?.pricePerUnit?.USD ?? "0");
            if (p > 0 && (price === 0 || p < price)) price = p;
        }
    }
    return price;
}

/** Which rate a Price List product of AmazonSNS is, if any. */
type Rate = "publish" | "fifoPublish" | "http" | "email" | "firehose" | "mobile" | "fifoDelivery";

function rateOf(attrs: Record<string, string>): Rate | undefined {
    switch (attrs.group) {
        case "SNS-Requests-Tier1": return "publish";
        case "SNS-FIFO-Requests": return "fifoPublish";
        case "SNS-FIFO-Subscription-Messages": return "fifoDelivery";
    }
    switch (attrs.endpointType) {
        case "HTTP": return "http";
        case "SMTP": return "email";
        case "Amazon Kinesis Data Firehose": return "firehose";
        case "Google Cloud Messaging for Android (GCM)": return "mobile";
    }
    return undefined;
}

/**
 * SNS prices in region from the AWS Price List API (GetProducts in
 * us-east-1, filtered by regionCode). Prices the API doesn't give, or all
 * of them when it fails, are the us-east-1 list prices.
 */
export function fetchSNSRates(region: string): SNSRates {
    const rates: SNSRates = { ...LIST_PRICES };
    const found: Rate[] = [];
    try {
        let token: string | undefined;
        for (let page = 0; page < 5; page++) {
            const body: any = {
                ServiceCode: "AmazonSNS",
                Filters: [{ Type: "TERM_MATCH", Field: "regionCode", Value: region }],
                FormatVersion: "aws_v1",
                MaxResults: 100,
            };
            if (token) body.NextToken = token;
            const data = retry(() => getProducts(body), {
                when: (e) => isRetryable(e, "GET"),
                what: "Price List GetProducts",
                budgetMs: 15000,
            });
            for (const item of data.PriceList ?? []) {
                const product = typeof item === "string" ? JSON.parse(item) : item;
                const rate = rateOf(product?.product?.attributes ?? {});
                const price = productPrice(product);
                if (rate && price > 0 && found.indexOf(rate) < 0) {
                    (rates as any)[rate] = price;
                    found.push(rate);
                }
            }
            token = data.NextToken;
            if (!token) break;
        }
    } catch (e) {
        return { ...LIST_PRICES, source: `${LIST_PRICES.source} (Price List API failed: ${e instanceof Error ? e.message : String(e)})` };
    }
    if (found.length === 0) return { ...LIST_PRICES, source: `${LIST_PRICES.source} (no ${region} prices in the Price List API)` };
    rates.source = found.length === 7 ? "AWS Price List API" : "AWS Price List API, the rest us-east-1 list prices";
    return rates;
}

/** One GetProducts call: a read, so safe to send again. */
function getProducts(body: unknown): any {
    const url = "https://api.pricing.us-east-1.amazonaws.com/";
    let resp: any;
    try {
        resp = aws.post(url, {
            service: "pricing",
            region: "us-east-1",
            headers: {
                "Content-Type": "application/x-amz-json-1.1",
                "X-Amz-Target": "AWSPriceListService.GetProducts",
            },
            body: JSON.stringify(body),
            timeout: 30,
        });
    } catch (e) {
        throw failure(`Price List API failed: ${e instanceof Error ? e.message : String(e)}`, "transport", 0, url, "", undefined);
    }
    if (!resp || !resp.statusCode) throw failure(`Price List API failed: ${resp?.error ?? "no response"}`, "transport", 0, url, "", undefined);
    if (resp.statusCode !== 200) throw failure(`Price List API answered ${resp.statusCode}`, "status", resp.statusCode, url, resp.body ?? "", undefined, resp.headers);
    try {
        return JSON.parse(resp.body);
    } catch (_e) {
        throw failure("Price List API answered with a body that is not JSON", "malformed", resp.statusCode, url, resp.body ?? "", undefined, resp.headers);
    }
}

/**
 * The sum of a topic's CloudWatch metric over the last 30 days; undefined
 * if CloudWatch can't be asked.
 */
export function topicMetric(region: string, topicName: string, metric: string): number | undefined {
    const end = new Date();
    const start = new Date(end.getTime() - 30 * 24 * 3600 * 1000);
    try {
        const xml = retry(() => queryCall(`https://monitoring.${region}.amazonaws.com/`, "monitoring", region, "2010-08-01", "GetMetricStatistics", {
            Namespace: "AWS/SNS",
            MetricName: metric,
            StartTime: start.toISOString(),
            EndTime: end.toISOString(),
            Period: "2592000",
            "Statistics.member.1": "Sum",
            "Dimensions.member.1.Name": "TopicName",
            "Dimensions.member.1.Value": topicName,
        }), { when: (e) => isRetryable(e, "GET"), what: "CloudWatch GetMetricStatistics", budgetMs: 15000 });
        let sum = 0;
        for (const s of xmlBlocks(xml, "Sum")) sum += parseFloat(s) || 0;
        return sum;
    } catch (_e) {
        return undefined;
    }
}
