// A fake SES v2 API for the aws-ses package's tests: email and domain
// identities (DKIM, MAIL FROM, default configuration set), configuration
// sets and their options, sending, and the account, answered as SES answers.
// Identities start PENDING, as unverified ones stay; a test sets status to
// SUCCESS to stand for the owner verifying.
import { fakeApi, json, Request, Response, Test } from "monk/test";

export const SES = "https://email.us-east-1.amazonaws.com";
export const PRICING = "https://api.pricing.us-east-1.amazonaws.com";

export interface FakeTag {
    Key: string;
    Value: string;
}

export interface FakeIdentity {
    name: string;
    kind: "EMAIL_ADDRESS" | "DOMAIN";
    status: string;
    dkim: { SigningEnabled: boolean; Status: string; Tokens?: string[] };
    mailFrom?: { MailFromDomain: string; BehaviorOnMxFailure: string; MailFromDomainStatus: string };
    configSet?: string;
    tags: FakeTag[];
}

export interface FakeConfigSet {
    name: string;
    options: any;
    tags: FakeTag[];
}

export interface SESState {
    identities: Map<string, FakeIdentity>;
    sets: Map<string, FakeConfigSet>;
    /** Emails sent: from, to, configuration set */
    sent: { from: string; to: string; configSet?: string }[];
    /** The calls that changed something, in order: "POST identities a@b.c", ... */
    changes: string[];
}

function error(status: number, type: string, message: string): Response {
    return json(status, { message }, { "x-amzn-ErrorType": `${type}:http://internal.amazon.com/coral/com.amazonaws.sesv2/` });
}

function param(req: Request, name: string): string {
    const v = req.params[name];
    try {
        return decodeURIComponent(v);
    } catch (_e) {
        return v;
    }
}

/** Three DKIM tokens made from a domain name, stable across runs. */
function tokens(domain: string): string[] {
    let h = 5381;
    for (let i = 0; i < domain.length; i++) h = ((h * 33) ^ domain.charCodeAt(i)) >>> 0;
    return [0, 1, 2].map((i) => `tok${i}${h.toString(16)}`);
}

export function identityView(id: FakeIdentity): any {
    const out: any = {
        IdentityType: id.kind,
        FeedbackForwardingStatus: true,
        VerifiedForSendingStatus: id.status === "SUCCESS",
        DkimAttributes: { ...id.dkim, SigningAttributesOrigin: "AWS_SES" },
        MailFromAttributes: id.mailFrom ?? { BehaviorOnMxFailure: "USE_DEFAULT_VALUE" },
        Policies: {},
        Tags: id.tags,
        VerificationStatus: id.status,
        VerificationInfo: {},
    };
    if (id.configSet) out.ConfigurationSetName = id.configSet;
    return out;
}

export const ses = fakeApi<SESState>(`${SES}/v2/email`, () => {
    const st: SESState = { identities: new Map(), sets: new Map(), sent: [], changes: [] };
    const noIdentity = (n: string) => error(404, "NotFoundException", `Email identity ${n} does not exist.`);
    const noSet = (n: string) => error(404, "NotFoundException", `Configuration set <${n}> does not exist.`);
    const identity = (req: Request): FakeIdentity | undefined => st.identities.get(param(req, "id"));
    const set = (req: Request): FakeConfigSet | undefined => st.sets.get(param(req, "name"));
    const setOption = (key: string) => (req: Request): Response => {
        const s = set(req);
        if (!s) return noSet(param(req, "name"));
        s.options[key] = req.json();
        st.changes.push(`PUT configuration-sets ${s.name} ${key}`);
        return json(200, {});
    };
    return { state: st, routes: {
        "POST /identities": (req) => {
            const b = req.json();
            const name: string = b.EmailIdentity;
            if (st.identities.has(name)) return error(409, "AlreadyExistsException", `Email identity ${name} already exist.`);
            if (b.ConfigurationSetName && !st.sets.has(b.ConfigurationSetName)) return noSet(b.ConfigurationSetName);
            const email = name.indexOf("@") >= 0;
            const id: FakeIdentity = {
                name,
                kind: email ? "EMAIL_ADDRESS" : "DOMAIN",
                status: "PENDING",
                dkim: email ? { SigningEnabled: false, Status: "NOT_STARTED" } : { SigningEnabled: true, Status: "NOT_STARTED", Tokens: tokens(name) },
                configSet: b.ConfigurationSetName,
                tags: b.Tags ?? [],
            };
            st.identities.set(name, id);
            st.changes.push(`POST identities ${name}`);
            const out: any = { IdentityType: id.kind, VerifiedForSendingStatus: false };
            if (!email) out.DkimAttributes = { SigningEnabled: true, Status: "NOT_STARTED", Tokens: id.dkim.Tokens };
            return json(200, out);
        },
        "GET /identities/:id": (req) => {
            const id = identity(req);
            return id ? json(200, identityView(id)) : noIdentity(param(req, "id"));
        },
        "DELETE /identities/:id": (req) => {
            const n = param(req, "id");
            if (!st.identities.delete(n)) return noIdentity(n);
            st.changes.push(`DELETE identities ${n}`);
            return json(200, {});
        },
        "PUT /identities/:id/dkim": (req) => {
            const id = identity(req);
            if (!id) return noIdentity(param(req, "id"));
            if (id.kind === "EMAIL_ADDRESS") return error(400, "BadRequestException", `Domain ${id.name.split("@")[1]} is not verified for DKIM signing.`);
            id.dkim.SigningEnabled = req.json().SigningEnabled === true;
            if (id.dkim.Status === "NOT_STARTED") id.dkim.Status = "PENDING";
            st.changes.push(`PUT identities ${id.name} dkim ${id.dkim.SigningEnabled}`);
            return json(200, {});
        },
        "PUT /identities/:id/mail-from": (req) => {
            const id = identity(req);
            if (!id) return noIdentity(param(req, "id"));
            const b = req.json();
            if (b.BehaviorOnMxFailure && ["USE_DEFAULT_VALUE", "REJECT_MESSAGE"].indexOf(b.BehaviorOnMxFailure) < 0) {
                return error(400, "BadRequestException", `1 validation error detected: Value '${b.BehaviorOnMxFailure}' at 'behaviorOnMxFailure' failed to satisfy constraint`);
            }
            id.mailFrom = { MailFromDomain: b.MailFromDomain, BehaviorOnMxFailure: b.BehaviorOnMxFailure ?? "USE_DEFAULT_VALUE", MailFromDomainStatus: "PENDING" };
            st.changes.push(`PUT identities ${id.name} mail-from ${b.MailFromDomain}`);
            return json(200, {});
        },
        "PUT /identities/:id/configuration-set": (req) => {
            const id = identity(req);
            if (!id) return noIdentity(param(req, "id"));
            const want = req.json().ConfigurationSetName;
            if (want && !st.sets.has(want)) return noSet(want);
            id.configSet = want || undefined;
            st.changes.push(`PUT identities ${id.name} configuration-set ${want ?? ""}`);
            return json(200, {});
        },
        "POST /outbound-emails": (req) => {
            const b = req.json();
            const from: string = b.FromEmailAddress;
            const domain = from.split("@")[1];
            const id = st.identities.get(from) ?? st.identities.get(domain);
            if (!id || id.status !== "SUCCESS") {
                return error(400, "MessageRejected", `Email address is not verified. The following identities failed the check in region US-EAST-1: ${from}`);
            }
            if (b.ConfigurationSetName && !st.sets.has(b.ConfigurationSetName)) return noSet(b.ConfigurationSetName);
            const to = b.Destination?.ToAddresses?.[0];
            st.sent.push({ from, to, configSet: b.ConfigurationSetName });
            st.changes.push(`POST outbound-emails ${from} ${to}`);
            return json(200, { MessageId: `msg-${st.sent.length}` });
        },
        "POST /configuration-sets": (req) => {
            const b = req.json();
            const name: string = b.ConfigurationSetName;
            if (st.sets.has(name)) return error(409, "AlreadyExistsException", `Configuration set <${name}> already exists.`);
            const options: any = {};
            for (const k of ["TrackingOptions", "DeliveryOptions", "ReputationOptions", "SendingOptions", "SuppressionOptions"]) {
                if (b[k] !== undefined) options[k] = b[k];
            }
            st.sets.set(name, { name, options, tags: b.Tags ?? [] });
            st.changes.push(`POST configuration-sets ${name}`);
            return json(200, {});
        },
        "GET /configuration-sets/:name": (req) => {
            const s = set(req);
            if (!s) return noSet(param(req, "name"));
            // SES always reports these, with their defaults.
            const out: any = {
                ConfigurationSetName: s.name,
                DeliveryOptions: { TlsPolicy: "OPTIONAL", ...(s.options.DeliveryOptions ?? {}) },
                ReputationOptions: { ReputationMetricsEnabled: false, ...(s.options.ReputationOptions ?? {}) },
                SendingOptions: { SendingEnabled: true, ...(s.options.SendingOptions ?? {}) },
                Tags: s.tags,
            };
            if (s.options.TrackingOptions) out.TrackingOptions = s.options.TrackingOptions;
            if (s.options.SuppressionOptions) out.SuppressionOptions = s.options.SuppressionOptions;
            return json(200, out);
        },
        "DELETE /configuration-sets/:name": (req) => {
            const n = param(req, "name");
            if (!st.sets.delete(n)) return noSet(n);
            st.changes.push(`DELETE configuration-sets ${n}`);
            return json(200, {});
        },
        "PUT /configuration-sets/:name/reputation-options": setOption("ReputationOptions"),
        "PUT /configuration-sets/:name/sending": setOption("SendingOptions"),
        "PUT /configuration-sets/:name/tracking-options": setOption("TrackingOptions"),
        "PUT /configuration-sets/:name/delivery-options": setOption("DeliveryOptions"),
        "PUT /configuration-sets/:name/suppression-options": setOption("SuppressionOptions"),
        "GET /account": () => json(200, {
            DedicatedIpAutoWarmupEnabled: true,
            EnforcementStatus: "HEALTHY",
            ProductionAccessEnabled: false,
            SendQuota: { Max24HourSend: 200, MaxSendRate: 1, SentLast24Hours: st.sent.length },
            SendingEnabled: true,
        }),
    } };
});

/** A Price List product of AmazonSES, as GetProducts lists it. */
function product(usagetype: string, operation: string, usd: string): string {
    return JSON.stringify({
        product: { productFamily: "Sending Email", attributes: { usagetype, operation, regionCode: "us-east-1" } },
        terms: { OnDemand: { "T1": { priceDimensions: { "D1": { pricePerUnit: { USD: usd } } } } } },
    });
}

/** Answers the AWS Price List API with SES's us-east-1 prices. */
export function pricing(t: Test): void {
    t.http.handle(`POST ${PRICING}/`, () => json(200, {
        FormatVersion: "aws_v1",
        PriceList: [
            product("USE1-Recipients", "Send", "0.0001000000"),
            product("AttachmentsSize-Bytes", "Send", "0.1200000000"),
            product("USE1-DIP-Hours", "Lease", "24.9500000000"),
            product("USE1-Message", "Receive", "0.0001000000"),
        ],
    }));
}
