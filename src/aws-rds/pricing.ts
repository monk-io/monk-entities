import { retry, isRetryable } from "monkec/resilience";
import aws from "cloud/aws";
import { child, children, isThrottled, num, queryRetried, text } from "./rds-base.ts";

/** Hours in a month, as AWS bills them. */
export const HOURS_PER_MONTH = 730;

/**
 * us-east-1 list prices of RDS storage and backups, as the AWS Price List
 * API gave them in December 2026; used when the API can't be reached or
 * has no price. There is no fallback for instance hours: they depend on the
 * class and engine.
 */
export const LIST_PRICES = {
    /** gp2 and gp3, per GB-month, Single-AZ */
    generalPurposeGB: 0.115,
    /** io1 and io2, per GB-month, Single-AZ */
    provisionedIopsGB: 0.125,
    /** magnetic, per GB-month, Single-AZ */
    magneticGB: 0.10,
    /** provisioned IOPS, per IOPS-month, Single-AZ */
    iops: 0.10,
    /** backup storage beyond the free allowance, per GB-month */
    backupGB: 0.095,
    /** data transfer out to the internet, per GB (first 10 TB) */
    transferOutGB: 0.09,
};

/** Prices of one RDS instance's parts, in USD. */
export interface RDSRates {
    /** Per instance hour; undefined if the Price List API had no price */
    instanceHourly?: number;
    /** Per GB-month of allocated storage */
    storagePerGBMonth: number;
    /** Per provisioned IOPS-month (io1/io2) */
    iopsPerMonth: number;
    /** Per GB-month of billed backup storage */
    backupPerGBMonth: number;
    /** Where each price came from */
    sources: Record<string, string>;
}

/** How the Price List API names an engine: databaseEngine, and for licensed engines the edition and license. */
function engineFilters(engine: string): Record<string, string> {
    const e = engine.toLowerCase().replace(/-cdb$/, "");
    switch (e) {
        case "mysql": return { databaseEngine: "MySQL" };
        case "postgres": return { databaseEngine: "PostgreSQL" };
        case "mariadb": return { databaseEngine: "MariaDB" };
        case "oracle-ee": return { databaseEngine: "Oracle", databaseEdition: "Enterprise", licenseModel: "Bring your own license" };
        case "oracle-se2": return { databaseEngine: "Oracle", databaseEdition: "Standard Two", licenseModel: "License included" };
        case "sqlserver-ex": return { databaseEngine: "SQL Server", databaseEdition: "Express", licenseModel: "License included" };
        case "sqlserver-web": return { databaseEngine: "SQL Server", databaseEdition: "Web", licenseModel: "License included" };
        case "sqlserver-se": return { databaseEngine: "SQL Server", databaseEdition: "Standard", licenseModel: "License included" };
        case "sqlserver-ee": return { databaseEngine: "SQL Server", databaseEdition: "Enterprise", licenseModel: "License included" };
    }
    return { databaseEngine: engine };
}

/** How the Price List API names a storage type. */
export function volumeType(storageType: string): string {
    switch (storageType) {
        case "gp3": return "General Purpose-GP3";
        case "io1": return "Provisioned IOPS";
        case "io2": return "Provisioned IOPS-IO2";
        case "standard": return "Magnetic";
    }
    return "General Purpose";
}

function failure(message: string, kind: string, status: number, body: string): any {
    const err: any = new Error(message);
    err.kind = kind;
    err.status = status;
    err.method = "POST";
    err.url = "https://api.pricing.us-east-1.amazonaws.com/";
    err.body = body;
    err.headers = {};
    return err;
}

/** The products of AmazonRDS matching all filters (GetProducts; one page). */
export function priceListProducts(filters: Record<string, string>): any[] {
    const body = JSON.stringify({
        ServiceCode: "AmazonRDS",
        Filters: Object.entries(filters).map(([Field, Value]) => ({ Type: "TERM_MATCH", Field, Value })),
        MaxResults: 100,
    });
    const call = () => {
        let resp: any;
        try {
            resp = aws.post("https://api.pricing.us-east-1.amazonaws.com/", {
                service: "pricing",
                region: "us-east-1",
                headers: { "Content-Type": "application/x-amz-json-1.1", "X-Amz-Target": "AWSPriceListService.GetProducts" },
                body,
                timeout: 30,
            });
        } catch (e) {
            throw failure(`Price List GetProducts failed: ${e instanceof Error ? e.message : String(e)}`, "transport", 0, "");
        }
        if (!resp || !resp.statusCode) throw failure("Price List GetProducts failed: no response", "transport", 0, "");
        if (resp.statusCode >= 300) {
            const e = failure(`Price List GetProducts failed: ${resp.statusCode}`, "status", resp.statusCode, resp.body ?? "");
            try {
                const t = JSON.parse(resp.body ?? "{}").__type;
                if (typeof t === "string") e.code = t.split("#").pop();
            } catch (_e) {
                // not JSON
            }
            throw e;
        }
        let data: any;
        try {
            data = JSON.parse(resp.body ?? "");
        } catch (_e) {
            throw failure("Price List GetProducts answered with something that is not JSON", "malformed", resp.statusCode, resp.body ?? "");
        }
        if (!data || !Array.isArray(data.PriceList)) {
            throw failure("Price List GetProducts answered without a PriceList", "malformed", resp.statusCode, resp.body ?? "");
        }
        return data.PriceList.map((p: any) => (typeof p === "string" ? JSON.parse(p) : p));
    };
    return retry(call, { when: (e) => isThrottled(e) || isRetryable(e, "GET"), what: "Price List GetProducts", budgetMs: 30000 });
}

/** The on-demand USD price of a product: its first non-zero price dimension. */
export function productPrice(product: any): number {
    for (const term of Object.values(product?.terms?.OnDemand ?? {}) as any[]) {
        for (const dim of Object.values(term?.priceDimensions ?? {}) as any[]) {
            const p = parseFloat(dim?.pricePerUnit?.USD ?? "0");
            if (p > 0) return p;
        }
    }
    return 0;
}

/** The price of the first product whose usage type contains usage (and not skip). */
function pick(products: any[], usage: string, skip?: string): number {
    for (const p of products) {
        const u: string = p?.product?.attributes?.usagetype ?? "";
        if (u.indexOf(usage) < 0 || (skip && u.indexOf(skip) >= 0)) continue;
        const price = productPrice(p);
        if (price > 0) return price;
    }
    return 0;
}

/**
 * The prices of an instance's parts in region, from the AWS Price List API.
 * Storage, IOPS and backup prices it can't get are the us-east-1 list
 * prices (doubled for Multi-AZ storage); an instance price it can't get is
 * left undefined.
 */
export function fetchRDSRates(region: string, engine: string, instanceClass: string, storageType: string, multiAZ: boolean): RDSRates {
    const deployment = multiAZ ? "Multi-AZ" : "Single-AZ";
    const ef = engineFilters(engine);
    const sources: Record<string, string> = {};
    const rates: RDSRates = { storagePerGBMonth: 0, iopsPerMonth: 0, backupPerGBMonth: 0, sources };
    const az = multiAZ ? 2 : 1;

    try {
        const products = priceListProducts({ regionCode: region, instanceType: instanceClass, deploymentOption: deployment, ...ef });
        const price = pick(products, multiAZ ? "Multi-AZUsage" : "InstanceUsage") || pick(products, "Usage", "UnusedBox");
        if (price > 0) {
            rates.instanceHourly = price;
            sources.instance = "AWS Price List API";
        } else {
            sources.instance = `no price for ${instanceClass} ${ef.databaseEngine} ${deployment} in ${region}`;
        }
    } catch (e) {
        sources.instance = `AWS Price List API failed: ${(e as Error).message}`;
    }

    const vt = volumeType(storageType);
    try {
        const products = priceListProducts({ regionCode: region, productFamily: "Database Storage", volumeType: vt, deploymentOption: deployment, databaseEngine: ef.databaseEngine });
        const price = pick(products, "Storage");
        if (price > 0) {
            rates.storagePerGBMonth = price;
            sources.storage = "AWS Price List API";
        }
    } catch (_e) {
        // the list price below
    }
    if (rates.storagePerGBMonth === 0) {
        const list = vt.startsWith("Provisioned") ? LIST_PRICES.provisionedIopsGB : vt === "Magnetic" ? LIST_PRICES.magneticGB : LIST_PRICES.generalPurposeGB;
        rates.storagePerGBMonth = list * az;
        sources.storage = "us-east-1 list price";
    }

    if (storageType === "io1" || storageType === "io2") {
        try {
            const products = priceListProducts({ regionCode: region, productFamily: "Provisioned IOPS", deploymentOption: deployment, databaseEngine: ef.databaseEngine });
            const price = storageType === "io2" ? pick(products, "IO2") : pick(products, "PIOPS", "IO2");
            if (price > 0) {
                rates.iopsPerMonth = price;
                sources.iops = "AWS Price List API";
            }
        } catch (_e) {
            // the list price below
        }
        if (rates.iopsPerMonth === 0) {
            rates.iopsPerMonth = LIST_PRICES.iops * az;
            sources.iops = "us-east-1 list price";
        }
    }
    return rates;
}

/** The price of backup storage per GB-month in region, for engine. */
export function fetchBackupRate(region: string, engine: string): { rate: number; source: string } {
    try {
        const products = priceListProducts({ regionCode: region, productFamily: "Storage Snapshot", databaseEngine: engineFilters(engine).databaseEngine });
        const price = pick(products, "RDS:ChargedBackupUsage");
        if (price > 0) return { rate: price, source: "AWS Price List API" };
    } catch (_e) {
        // the list price below
    }
    return { rate: LIST_PRICES.backupGB, source: "us-east-1 list price" };
}

/**
 * The average of an AWS/RDS CloudWatch metric of an instance over the last
 * 30 days; undefined if CloudWatch has none or can't be asked. Sent as a
 * POST, so the request names the metric in its body, not its URL.
 */
export function cloudWatchAverage(region: string, dbInstanceIdentifier: string, metric: string): number | undefined {
    const end = new Date();
    const start = new Date(end.getTime() - 30 * 24 * 3600 * 1000);
    try {
        const r = queryRetried(`https://monitoring.${region}.amazonaws.com/`, "monitoring", region, "2010-08-01", "GetMetricStatistics", {
            Namespace: "AWS/RDS",
            MetricName: metric,
            "Dimensions.member.1.Name": "DBInstanceIdentifier",
            "Dimensions.member.1.Value": dbInstanceIdentifier,
            StartTime: start.toISOString(),
            EndTime: end.toISOString(),
            Period: 2592000,
            "Statistics.member.1": "Average",
        }, true);
        const points = children(child(child(r, "GetMetricStatisticsResult"), "Datapoints"), "member");
        if (points.length === 0) return undefined;
        return num(text(points[0], "Average"));
    } catch (_e) {
        return undefined;
    }
}
