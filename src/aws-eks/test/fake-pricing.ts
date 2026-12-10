// A fake AWS Price List API answering GetProducts for what the aws-eks
// entities price in us-east-1: the EKS control plane and extended support,
// EC2 instances and gp3 volumes, at the public prices of 2026-12-10.
import { fakeApi, json, Request } from "monk/test";

export const PRICING = "https://api.pricing.us-east-1.amazonaws.com";

interface Product {
    service: string;
    attributes: Record<string, string>;
    unit: string;
    usd: string;
}

const PRODUCTS: Product[] = [
    { service: "AmazonEKS", attributes: { regionCode: "us-east-1", locationType: "AWS Region", operation: "CreateOperation", usagetype: "USE1-AmazonEKS-Hours:perCluster" }, unit: "Hours", usd: "0.1000000000" },
    { service: "AmazonEKS", attributes: { regionCode: "us-east-1", locationType: "AWS Outposts", operation: "CreateOperation", usagetype: "USE1-AmazonEKS-Local-Outposts-Hours:perCluster" }, unit: "hours", usd: "0.1000000000" },
    { service: "AmazonEKS", attributes: { regionCode: "us-east-1", locationType: "AWS Region", operation: "ExtendedSupport", usagetype: "USE1-AmazonEKS-Hours:extendedSupport" }, unit: "hours", usd: "0.5000000000" },
    ...[["t3.small", "0.0208"], ["t3.large", "0.0832"], ["t4g.small", "0.0168"]].map(([type, usd]) => ({
        service: "AmazonEC2",
        attributes: { regionCode: "us-east-1", instanceType: type, operatingSystem: "Linux", tenancy: "Shared", preInstalledSw: "NA", capacitystatus: "Used", usagetype: `BoxUsage:${type}` },
        unit: "Hrs",
        usd: `${usd}000000`,
    })),
    { service: "AmazonEC2", attributes: { regionCode: "us-east-1", productFamily: "Storage", volumeApiName: "gp3", usagetype: "EBS:VolumeUsage.MULTI_AZ_1.gp3" }, unit: "GB-Mo", usd: "0.1600000000" },
    { service: "AmazonEC2", attributes: { regionCode: "us-east-1", productFamily: "Storage", volumeApiName: "gp3", usagetype: "EBS:VolumeUsage.gp3" }, unit: "GB-Mo", usd: "0.0800000000" },
];

export const pricing = fakeApi(PRICING, () => {
    const state = { requests: [] as string[] };
    return {
        state,
        routes: {
            "POST /": (req: Request) => {
                const b = req.json();
                const f: Record<string, string> = {};
                for (const x of b.Filters ?? []) f[x.Field] = x.Value;
                state.requests.push(`${b.ServiceCode} ${f.operation ?? f.instanceType ?? f.volumeApiName}`);
                const items = PRODUCTS.filter((p) => p.service === b.ServiceCode && Object.keys(f).every((k) => p.attributes[k] === f[k]))
                    .map((p) => JSON.stringify({
                        product: { attributes: { servicecode: p.service, ...p.attributes } },
                        terms: { OnDemand: { "SKU.TERM": { priceDimensions: { "SKU.TERM.DIM": { unit: p.unit, pricePerUnit: { USD: p.usd } } } } } },
                    }));
                return json(200, { PriceList: items, FormatVersion: "aws_v1" });
            },
        },
    };
});
