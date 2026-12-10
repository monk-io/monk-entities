// Fakes of the other AWS APIs the aws-sqs cost actions read: the AWS Price
// List API (GetProducts for AWSQueueService, with the us-east-1 bands of the
// public price list, read 2026-12-10) and CloudWatch GetMetricStatistics for
// AWS/SQS metrics.
import { fakeApi, json, text, Request } from "monk/test";

export const PRICING = "https://api.pricing.us-east-1.amazonaws.com";
export const CLOUDWATCH = "https://monitoring.us-east-1.amazonaws.com";

type Band = string[]; // beginRange, endRange, USD per request

const BANDS: Record<string, Band[]> = {
    "Standard": [["0", "100000000000", "0.0000004000"], ["100000000000", "200000000000", "0.0000003000"], ["200000000000", "Inf", "0.0000002400"]],
    "FIFO (first-in, first-out)": [["0", "100000000000", "0.0000005000"], ["100000000000", "200000000000", "0.0000004000"], ["200000000000", "Inf", "0.0000003500"]],
};

export const pricing = fakeApi(PRICING, () => {
    const state = { requests: [] as Record<string, string>[] };
    return {
        state,
        routes: {
            "POST /": (req: Request) => {
                const b = req.json();
                const f: Record<string, string> = {};
                for (const x of b.Filters ?? []) f[x.Field] = x.Value;
                state.requests.push(f);
                const bands = b.ServiceCode === "AWSQueueService" && f.regionCode === "us-east-1" ? BANDS[f.queueType] ?? [] : [] as Band[];
                // One product per band, highest band first, as the real API answered.
                const items = bands.slice().reverse().map(([begin, end, usd]: Band, i: number) => JSON.stringify({
                    product: { attributes: { servicecode: "AWSQueueService", regionCode: f.regionCode, queueType: f.queueType } },
                    terms: { OnDemand: { [`SKU${i}.TERM`]: { priceDimensions: { [`SKU${i}.TERM.DIM`]: { beginRange: begin, endRange: end, unit: "Requests", pricePerUnit: { USD: usd } } } } } },
                }));
                return json(200, { PriceList: items, FormatVersion: "aws_v1" });
            },
        },
    };
});

/** The form body of a Query API request. */
function form(req: Request): Record<string, string> {
    const out: Record<string, string> = {};
    for (const pair of (req.body ?? "").split("&")) {
        if (!pair) continue;
        const at = pair.indexOf("=");
        const k = decodeURIComponent((at < 0 ? pair : pair.slice(0, at)).replace(/\+/g, " "));
        out[k] = at < 0 ? "" : decodeURIComponent(pair.slice(at + 1).replace(/\+/g, " "));
    }
    return out;
}

export const cloudwatch = fakeApi(CLOUDWATCH, () => {
    const state = { sums: {} as Record<string, number>, queues: [] as string[] };
    return {
        state,
        routes: {
            "POST /": (req: Request) => {
                const q = form(req);
                if (q.Action !== "GetMetricStatistics" || q.Namespace !== "AWS/SQS") {
                    return text(400, "<ErrorResponse><Error><Code>InvalidAction</Code></Error></ErrorResponse>");
                }
                state.queues.push(q["Dimensions.member.1.Value"]);
                const sum = state.sums[q.MetricName];
                const points = sum === undefined ? "" : `<member><Timestamp>2026-11-10T00:00:00Z</Timestamp><Sum>${sum}</Sum><Unit>Count</Unit></member>`;
                return text(200, `<GetMetricStatisticsResponse xmlns="http://monitoring.amazonaws.com/doc/2010-08-01/"><GetMetricStatisticsResult><Datapoints>${points}</Datapoints><Label>${q.MetricName}</Label></GetMetricStatisticsResult></GetMetricStatisticsResponse>`);
            },
        },
    };
});
