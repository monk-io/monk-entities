// A fake AWS Price List API answering GetProducts for AmazonCognito in
// us-east-1, with the bands of the public price list (read 2026-12-10).
import { fakeApi, json, Request } from "monk/test";

export const PRICING = "https://api.pricing.us-east-1.amazonaws.com";

type Band = string[]; // beginRange, endRange, USD

const BANDS: Record<string, Band[]> = {
    CognitoLiteOperation: [["0", "90000", "0.0055"], ["90000", "990000", "0.0046"], ["990000", "9990000", "0.00325"], ["9990000", "Inf", "0.0025"]],
    CognitoUserPoolsOperation: [["0", "50000", "0.0055"], ["50000", "950000", "0.0046"], ["950000", "9950000", "0.00325"], ["9950000", "Inf", "0.0025"]],
    CognitoEssentialsOperation: [["0", "Inf", "0.015"]],
    CognitoPlusOperation: [["0", "Inf", "0.02"]],
    CognitoEnterpriseOperation: [["0", "Inf", "0.015"]],
    CognitoASFOperation: [["0", "50000", "0.05"], ["50000", "100000", "0.035"], ["100000", "1000000", "0.02"], ["1000000", "10000000", "0.015"], ["10000000", "Inf", "0.01"]],
    "CognitoUserPoolsM2MTokenOp/Full": [["0", "250000", "0.00225"], ["250000", "5000000", "0.0015"], ["5000000", "Inf", "0.001125"]],
    "CognitoUserPoolsM2MTokenOp/Free": [["0", "Inf", "0"]],
};

export const pricing = fakeApi(PRICING, () => {
    const state = { requests: [] as string[] };
    return {
        state,
        routes: {
            "POST /": (req: Request) => {
                const b = req.json();
                const f: Record<string, string> = {};
                for (const x of b.Filters ?? []) f[x.Field] = x.Value;
                state.requests.push(f.operation);
                if (b.ServiceCode !== "AmazonCognito" || f.regionCode !== "us-east-1") return json(200, { PriceList: [], FormatVersion: "aws_v1" });
                const bands = BANDS[f.duration ? `${f.operation}/${f.duration}` : f.operation] ?? [];
                const dims: Record<string, unknown> = {};
                bands.forEach(([begin, end, usd], i) => {
                    dims[`SKU.TERM.${i}`] = { beginRange: begin, endRange: end, unit: "CognitoUserPoolsMAU", pricePerUnit: { USD: usd } };
                });
                const item = {
                    product: { attributes: { servicecode: "AmazonCognito", regionCode: "us-east-1", operation: f.operation } },
                    terms: { OnDemand: { "SKU.TERM": { priceDimensions: dims } } },
                };
                return json(200, { PriceList: bands.length ? [JSON.stringify(item)] : [], FormatVersion: "aws_v1" });
            },
        },
    };
});
