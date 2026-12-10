import { retry, isRetryable } from "monkec/resilience";
import aws from "cloud/aws";
import cli from "cli";
import { failure, sesCall } from "./ses-base.ts";

/** Prices of SES sending in one region, in USD. */
export interface SESRates {
    /** Outbound email, per recipient */
    recipient: number;
    /** Attachments, per GB sent */
    attachmentGB: number;
    /** A dedicated IP (standard), per month */
    dedicatedIp: number;
    /** Where the prices came from */
    source: string;
}

/**
 * us-east-1 list prices, as the AWS Price List API gave them in December
 * 2026; used when the API can't be reached or lacks a price.
 */
export const LIST_PRICES: SESRates = {
    recipient: 0.10 / 1000,
    attachmentGB: 0.12,
    dedicatedIp: 24.95,
    source: "us-east-1 list prices",
};

type Rate = "recipient" | "attachmentGB" | "dedicatedIp";

/**
 * Which rate a Price List product of AmazonSES is, if any. Usage types are
 * named with a region prefix (USE1-Recipients), or without one in us-east-1.
 */
function rateOf(attrs: Record<string, string>): Rate | undefined {
    const usage = attrs.usagetype ?? "";
    const op = attrs.operation ?? "";
    if (op === "Send" && /(^|-)Recipients$/.test(usage)) return "recipient";
    if (op === "Send" && /(^|-)AttachmentsSize-Bytes$/.test(usage)) return "attachmentGB";
    if (op === "Lease" && /(^|-)DIP-Hours$/.test(usage)) return "dedicatedIp";
    return undefined;
}

/** The non-zero USD price of a Price List product (tiers may start with a free one). */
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
        throw failure(`Price List API failed: ${e instanceof Error ? e.message : String(e)}`, "transport", 0, "POST", url, "", {});
    }
    if (!resp || !resp.statusCode) throw failure(`Price List API failed: ${resp?.error ?? "no response"}`, "transport", 0, "POST", url, "", {});
    if (resp.statusCode !== 200) throw failure(`Price List API answered ${resp.statusCode}`, "status", resp.statusCode, "POST", url, resp.body ?? "", resp.headers ?? {});
    try {
        return JSON.parse(resp.body);
    } catch (_e) {
        throw failure("Price List API answered with a body that is not JSON", "malformed", resp.statusCode, "POST", url, resp.body ?? "", resp.headers ?? {});
    }
}

/**
 * SES prices in region from the AWS Price List API (GetProducts in
 * us-east-1, filtered by regionCode). Prices the API doesn't give, or all
 * of them when it fails, are the us-east-1 list prices.
 */
export function fetchSESRates(region: string): SESRates {
    const rates: SESRates = { ...LIST_PRICES };
    const found: Rate[] = [];
    try {
        let token: string | undefined;
        for (let page = 0; page < 5; page++) {
            const body: any = {
                ServiceCode: "AmazonSES",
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
                    rates[rate] = price;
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
    rates.source = found.length === 3 ? "AWS Price List API" : "AWS Price List API, the rest us-east-1 list prices";
    return rates;
}

/** What the account sent in the last 24 hours, from GetAccount; undefined if SES can't be asked. */
export function sentLast24Hours(region: string): number | undefined {
    try {
        const account = retry(() => sesCall(region, "GET", "/v2/email/account"), {
            when: (e) => isRetryable(e, "GET"),
            what: "SES GetAccount",
            budgetMs: 15000,
        });
        const n = account?.SendQuota?.SentLast24Hours;
        return typeof n === "number" ? n : undefined;
    } catch (_e) {
        return undefined;
    }
}

/**
 * Prints the cost estimate of sending through an identity or configuration
 * set. SES has no charge per identity or configuration set: what costs is
 * each message sent, and SES counts those per account, not per identity.
 * So the estimate is estimated_monthly_messages at the regional price, and
 * the account's own sending is shown for reference only.
 */
export function printCostEstimate(what: string, region: string, monthlyMessages: number | undefined): void {
    const rates = fetchSESRates(region);
    const messages = monthlyMessages ?? 0;
    const cost = messages * rates.recipient;
    cli.output(`Cost estimate for ${what} (${region})`);
    cli.output(`Prices (${rates.source}):`);
    cli.output(`  Outbound email:  $${(rates.recipient * 1000).toFixed(2)} per 1,000 recipients`);
    cli.output(`  Attachments:     $${rates.attachmentGB.toFixed(2)} per GB`);
    cli.output(`  Dedicated IP:    $${rates.dedicatedIp.toFixed(2)} per month (not managed by this package)`);
    cli.output(`Usage (${monthlyMessages !== undefined ? "estimated_monthly_messages" : "not given: set estimated_monthly_messages"}):`);
    cli.output(`  Messages a month: ${Math.round(messages)} (one recipient each)`);
    const account = sentLast24Hours(region);
    if (account !== undefined) {
        cli.output(`  Whole account, last 24 hours: ${Math.round(account)} messages (for reference; SES doesn't count sending per identity)`);
    }
    cli.output(`Cost:`);
    cli.output(`  Total: $${cost.toFixed(2)} per month`);
    cli.output("Notes: identities and configuration sets cost nothing by themselves; the free tier (3,000 messages a month for 12 months) and attachment charges are not subtracted or added.");
}

/** The cost line for Monk's billing system: estimated_monthly_messages at the regional price. */
export function printCosts(kind: string, region: string, monthlyMessages: number | undefined, exists: boolean): void {
    let amount = 0;
    let error: string | undefined;
    if (exists && monthlyMessages) {
        try {
            const rates = fetchSESRates(region);
            amount = monthlyMessages * rates.recipient;
        } catch (err) {
            error = err instanceof Error ? err.message : String(err);
        }
    }
    const month: Record<string, string> = { amount: amount.toFixed(2), currency: "USD" };
    if (error) month.error = error;
    cli.output(JSON.stringify({ type: kind, costs: { month } }));
}
