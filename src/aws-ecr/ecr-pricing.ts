import { retry, isRetryable } from "monkec/resilience";
import aws from "cloud/aws";
import { failure } from "./ecr-base.ts";

/**
 * Price of ECR private repository storage per GB-month, in USD, in
 * us-east-1 and most regions, as the AWS Price List API gave it on
 * 2026-12-10. Used when the API can't be reached or has no price.
 */
export const FALLBACK_STORAGE_PRICE = 0.10;
export const FALLBACK_PRICE_DATE = "2026-12-10";

/** The storage price of a region, and where it came from. */
export interface StoragePrice {
    /** USD per GB-month */
    perGBMonth: number;
    /** Where the price came from */
    source: string;
}

/** The non-zero USD price of a Price List product. */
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
        throw failure(`Price List API failed: ${e instanceof Error ? e.message : String(e)}`, "transport", 0, url, "", {});
    }
    if (!resp || !resp.statusCode) throw failure(`Price List API failed: ${resp?.error ?? "no response"}`, "transport", 0, url, "", {});
    if (resp.statusCode !== 200) throw failure(`Price List API answered ${resp.statusCode}`, "status", resp.statusCode, url, resp.body ?? "", resp.headers ?? {});
    try {
        return JSON.parse(resp.body);
    } catch (_e) {
        throw failure("Price List API answered with a body that is not JSON", "malformed", resp.statusCode, url, resp.body ?? "", resp.headers ?? {});
    }
}

/**
 * The price of ECR storage (usage type <prefix>-TimedStorage-ByteHrs, or
 * TimedStorage-ByteHrs in us-east-1) in region, from the AWS Price List API;
 * the built-in price when the API fails or has none.
 */
export function storagePrice(region: string): StoragePrice {
    const fallback = `built-in price of ${FALLBACK_PRICE_DATE}`;
    try {
        const data = retry(() => getProducts({
            ServiceCode: "AmazonECR",
            Filters: [{ Type: "TERM_MATCH", Field: "regionCode", Value: region }],
            FormatVersion: "aws_v1",
            MaxResults: 100,
        }), {
            when: (e) => isRetryable(e, "GET"),
            what: "Price List GetProducts",
            budgetMs: 15000,
        });
        for (const item of data?.PriceList ?? []) {
            const product = typeof item === "string" ? JSON.parse(item) : item;
            const usage = product?.product?.attributes?.usagetype ?? "";
            if (!/(^|-)TimedStorage-ByteHrs$/.test(usage)) continue;
            const price = productPrice(product);
            if (price > 0) return { perGBMonth: price, source: "AWS Price List API" };
        }
        return { perGBMonth: FALLBACK_STORAGE_PRICE, source: `${fallback} (no ${region} price in the Price List API)` };
    } catch (e) {
        return { perGBMonth: FALLBACK_STORAGE_PRICE, source: `${fallback} (Price List API failed: ${e instanceof Error ? e.message : String(e)})` };
    }
}
