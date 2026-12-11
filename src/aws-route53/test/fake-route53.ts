// A fake Route 53 API for the aws-route53 package's tests: hosted zones,
// record sets, changes, health checks and tags, in Route 53's XML. Changes
// are PENDING for their first five reads, then INSYNC (a readiness check
// polls a change a few times before it gives up). Caller references behave as
// Route 53's: a hosted zone's can't be used twice; a health check's returns
// the same check when sent again with the same settings, and stays taken
// after the check is deleted.
import { fakeApi, Request, Response } from "monk/test";

export const R53 = "https://route53.amazonaws.com/2013-04-01";
const NS = "https://route53.amazonaws.com/doc/2013-04-01/";

export interface RecordSet {
    name: string;
    type: string;
    setId?: string;
    /** The <ResourceRecordSet> inner XML as Route 53 lists it. */
    xml: string;
}

export interface Zone {
    id: string;
    name: string;
    callerReference: string;
    comment?: string;
    isPrivate: boolean;
    records: RecordSet[];
    tags: Record<string, string>;
}

export interface Check {
    id: string;
    callerReference: string;
    /** The <HealthCheckConfig> inner XML. */
    config: string;
    tags: Record<string, string>;
}

export interface Route53State {
    zones: Map<string, Zone>;
    checks: Map<string, Check>;
    /** Caller references of every health check ever made, with its config. */
    checkRefs: Map<string, string>;
    zoneRefs: Set<string>;
    changes: Map<string, number>;
    /** The calls that changed something, in order: "CreateHostedZone x.com.", ... */
    writes: string[];
    next: number;
}

function xml(status: number, body: string): Response {
    return { status, headers: { "Content-Type": "text/xml" }, body: `<?xml version="1.0"?>\n${body}` };
}

function error(status: number, code: string, message: string): Response {
    return xml(status, `<ErrorResponse xmlns="${NS}"><Error><Type>Sender</Type><Code>${code}</Code><Message>${message}</Message></Error><RequestId>r-1</RequestId></ErrorResponse>`);
}

function invalidBatch(message: string): Response {
    return xml(400, `<InvalidChangeBatch xmlns="${NS}"><Messages><Message>${message}</Message></Messages><RequestId>r-1</RequestId></InvalidChangeBatch>`);
}

export function tag(body: string, name: string): string | undefined {
    const m = new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`).exec(body);
    return m ? m[1] : undefined;
}

export function tags(body: string, name: string): string[] {
    const out: string[] = [];
    const re = new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, "g");
    let m: RegExpExecArray | null;
    while ((m = re.exec(body)) !== null) out.push(m[1]);
    return out;
}

/** A name as Route 53 stores it: lower case, trailing dot, * as \052. */
function canonical(name: string): string {
    let n = name.trim().toLowerCase();
    if (!n.endsWith(".")) n += ".";
    return n.replace(/\*/g, "\\052");
}

function newChange(s: Route53State): string {
    const id = `C${String(++s.next).padStart(6, "0")}`;
    s.changes.set(id, 0);
    return id;
}

function changeInfo(id: string, status = "PENDING"): string {
    return `<ChangeInfo><Id>/change/${id}</Id><Status>${status}</Status><SubmittedAt>2026-12-10T12:00:00.000Z</SubmittedAt></ChangeInfo>`;
}

function zoneXml(z: Zone): string {
    const comment = z.comment !== undefined ? `<Comment>${z.comment}</Comment>` : "";
    return `<HostedZone><Id>/hostedzone/${z.id}</Id><Name>${z.name}</Name><CallerReference>${z.callerReference}</CallerReference><Config>${comment}<PrivateZone>${z.isPrivate}</PrivateZone></Config><ResourceRecordSetCount>${z.records.length}</ResourceRecordSetCount></HostedZone>`;
}

function delegationXml(z: Zone): string {
    if (z.isPrivate) return "";
    return `<DelegationSet><NameServers>${nameServers(z).map((n) => `<NameServer>${n}</NameServer>`).join("")}</NameServers></DelegationSet>`;
}

function nameServers(z: Zone): string[] {
    return ["ns-1.awsdns-01.com", "ns-2.awsdns-02.net", "ns-3.awsdns-03.org", "ns-4.awsdns-04.co.uk"].map((n) => `${n}`);
}

/** Route 53's record set order: by name with labels reversed, then type, then set identifier. */
function sortKey(r: RecordSet): string {
    return `${r.name.split(".").reverse().join(".")} ${r.type} ${r.setId ?? ""}`;
}

function checkXml(c: Check): string {
    return `<HealthCheck><Id>${c.id}</Id><CallerReference>${c.callerReference}</CallerReference><HealthCheckConfig>${c.config}</HealthCheckConfig><HealthCheckVersion>1</HealthCheckVersion></HealthCheck>`;
}

/** Normalizes a <ResourceRecordSet> as sent into the form Route 53 lists it in. */
function storedRecord(block: string): RecordSet {
    const name = canonical(tag(block, "Name") ?? "");
    const type = tag(block, "Type") ?? "";
    const setId = tag(block, "SetIdentifier");
    const parts = [`<Name>${name}</Name>`, `<Type>${type}</Type>`];
    if (setId !== undefined) parts.push(`<SetIdentifier>${setId}</SetIdentifier>`);
    for (const el of ["Weight", "Region", "Failover", "MultiValueAnswer"]) {
        const v = tag(block, el);
        if (v !== undefined) parts.push(`<${el}>${v}</${el}>`);
    }
    const alias = tag(block, "AliasTarget");
    if (alias !== undefined) {
        parts.push(`<AliasTarget><HostedZoneId>${tag(alias, "HostedZoneId")}</HostedZoneId><DNSName>${canonical(tag(alias, "DNSName") ?? "")}</DNSName><EvaluateTargetHealth>${tag(alias, "EvaluateTargetHealth")}</EvaluateTargetHealth></AliasTarget>`);
    } else {
        parts.push(`<TTL>${tag(block, "TTL")}</TTL>`);
        parts.push(`<ResourceRecords>${tags(block, "Value").map((v) => `<ResourceRecord><Value>${v}</Value></ResourceRecord>`).join("")}</ResourceRecords>`);
    }
    const hc = tag(block, "HealthCheckId");
    if (hc !== undefined) parts.push(`<HealthCheckId>${hc}</HealthCheckId>`);
    return { name, type, setId, xml: parts.join("") };
}

function sameKey(a: RecordSet, b: RecordSet): boolean {
    return a.name === b.name && a.type === b.type && (a.setId ?? "") === (b.setId ?? "");
}

function changeRecords(s: Route53State, z: Zone, body: string): Response {
    const changes = tags(body, "Change");
    if (changes.length === 0) return invalidBatch("No changes");
    const records = [...z.records];
    for (const c of changes) {
        const action = tag(c, "Action");
        const r = storedRecord(tag(c, "ResourceRecordSet") ?? "");
        if (!r.name.endsWith(z.name)) return invalidBatch(`RRSet with DNS name ${r.name} is not permitted in zone ${z.name}`);
        const at = records.findIndex((x) => sameKey(x, r));
        if (action === "DELETE") {
            if (at < 0 || records[at].xml !== r.xml) {
                return invalidBatch(`Tried to delete resource record set [name='${r.name}', type='${r.type}'] but it was not found`);
            }
            if (r.type === "SOA" || (r.type === "NS" && r.name === z.name)) return invalidBatch("A HostedZone must contain at least one NS record and one SOA record");
            records.splice(at, 1);
        } else if (action === "CREATE" || action === "UPSERT") {
            if (action === "CREATE" && at >= 0) return invalidBatch(`Tried to create resource record set [name='${r.name}', type='${r.type}'] but it already exists`);
            if (r.type === "CNAME" ? records.some((x) => x.name === r.name && x.type !== "CNAME") : records.some((x) => x.name === r.name && x.type === "CNAME")) {
                return invalidBatch(`RRSet of type ${r.type} with DNS name ${r.name} is not permitted because a conflicting RRSet exists`);
            }
            if (r.type === "TXT" && tags(r.xml, "Value").some((v) => !v.startsWith("&quot;") && !v.startsWith('"'))) {
                return invalidBatch("Invalid Resource Record: FATAL problem: InvalidCharacterString (Value should be enclosed in quotation marks)");
            }
            if (at >= 0) records[at] = r;
            else records.push(r);
        } else {
            return invalidBatch(`Unknown action ${action}`);
        }
    }
    records.sort((a, b) => (sortKey(a) < sortKey(b) ? -1 : 1));
    z.records = records;
    s.writes.push(`ChangeResourceRecordSets ${z.name} ${changes.map((c) => `${tag(c, "Action")} ${canonical(tag(c, "Name") ?? "")} ${tag(c, "Type")}`).join(", ")}`);
    return xml(200, `<ChangeResourceRecordSetsResponse xmlns="${NS}">${changeInfo(newChange(s))}</ChangeResourceRecordSetsResponse>`);
}

function listRecords(z: Zone, q: Record<string, string>): Response {
    const max = Number(q.maxitems ?? "300");
    let records = z.records;
    if (q.name) {
        const start = { name: canonical(q.name), type: q.type ?? "", setId: q.identifier } as RecordSet;
        const key = sortKey(start);
        records = records.filter((r) => sortKey(r) >= key);
    }
    const page = records.slice(0, max);
    const more = records.length > max;
    let next = "";
    if (more) {
        const n = records[max];
        next = `<NextRecordName>${n.name}</NextRecordName><NextRecordType>${n.type}</NextRecordType>${n.setId ? `<NextRecordIdentifier>${n.setId}</NextRecordIdentifier>` : ""}`;
    }
    return xml(200, `<ListResourceRecordSetsResponse xmlns="${NS}"><ResourceRecordSets>${page.map((r) => `<ResourceRecordSet>${r.xml}</ResourceRecordSet>`).join("")}</ResourceRecordSets><IsTruncated>${more}</IsTruncated>${next}<MaxItems>${max}</MaxItems></ListResourceRecordSetsResponse>`);
}

function resourceTags(s: Route53State, req: Request): Record<string, string> | undefined {
    if (req.params.rtype === "hostedzone") return s.zones.get(req.params.id)?.tags;
    if (req.params.rtype === "healthcheck") return s.checks.get(req.params.id)?.tags;
    return undefined;
}

export const route53 = fakeApi<Route53State>(R53, () => {
    const s: Route53State = { zones: new Map(), checks: new Map(), checkRefs: new Map(), zoneRefs: new Set(), changes: new Map(), writes: [], next: 0 };
    const noZone = (id: string) => error(404, "NoSuchHostedZone", `No hosted zone found with ID: ${id}`);
    const noCheck = (id: string) => error(404, "NoSuchHealthCheck", `A health check with id ${id} does not exist.`);
    return {
        state: s,
        routes: {
            "POST /hostedzone": (req) => {
                const ref = tag(req.body, "CallerReference") ?? "";
                if (s.zoneRefs.has(ref)) return error(409, "HostedZoneAlreadyExists", "A hosted zone has already been created with the specified caller reference.");
                const name = canonical(tag(req.body, "Name") ?? "");
                const config = tag(req.body, "HostedZoneConfig") ?? "";
                const isPrivate = tag(config, "PrivateZone") === "true";
                if (isPrivate && !tag(req.body, "VPC")) return error(400, "InvalidInput", "VPC is required for a private hosted zone");
                s.zoneRefs.add(ref);
                const z: Zone = { id: `Z${String(++s.next).padStart(12, "0")}`, name, callerReference: ref, comment: tag(config, "Comment"), isPrivate, records: [], tags: {} };
                z.records.push({ name, type: "NS", xml: `<Name>${name}</Name><Type>NS</Type><TTL>172800</TTL><ResourceRecords>${nameServers(z).map((n) => `<ResourceRecord><Value>${n}.</Value></ResourceRecord>`).join("")}</ResourceRecords>` });
                z.records.push({ name, type: "SOA", xml: `<Name>${name}</Name><Type>SOA</Type><TTL>900</TTL><ResourceRecords><ResourceRecord><Value>ns-1.awsdns-01.com. awsdns-hostmaster.amazon.com. 1 7200 900 1209600 86400</Value></ResourceRecord></ResourceRecords>` });
                s.zones.set(z.id, z);
                s.writes.push(`CreateHostedZone ${name}`);
                return xml(201, `<CreateHostedZoneResponse xmlns="${NS}">${zoneXml(z)}${changeInfo(newChange(s))}${delegationXml(z)}</CreateHostedZoneResponse>`);
            },
            "GET /hostedzonesbyname": (req) => {
                const from = canonical(req.query.dnsname ?? "");
                const key = (n: string) => n.split(".").reverse().join(".");
                const zones = [...s.zones.values()].filter((z) => key(z.name) >= key(from)).sort((a, b) => (key(a.name) < key(b.name) ? -1 : a.id < b.id ? -1 : 1));
                return xml(200, `<ListHostedZonesByNameResponse xmlns="${NS}"><HostedZones>${zones.map(zoneXml).join("")}</HostedZones><DNSName>${from}</DNSName><IsTruncated>false</IsTruncated><MaxItems>100</MaxItems></ListHostedZonesByNameResponse>`);
            },
            "GET /hostedzone/:id": (req) => {
                const z = s.zones.get(req.params.id);
                if (!z) return noZone(req.params.id);
                return xml(200, `<GetHostedZoneResponse xmlns="${NS}">${zoneXml(z)}${delegationXml(z)}</GetHostedZoneResponse>`);
            },
            "POST /hostedzone/:id": (req) => {
                const z = s.zones.get(req.params.id);
                if (!z) return noZone(req.params.id);
                z.comment = tag(req.body, "Comment") ?? "";
                s.writes.push(`UpdateHostedZoneComment ${z.name}`);
                return xml(200, `<UpdateHostedZoneCommentResponse xmlns="${NS}">${zoneXml(z)}</UpdateHostedZoneCommentResponse>`);
            },
            "DELETE /hostedzone/:id": (req) => {
                const z = s.zones.get(req.params.id);
                if (!z) return noZone(req.params.id);
                if (z.records.some((r) => r.type !== "SOA" && !(r.type === "NS" && r.name === z.name))) {
                    return error(400, "HostedZoneNotEmpty", "The specified hosted zone contains non-required resource record sets and so cannot be deleted.");
                }
                s.zones.delete(z.id);
                s.writes.push(`DeleteHostedZone ${z.name}`);
                return xml(200, `<DeleteHostedZoneResponse xmlns="${NS}">${changeInfo(newChange(s))}</DeleteHostedZoneResponse>`);
            },
            "GET /hostedzone/:id/rrset": (req) => {
                const z = s.zones.get(req.params.id);
                if (!z) return noZone(req.params.id);
                return listRecords(z, req.query ?? {});
            },
            "POST /hostedzone/:id/rrset": (req) => {
                const z = s.zones.get(req.params.id);
                if (!z) return noZone(req.params.id);
                return changeRecords(s, z, req.body);
            },
            "GET /change/:id": (req) => {
                const reads = s.changes.get(req.params.id);
                if (reads === undefined) return error(404, "NoSuchChange", `A change with the specified change ID does not exist.`);
                s.changes.set(req.params.id, reads + 1);
                return xml(200, `<GetChangeResponse xmlns="${NS}">${changeInfo(req.params.id, reads >= 5 ? "INSYNC" : "PENDING")}</GetChangeResponse>`);
            },
            "GET /tags/:rtype/:id": (req) => {
                const t = resourceTags(s, req);
                if (!t) return req.params.rtype === "hostedzone" ? noZone(req.params.id) : noCheck(req.params.id);
                const list = Object.entries(t).map(([k, v]) => `<Tag><Key>${k}</Key><Value>${v}</Value></Tag>`).join("");
                return xml(200, `<ListTagsForResourceResponse xmlns="${NS}"><ResourceTagSet><ResourceType>${req.params.rtype}</ResourceType><ResourceId>${req.params.id}</ResourceId><Tags>${list}</Tags></ResourceTagSet></ListTagsForResourceResponse>`);
            },
            "POST /tags/:rtype/:id": (req) => {
                const t = resourceTags(s, req);
                if (!t) return req.params.rtype === "hostedzone" ? noZone(req.params.id) : noCheck(req.params.id);
                for (const tg of tags(tag(req.body, "AddTags") ?? "", "Tag")) t[tag(tg, "Key") ?? ""] = tag(tg, "Value") ?? "";
                for (const k of tags(tag(req.body, "RemoveTagKeys") ?? "", "Key")) delete t[k];
                s.writes.push(`ChangeTagsForResource ${req.params.rtype} ${req.params.id}`);
                return xml(200, `<ChangeTagsForResourceResponse xmlns="${NS}"></ChangeTagsForResourceResponse>`);
            },
            "POST /healthcheck": (req) => {
                const ref = tag(req.body, "CallerReference") ?? "";
                const config = tag(req.body, "HealthCheckConfig") ?? "";
                const used = s.checkRefs.get(ref);
                if (used !== undefined) {
                    const same = [...s.checks.values()].find((c) => c.callerReference === ref);
                    if (same && used === config) return xml(201, `<CreateHealthCheckResponse xmlns="${NS}">${checkXml(same)}</CreateHealthCheckResponse>`);
                    return error(409, "HealthCheckAlreadyExists", "A different health check has already been created with the specified caller reference.");
                }
                if (!tag(config, "Type")) return error(400, "InvalidInput", "Type is required");
                const c: Check = { id: `hc-${String(++s.next).padStart(4, "0")}`, callerReference: ref, config, tags: {} };
                s.checks.set(c.id, c);
                s.checkRefs.set(ref, config);
                s.writes.push(`CreateHealthCheck ${ref}`);
                return xml(201, `<CreateHealthCheckResponse xmlns="${NS}">${checkXml(c)}</CreateHealthCheckResponse>`);
            },
            "GET /healthcheck": () => {
                return xml(200, `<ListHealthChecksResponse xmlns="${NS}"><HealthChecks>${[...s.checks.values()].map(checkXml).join("")}</HealthChecks><IsTruncated>false</IsTruncated><MaxItems>1000</MaxItems></ListHealthChecksResponse>`);
            },
            "GET /healthcheck/:id": (req) => {
                const c = s.checks.get(req.params.id);
                if (!c) return noCheck(req.params.id);
                return xml(200, `<GetHealthCheckResponse xmlns="${NS}">${checkXml(c)}</GetHealthCheckResponse>`);
            },
            "POST /healthcheck/:id": (req) => {
                const c = s.checks.get(req.params.id);
                if (!c) return noCheck(req.params.id);
                for (const el of ["IPAddress", "Port", "ResourcePath", "FullyQualifiedDomainName", "SearchString", "FailureThreshold", "EnableSNI"]) {
                    const v = tag(req.body, el);
                    if (v === undefined) continue;
                    if (tag(c.config, el) !== undefined) c.config = c.config.replace(new RegExp(`<${el}>[\\s\\S]*?</${el}>`), `<${el}>${v}</${el}>`);
                    else c.config += `<${el}>${v}</${el}>`;
                }
                s.writes.push(`UpdateHealthCheck ${c.id}`);
                return xml(200, `<UpdateHealthCheckResponse xmlns="${NS}">${checkXml(c)}</UpdateHealthCheckResponse>`);
            },
            "DELETE /healthcheck/:id": (req) => {
                const c = s.checks.get(req.params.id);
                if (!c) return noCheck(req.params.id);
                s.checks.delete(c.id);
                s.writes.push(`DeleteHealthCheck ${c.id}`);
                return xml(200, `<DeleteHealthCheckResponse xmlns="${NS}"></DeleteHealthCheckResponse>`);
            },
            "GET /healthcheck/:id/status": (req) => {
                if (!s.checks.get(req.params.id)) return noCheck(req.params.id);
                const obs = ["us-east-1", "eu-west-1", "ap-southeast-1"].map((r, i) =>
                    `<HealthCheckObservation><Region>${r}</Region><IPAddress>15.177.${i}.1</IPAddress><StatusReport><Status>Success: HTTP Status Code 200, OK</Status><CheckedTime>2026-12-10T12:00:00Z</CheckedTime></StatusReport></HealthCheckObservation>`).join("");
                return xml(200, `<GetHealthCheckStatusResponse xmlns="${NS}"><HealthCheckObservations>${obs}</HealthCheckObservations></GetHealthCheckStatusResponse>`);
            },
            "GET /healthcheck/:id/lastfailurereason": (req) => {
                if (!s.checks.get(req.params.id)) return noCheck(req.params.id);
                const obs = `<HealthCheckObservation><Region>us-east-1</Region><IPAddress>15.177.0.1</IPAddress><StatusReport><Status>Failure: Connection timed out.</Status><CheckedTime>2026-12-10T11:00:00Z</CheckedTime></StatusReport></HealthCheckObservation>`;
                return xml(200, `<GetHealthCheckLastFailureReasonResponse xmlns="${NS}"><HealthCheckObservations>${obs}</HealthCheckObservations></GetHealthCheckLastFailureReasonResponse>`);
            },
        },
    };
});

/** The record sets of the zone named name in the fake, as "name type values" lines. */
export function recordLines(s: Route53State, zoneName: string): string[] {
    const z = [...s.zones.values()].find((x) => x.name === canonical(zoneName));
    if (!z) return [];
    return z.records.map((r) => `${r.name} ${r.type}${r.setId ? ` [${r.setId}]` : ""} ${tags(r.xml, "Value").join(",")}${tag(r.xml, "DNSName") ? ` alias ${tag(r.xml, "DNSName")}` : ""}`);
}
