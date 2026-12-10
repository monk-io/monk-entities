import { retry, isRetryable } from "monkec/resilience";
import aws from "cloud/aws";
import { failure, listOf, queryCall, textOf } from "./neptune-base.ts";

/**
 * us-east-1 list prices, as the AWS Price List API gave them in December
 * 2026; used when the API can't be reached or lacks a price.
 */
export const LIST_PRICES = {
    /** Instance-hours of the smallest classes, Standard and I/O-Optimized storage */
    instances: {
        "db.t3.medium": { standard: 0.098, ioOptimized: 0.132 },
        "db.t4g.medium": { standard: 0.093, ioOptimized: 0.125 },
    } as Record<string, { standard: number; ioOptimized: number }>,
    /** Neptune Serverless, per NCU-hour */
    serverless: { standard: 0.1608, ioOptimized: 0.217 },
    /** Cluster storage, per GB-month */
    storage: { standard: 0.10, ioOptimized: 0.225 },
    /** I/O requests of Standard storage, per million (I/O-Optimized has none) */
    ioPerMillion: 0.20,
    /** Backup storage beyond the cluster's size, per GB-month */
    backup: 0.021,
};

const LIST_SOURCE = "us-east-1 list prices";

/** The price of an instance class, per instance-hour or (db.serverless) per NCU-hour. */
export interface InstanceRate {
    hourly: number;
    unit: "instance-hour" | "NCU-hour";
    source: string;
}

/** The prices of what a cluster bills itself: storage, I/O and backups. */
export interface ClusterRates {
    storageGBMonth: number;
    ioPerMillion: number;
    backupGBMonth: number;
    source: string;
}

/** The lowest non-zero USD price of a Price List product (tiers may start with a free one). */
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
        throw failure(`Price List API failed: ${e instanceof Error ? e.message : String(e)}`, "transport", 0, url, "", undefined);
    }
    if (!resp || !resp.statusCode) throw failure(`Price List API failed: ${resp?.error ?? "no response"}`, "transport", 0, url, "", undefined);
    if (resp.statusCode !== 200) throw failure(`Price List API answered ${resp.statusCode}`, "status", resp.statusCode, url, resp.body ?? "", undefined, resp.headers);
    try {
        const data = JSON.parse(resp.body);
        if (!Array.isArray(data?.PriceList)) throw new Error("no PriceList");
        return data;
    } catch (_e) {
        throw failure("Price List API answered with a body that is not a price list", "malformed", resp.statusCode, url, resp.body ?? "", undefined, resp.headers);
    }
}

/** The AmazonNeptune products in region matching filters (field -> value). */
function products(region: string, filters: Record<string, string>): any[] {
    const out: any[] = [];
    let token: string | undefined;
    for (let page = 0; page < 5; page++) {
        const body: any = {
            ServiceCode: "AmazonNeptune",
            Filters: [{ Type: "TERM_MATCH", Field: "regionCode", Value: region }]
                .concat(Object.entries(filters).map(([Field, Value]) => ({ Type: "TERM_MATCH", Field, Value }))),
            FormatVersion: "aws_v1",
            MaxResults: 100,
        };
        if (token) body.NextToken = token;
        const data = retry(() => getProducts(body), {
            when: (e) => isRetryable(e, "GET"),
            what: "Price List GetProducts",
            budgetMs: 15000,
        });
        for (const item of data.PriceList) out.push(typeof item === "string" ? JSON.parse(item) : item);
        token = data.NextToken;
        if (!token) break;
    }
    return out;
}

/** Whether a Price List product is for I/O-Optimized storage. */
function isIoOptimized(product: any): boolean {
    const a = product?.product?.attributes ?? {};
    return a.volumeType === "I/O Optimized" || /IOOptimized|IO-Optimized/.test(a.usagetype ?? "");
}

/** The price of the first product that wants matches. */
function priceWhere(list: any[], wants: (p: any) => boolean): number {
    for (const p of list) {
        if (!wants(p)) continue;
        const price = productPrice(p);
        if (price > 0) return price;
    }
    return 0;
}

/**
 * The price of an instance class in region: per instance-hour, or per
 * NCU-hour for db.serverless; ioOptimized for clusters with I/O-Optimized
 * storage (StorageType iopt1). Falls back to us-east-1 list prices.
 */
export function instanceRate(region: string, instanceClass: string, ioOptimized: boolean): InstanceRate {
    const serverless = instanceClass === "db.serverless";
    const unit = serverless ? "NCU-hour" : "instance-hour";
    const fallback = (why: string): InstanceRate => {
        const list = serverless ? LIST_PRICES.serverless : LIST_PRICES.instances[instanceClass];
        if (!list) throw new Error(`No price for Neptune ${instanceClass} in ${region}: ${why}`);
        return { hourly: ioOptimized ? list.ioOptimized : list.standard, unit, source: `${LIST_SOURCE} (${why})` };
    };
    let list: any[];
    try {
        list = products(region, serverless ? { productFamily: "Serverless" } : { instanceType: instanceClass });
    } catch (e) {
        return fallback(`Price List API failed: ${e instanceof Error ? e.message : String(e)}`);
    }
    const hourly = priceWhere(list, (p) =>
        (serverless || p?.product?.productFamily === "Database Instance") && isIoOptimized(p) === ioOptimized);
    if (hourly <= 0) return fallback(`no ${instanceClass} price in the Price List API`);
    return { hourly, unit, source: "AWS Price List API" };
}

/**
 * The prices of cluster storage, I/O and backups in region. Clusters with
 * I/O-Optimized storage pay no I/O. Falls back to us-east-1 list prices.
 */
export function clusterRates(region: string, ioOptimized: boolean): ClusterRates {
    const fallback: ClusterRates = {
        storageGBMonth: ioOptimized ? LIST_PRICES.storage.ioOptimized : LIST_PRICES.storage.standard,
        ioPerMillion: ioOptimized ? 0 : LIST_PRICES.ioPerMillion,
        backupGBMonth: LIST_PRICES.backup,
        source: LIST_SOURCE,
    };
    let storage: any[];
    let io: any[];
    let backup: any[];
    try {
        storage = products(region, { productFamily: "Database Storage" });
        io = ioOptimized ? [] : products(region, { productFamily: "System Operation" });
        backup = products(region, { productFamily: "Storage Snapshot" });
    } catch (e) {
        return { ...fallback, source: `${LIST_SOURCE} (Price List API failed: ${e instanceof Error ? e.message : String(e)})` };
    }
    const rates: ClusterRates = { ...fallback, source: "AWS Price List API" };
    let missing = 0;
    const storagePrice = priceWhere(storage, (p) => isIoOptimized(p) === ioOptimized);
    if (storagePrice > 0) rates.storageGBMonth = storagePrice; else missing++;
    if (!ioOptimized) {
        const perIo = priceWhere(io, (p) => /StorageIOUsage/.test(p?.product?.attributes?.usagetype ?? ""));
        if (perIo > 0) rates.ioPerMillion = perIo * 1_000_000; else missing++;
    }
    const backupPrice = priceWhere(backup, (p) => /BackupUsage/.test(p?.product?.attributes?.usagetype ?? ""));
    if (backupPrice > 0) rates.backupGBMonth = backupPrice; else missing++;
    if (missing > 0) rates.source = "AWS Price List API, the rest us-east-1 list prices";
    return rates;
}

/**
 * A Neptune CloudWatch metric over the last 30 days, as one statistic
 * (Sum or Average) of one 30-day period; undefined if CloudWatch can't be
 * asked or has no data points.
 */
export function neptuneMetric(region: string, metric: string, stat: "Sum" | "Average", dimension: string, value: string): number | undefined {
    const end = new Date();
    const start = new Date(end.getTime() - 30 * 24 * 3600 * 1000);
    try {
        const result = retry(() => queryCall("monitoring", region, "2010-08-01", "GetMetricStatistics", {
            Namespace: "AWS/Neptune",
            MetricName: metric,
            StartTime: start.toISOString(),
            EndTime: end.toISOString(),
            Period: "2592000",
            "Statistics.member.1": stat,
            "Dimensions.member.1.Name": dimension,
            "Dimensions.member.1.Value": value,
        }), { when: (e) => isRetryable(e, "GET"), what: "CloudWatch GetMetricStatistics", budgetMs: 15000 });
        const points = listOf(result, "Datapoints");
        if (points.length === 0) return undefined;
        let total = 0;
        for (const p of points) total += parseFloat(textOf(p, stat) ?? "0") || 0;
        return stat === "Average" ? total / points.length : total;
    } catch (_e) {
        return undefined;
    }
}

/** Hours in a month, as AWS bills them. */
export const HOURS_PER_MONTH = 730;
