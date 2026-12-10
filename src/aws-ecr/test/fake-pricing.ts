// A fake AWS Price List API answering GetProducts for AmazonECR in the
// regions given, as the real one did on 2026-12-10 for us-east-1 (whose
// usage types have no region prefix) and eu-west-1 (prefix EU-).
import { fakeApi, json, Request } from "monk/test";

export const PRICING = "https://api.pricing.us-east-1.amazonaws.com";

const PREFIX: Record<string, string> = { "us-east-1": "", "eu-west-1": "EU-" };

function product(region: string, usagetype: string, unit: string, usd: string): string {
    return JSON.stringify({
        product: { productFamily: "EC2 Container Registry", attributes: { servicecode: "AmazonECR", regionCode: region, usagetype } },
        terms: { OnDemand: { "SKU.TERM": { priceDimensions: { "SKU.TERM.DIM": { unit, pricePerUnit: { USD: usd } } } } } },
    });
}

export const pricing = fakeApi(PRICING, () => {
    const state = { requests: [] as string[], storagePrice: "0.1000000000" };
    return {
        state,
        routes: {
            "POST /": (req: Request) => {
                const b = req.json();
                let region = "";
                for (const f of b.Filters ?? []) if (f.Field === "regionCode") region = f.Value;
                state.requests.push(`${b.ServiceCode} ${region}`);
                if (b.ServiceCode !== "AmazonECR" || !(region in PREFIX)) return json(200, { PriceList: [], FormatVersion: "aws_v1" });
                const p = PREFIX[region];
                const items = [
                    product(region, `USE1-AsyncActions-ImageSigning`.replace("USE1-", p || "USE1-"), "Count", "0.0200000000"),
                    product(region, `${p}TimedStorage-Archive-ByteHrs`, "GB-Mo", "0.0400000000"),
                    product(region, `${p}TimedStorage-ByteHrs`, "GB-Mo", state.storagePrice),
                ];
                return json(200, { PriceList: items, FormatVersion: "aws_v1" });
            },
        },
    };
});
