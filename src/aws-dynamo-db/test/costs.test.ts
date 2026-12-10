// Cost actions against Price List and CloudWatch answers shaped as AWS
// gives them: on-demand and provisioned prices come in the same product
// group, and standard storage with IA and PITR storage, each with a free
// tier priced at 0.
import { test, expect, json, text, Test } from "monk/test";
import { DynamoDBTable, DynamoDBTableDefinition } from "../table.ts";
import { dynamodb } from "./fake-dynamodb.ts";

const TABLE: DynamoDBTableDefinition = {
    region: "us-east-1",
    table_name: "orders",
    attribute_definitions: [{ AttributeName: "id", AttributeType: "S" }],
    key_schema: [{ AttributeName: "id", KeyType: "HASH" }],
};

function product(usagetype: string, ...tiers: string[]): string {
    const priceDimensions: Record<string, unknown> = {};
    tiers.forEach((usd, i) => {
        priceDimensions[`D${i}`] = { unit: usagetype, pricePerUnit: { USD: usd }, beginRange: String(i * 25) };
    });
    return JSON.stringify({
        product: { attributes: { usagetype } },
        terms: { OnDemand: { T: { priceDimensions } } },
    });
}

/** What the Price List API has for us-east-1, by the filter value asked for. */
const PRODUCTS: Record<string, string[]> = {
    "DDB-ReadUnits": [
        product("ReadCapacityUnit-Hrs", "0.0000000000", "0.0001300000"),
        product("ReadRequestUnits", "0.0000001250"),
    ],
    "DDB-WriteUnits": [
        product("WriteRequestUnits", "0.0000006250"),
        product("WriteCapacityUnit-Hrs", "0.0000000000", "0.0006500000"),
    ],
    "Database Storage": [
        product("IA-TimedStorage-ByteHrs", "0.1000000000"),
        product("TimedStorage-ByteHrs", "0.0000000000", "0.2500000000"),
        product("USE1-TimedPITRStorage-ByteHrs", "0.2000000000"),
    ],
};

function pricing(t: Test) {
    t.provider("aws", { Access: "AKIAEXAMPLE", Secret: "secret" });
    t.http.handle("POST https://api.pricing.us-east-1.amazonaws.com/", (req) => {
        const body = JSON.parse(String(req.body));
        const wanted = body.Filters.find((f: any) => f.Field === "group" || f.Field === "productFamily").Value;
        return json(200, { FormatVersion: "aws_v1", PriceList: PRODUCTS[wanted] ?? [] });
    });
    // 8M read and 1.6M write request units in the last 30 days.
    t.http.handle("GET https://monitoring.us-east-1.amazonaws.com/", (req) => {
        const sum = String(req.url).includes("ConsumedReadCapacityUnits") ? "8000000.0" : "1600000.0";
        return text(200, `<GetMetricStatisticsResponse><GetMetricStatisticsResult><Datapoints><member><Sum>${sum}</Sum></member></Datapoints></GetMetricStatisticsResult></GetMetricStatisticsResponse>`);
    });
}

test("an on-demand table is priced per request unit, not per capacity-hour", (t) => {
    pricing(t);
    t.use(dynamodb);
    const tbl = t.entity(DynamoDBTable, TABLE);
    tbl.create();
    tbl.waitReady();

    tbl.do("costs");
    // $0.125 per million reads * 8M + $0.625 per million writes * 1.6M.
    expect(JSON.parse(tbl.output[tbl.output.length - 1]).costs.month.amount).toBe("2.00");

    tbl.do("get-cost-estimate");
    const out = tbl.output.join("\n");
    expect(out).toContain("Rate: $0.250/GB/month");
    expect(out).toContain("Read Cost: $1.0000");
    expect(out).toContain("Write Cost: $1.0000");
    expect(out).toContain("ESTIMATED MONTHLY COST: $2.00");
});
