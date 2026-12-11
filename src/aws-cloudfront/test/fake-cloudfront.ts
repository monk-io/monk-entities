// A fake CloudFront API for the aws-cloudfront package's tests: origin
// access controls, distributions and invalidations, in CloudFront's XML.
// Distributions are InProgress after each change and Deployed a couple of
// reads later; writes check If-Match against the current ETag.
import { fakeApi, Request, Response } from "monk/test";

export const CF = "https://cloudfront.amazonaws.com/2020-05-31";
const NS = "http://cloudfront.amazonaws.com/doc/2020-05-31/";

export interface Oac {
    id: string;
    name: string;
    description: string;
    signingProtocol: string;
    signingBehavior: string;
    originType: string;
    etag: string;
}

export interface Distribution {
    id: string;
    callerReference: string;
    enabled: boolean;
    priceClass: string;
    status: string;
    etag: string;
    /** The DistributionConfig XML as last sent. */
    xml: string;
    reads: number;
    /** OAC IDs its origins use. */
    oacs: string[];
    /** Tags it was created with (CreateDistributionWithTags). */
    tags: Record<string, string>;
}

export interface CloudFrontState {
    oacs: Map<string, Oac>;
    distributions: Map<string, Distribution>;
    invalidations: Map<string, { id: string; distributionId: string; callerReference: string; paths: string[] }>;
    /** Request bodies of the distribution writes, in order. */
    writes: string[];
    /** Origin access control creates, updates and deletes, in order: "POST EOAC1", ... */
    oacWrites: string[];
    next: number;
}

function xml(status: number, body: string, headers?: Record<string, string>): Response {
    return { status, headers: { "Content-Type": "text/xml", ...(headers ?? {}) }, body: `<?xml version="1.0"?>\n${body}` };
}

function error(status: number, code: string, message: string): Response {
    return xml(status, `<ErrorResponse xmlns="${NS}"><Error><Type>Sender</Type><Code>${code}</Code><Message>${message}</Message></Error><RequestId>r-1</RequestId></ErrorResponse>`);
}

export function tag(body: string, name: string): string | undefined {
    const m = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(body);
    return m ? m[1] : undefined;
}

export function tags(body: string, name: string): string[] {
    const out: string[] = [];
    const re = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`, "g");
    let m: RegExpExecArray | null;
    while ((m = re.exec(body)) !== null) out.push(m[1]);
    return out;
}

function ifMatch(req: Request): string {
    for (const k of Object.keys(req.headers)) if (k.toLowerCase() === "if-match") return req.headers[k];
    return "";
}

function newEtag(s: CloudFrontState): string {
    s.next++;
    return `E${s.next}TAG`;
}

function oacXml(o: Oac): string {
    return `<OriginAccessControl xmlns="${NS}"><Id>${o.id}</Id>${oacConfigXml(o)}</OriginAccessControl>`;
}

function oacConfigXml(o: Oac): string {
    return `<OriginAccessControlConfig><Name>${o.name}</Name><Description>${o.description}</Description><SigningProtocol>${o.signingProtocol}</SigningProtocol><SigningBehavior>${o.signingBehavior}</SigningBehavior><OriginAccessControlOriginType>${o.originType}</OriginAccessControlOriginType></OriginAccessControlConfig>`;
}

function readOacConfig(body: string): Omit<Oac, "id" | "etag"> {
    return {
        name: tag(body, "Name") ?? "",
        description: tag(body, "Description") ?? "",
        signingProtocol: tag(body, "SigningProtocol") ?? "",
        signingBehavior: tag(body, "SigningBehavior") ?? "",
        originType: tag(body, "OriginAccessControlOriginType") ?? "",
    };
}

/** The config as CloudFront renders it: PriceClass right before Enabled. */
function distConfigXml(d: Distribution): string {
    return `<DistributionConfig xmlns="${NS}"><CallerReference>${d.callerReference}</CallerReference><Comment></Comment><DefaultRootObject>${tag(d.xml, "DefaultRootObject") ?? ""}</DefaultRootObject><Logging><Enabled>false</Enabled></Logging><PriceClass>${d.priceClass}</PriceClass><Enabled>${d.enabled}</Enabled><HttpVersion>${tag(d.xml, "HttpVersion") ?? "http2"}</HttpVersion><IsIPV6Enabled>${tag(d.xml, "IsIPV6Enabled") ?? "true"}</IsIPV6Enabled></DistributionConfig>`;
}

function distXml(d: Distribution): string {
    return `<Distribution xmlns="${NS}"><Id>${d.id}</Id><ARN>arn:aws:cloudfront::123456789012:distribution/${d.id}</ARN><Status>${d.status}</Status><LastModifiedTime>2026-12-10T10:00:00Z</LastModifiedTime><InProgressInvalidationBatches>0</InProgressInvalidationBatches><DomainName>${d.id.toLowerCase()}.cloudfront.net</DomainName>${distConfigXml(d)}</Distribution>`;
}

function applyConfig(d: Distribution, body: string): void {
    d.xml = body;
    d.priceClass = tag(body, "PriceClass") ?? "PriceClass_All";
    const enabled = /<PriceClass>[^<]*<\/PriceClass>\s*<Enabled>(true|false)<\/Enabled>/.exec(body) ?? /<Enabled>(true|false)<\/Enabled>/.exec(body.replace(/<Origins>[\s\S]*<\/Origins>|<DefaultCacheBehavior>[\s\S]*<\/DefaultCacheBehavior>|<CacheBehaviors>[\s\S]*<\/CacheBehaviors>|<Logging>[\s\S]*?<\/Logging>/g, ""));
    d.enabled = enabled ? enabled[1] === "true" : true;
    d.oacs = tags(body, "OriginAccessControlId").filter((x) => x !== "");
}

function distribution(s: CloudFrontState, req: Request): Distribution | undefined {
    const d = s.distributions.get(req.params.id);
    if (d && req.method === "GET") {
        d.reads++;
        if (d.status === "InProgress" && d.reads >= 2) d.status = "Deployed";
    }
    return d;
}

export const cloudfront = fakeApi(CF, () => {
    const s: CloudFrontState = { oacs: new Map(), distributions: new Map(), invalidations: new Map(), writes: [], oacWrites: [], next: 0 };
    return {
        state: s,
        routes: {
            "POST /origin-access-control": (req) => {
                const c = readOacConfig(req.body);
                for (const o of s.oacs.values()) {
                    if (o.name === c.name) return error(409, "OriginAccessControlAlreadyExists", `An origin access control with name ${c.name} already exists.`);
                }
                s.next++;
                const o: Oac = { id: `EOAC${s.next}`, etag: newEtag(s), ...c };
                s.oacs.set(o.id, o);
                s.oacWrites.push(`POST ${o.id}`);
                return xml(201, oacXml(o), { ETag: o.etag, Location: `${CF}/origin-access-control/${o.id}` });
            },
            "GET /origin-access-control": () => {
                const items = [...s.oacs.values()].map((o) => `<OriginAccessControlSummary><Id>${o.id}</Id><Description>${o.description}</Description><Name>${o.name}</Name><SigningProtocol>${o.signingProtocol}</SigningProtocol><SigningBehavior>${o.signingBehavior}</SigningBehavior><OriginAccessControlOriginType>${o.originType}</OriginAccessControlOriginType></OriginAccessControlSummary>`);
                return xml(200, `<OriginAccessControlList xmlns="${NS}"><Marker></Marker><MaxItems>100</MaxItems><IsTruncated>false</IsTruncated><Quantity>${items.length}</Quantity>${items.length ? `<Items>${items.join("")}</Items>` : ""}</OriginAccessControlList>`);
            },
            "GET /origin-access-control/:id": (req) => {
                const o = s.oacs.get(req.params.id);
                if (!o) return error(404, "NoSuchOriginAccessControl", "The origin access control does not exist.");
                return xml(200, oacXml(o), { ETag: o.etag });
            },
            "GET /origin-access-control/:id/config": (req) => {
                const o = s.oacs.get(req.params.id);
                if (!o) return error(404, "NoSuchOriginAccessControl", "The origin access control does not exist.");
                return xml(200, oacConfigXml(o), { ETag: o.etag });
            },
            "PUT /origin-access-control/:id/config": (req) => {
                const o = s.oacs.get(req.params.id);
                if (!o) return error(404, "NoSuchOriginAccessControl", "The origin access control does not exist.");
                if (ifMatch(req) !== o.etag) return error(412, "PreconditionFailed", "The If-Match version is missing or not valid.");
                Object.assign(o, readOacConfig(req.body));
                o.etag = newEtag(s);
                s.oacWrites.push(`PUT ${o.id}`);
                return xml(200, oacXml(o), { ETag: o.etag });
            },
            "DELETE /origin-access-control/:id": (req) => {
                const o = s.oacs.get(req.params.id);
                if (!o) return error(404, "NoSuchOriginAccessControl", "The origin access control does not exist.");
                if (ifMatch(req) !== o.etag) return error(412, "PreconditionFailed", "The If-Match version is missing or not valid.");
                for (const d of s.distributions.values()) {
                    if (d.oacs.includes(o.id)) return error(409, "OriginAccessControlInUse", "Cannot delete, this origin access control is in use.");
                }
                s.oacs.delete(o.id);
                s.oacWrites.push(`DELETE ${o.id}`);
                return { status: 204, headers: {}, body: "" };
            },

            "POST /distribution": (req) => {
                const ref = tag(req.body, "CallerReference") ?? "";
                // A create sent again with the same CallerReference and config
                // gets the distribution the first one made.
                const same = [...s.distributions.values()].find((x) => x.callerReference === ref);
                if (same) {
                    if (same.xml !== req.body) return error(409, "DistributionAlreadyExists", "The caller reference that you are using to create a distribution is associated with another distribution.");
                    return xml(201, distXml(same), { ETag: same.etag, Location: `${CF}/distribution/${same.id}` });
                }
                for (const o of tags(req.body, "OriginAccessControlId").filter((x) => x !== "")) {
                    if (!s.oacs.has(o)) return error(400, "NoSuchOriginAccessControl", `The origin access control ${o} does not exist.`);
                }
                s.next++;
                const d: Distribution = { id: `EDIST${s.next}`, callerReference: ref, enabled: true, priceClass: "PriceClass_All", status: "InProgress", etag: newEtag(s), xml: "", reads: 0, oacs: [], tags: {} };
                applyConfig(d, req.body);
                for (const t of tags(tag(req.body, "Tags") ?? "", "Tag")) d.tags[tag(t, "Key") ?? ""] = tag(t, "Value") ?? "";
                s.distributions.set(d.id, d);
                s.writes.push(req.body);
                return xml(201, distXml(d), { ETag: d.etag, Location: `${CF}/distribution/${d.id}` });
            },
            "GET /distribution": () => {
                const items = [...s.distributions.values()].map((d) => `<DistributionSummary><Id>${d.id}</Id><ARN>arn:aws:cloudfront::123456789012:distribution/${d.id}</ARN><Status>${d.status}</Status><DomainName>${d.id.toLowerCase()}.cloudfront.net</DomainName><Comment>${tag(d.xml, "Comment") ?? ""}</Comment><Enabled>${d.enabled}</Enabled></DistributionSummary>`).join("");
                return xml(200, `<DistributionList xmlns="${NS}"><Marker></Marker><MaxItems>100</MaxItems><IsTruncated>false</IsTruncated><Quantity>${s.distributions.size}</Quantity><Items>${items}</Items></DistributionList>`);
            },
            "GET /distribution/:id": (req) => {
                const d = distribution(s, req);
                if (!d) return error(404, "NoSuchDistribution", "The specified distribution does not exist.");
                return xml(200, distXml(d), { ETag: d.etag });
            },
            "GET /distribution/:id/config": (req) => {
                const d = distribution(s, req);
                if (!d) return error(404, "NoSuchDistribution", "The specified distribution does not exist.");
                return xml(200, distConfigXml(d), { ETag: d.etag });
            },
            "PUT /distribution/:id/config": (req) => {
                const d = s.distributions.get(req.params.id);
                if (!d) return error(404, "NoSuchDistribution", "The specified distribution does not exist.");
                if (ifMatch(req) !== d.etag) return error(412, "PreconditionFailed", "The If-Match version is missing or not valid.");
                const ref = tag(req.body, "CallerReference");
                if (ref !== d.callerReference) return error(400, "IllegalUpdate", "The CallerReference cannot be changed.");
                // As CloudFront does: an update must carry DefaultRootObject, empty or not.
                if (tag(req.body, "DefaultRootObject") === undefined) return error(400, "IllegalUpdate", "Default root object is missing for the resource");
                if (tag(req.body, "HttpVersion") === undefined) return error(400, "IllegalUpdate", "HttpVersion is missing for the resource");
                if (tag(req.body, "IsIPV6Enabled") === undefined) return error(400, "IllegalUpdate", "IsIPV6Enabled is missing for the resource");
                for (const er of tags(req.body, "CustomErrorResponse")) {
                    if (tag(er, "ResponsePagePath") === undefined || tag(er, "ResponseCode") === undefined) {
                        return error(400, "IllegalUpdate", "The specified list of custom error responses does not exist or is not valid.");
                    }
                }
                applyConfig(d, req.body);
                d.status = "InProgress";
                d.reads = 0;
                d.etag = newEtag(s);
                s.writes.push(req.body);
                return xml(200, distXml(d), { ETag: d.etag });
            },
            "DELETE /distribution/:id": (req) => {
                const d = s.distributions.get(req.params.id);
                if (!d) return error(404, "NoSuchDistribution", "The specified distribution does not exist.");
                if (ifMatch(req) !== d.etag) return error(412, "PreconditionFailed", "The If-Match version is missing or not valid.");
                if (d.enabled || d.status !== "Deployed") return error(409, "DistributionNotDisabled", "The distribution you are trying to delete has not been disabled.");
                s.distributions.delete(d.id);
                return { status: 204, headers: {}, body: "" };
            },
            "POST /distribution/:id/invalidation": (req) => {
                const d = s.distributions.get(req.params.id);
                if (!d) return error(404, "NoSuchDistribution", "The specified distribution does not exist.");
                const ref = tag(req.body, "CallerReference") ?? "";
                const paths = tags(req.body, "Path");
                const qty = Number(tag(tag(req.body, "Paths") ?? "", "Quantity"));
                if (paths.length === 0 || qty !== paths.length) return error(400, "InvalidArgument", "Paths must list Quantity <Path> elements.");
                let inv = [...s.invalidations.values()].find((i) => i.distributionId === d.id && i.callerReference === ref);
                if (!inv) {
                    s.next++;
                    inv = { id: `I${s.next}`, distributionId: d.id, callerReference: ref, paths };
                    s.invalidations.set(inv.id, inv);
                }
                return xml(201, `<Invalidation xmlns="${NS}"><Id>${inv.id}</Id><Status>InProgress</Status><CreateTime>2026-12-10T10:00:00Z</CreateTime><InvalidationBatch><Paths><Quantity>${inv.paths.length}</Quantity><Items>${inv.paths.map((p) => `<Path>${p}</Path>`).join("")}</Items></Paths><CallerReference>${ref}</CallerReference></InvalidationBatch></Invalidation>`, { Location: `${CF}/distribution/${d.id}/invalidation/${inv.id}` });
            },
        },
    };
});
