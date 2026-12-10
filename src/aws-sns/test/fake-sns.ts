// A fake SNS Query API for the aws-sns package's tests: topics, their tags
// and attributes, subscriptions and publishes, answered in SNS's XML. Every
// call is a form-encoded POST to / told apart by its Action. Email and
// HTTP/HTTPS subscriptions stay pending until confirmed with the token
// "token-<n>", as their endpoint would; others are confirmed at once.
import { fakeApi, Request, Response } from "monk/test";

export const SNS = "https://sns.us-east-1.amazonaws.com";
const ACCOUNT = "123456789012";

export interface FakeTopic {
    arn: string;
    name: string;
    attributes: Record<string, string>;
    tags: Record<string, string>;
}

export interface FakeSubscription {
    arn: string;
    topic: string;
    protocol: string;
    endpoint: string;
    attributes: Record<string, string>;
    pending: boolean;
    n: number;
}

export interface SNSState {
    topics: Map<string, FakeTopic>; // by ARN
    subscriptions: Map<string, FakeSubscription>; // by ARN
    /** Messages published, by topic ARN. */
    published: { topic: string; message: string; subject?: string; group?: string; dedup?: string }[];
    /** How many items a List* page holds. */
    pageSize: number;
    next: number;
    /** The calls that changed something, in order: "CreateTopic orders", ... */
    changes: string[];
}

/** The form body of a Query API request. */
export function form(req: Request): Record<string, string> {
    const out: Record<string, string> = {};
    for (const pair of req.body.split("&")) {
        if (!pair) continue;
        const at = pair.indexOf("=");
        const k = decodeURIComponent((at < 0 ? pair : pair.slice(0, at)).replace(/\+/g, " "));
        out[k] = at < 0 ? "" : decodeURIComponent(pair.slice(at + 1).replace(/\+/g, " "));
    }
    return out;
}

function esc(s: string): string {
    return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** A successful answer, laid out as SNS lays it out. */
export function ok(action: string, result: string): Response {
    return {
        status: 200,
        headers: { "Content-Type": "text/xml" },
        body: `<${action}Response xmlns="http://sns.amazonaws.com/doc/2010-03-31/">\n` +
            (result ? `  <${action}Result>\n${result}\n  </${action}Result>\n` : "") +
            `  <ResponseMetadata>\n    <RequestId>r-1</RequestId>\n  </ResponseMetadata>\n</${action}Response>\n`,
    };
}

/** An error answer, laid out as SNS lays it out. */
export function fail(status: number, code: string, message: string): Response {
    return {
        status,
        headers: { "Content-Type": "text/xml" },
        body: `<ErrorResponse xmlns="http://sns.amazonaws.com/doc/2010-03-31/">\n  <Error>\n    <Type>Sender</Type>\n    <Code>${code}</Code>\n    <Message>${esc(message)}</Message>\n  </Error>\n  <RequestId>r-1</RequestId>\n</ErrorResponse>\n`,
    };
}

function entries(p: Record<string, string>, name: string): Record<string, string> {
    const out: Record<string, string> = {};
    for (let i = 1; p[`${name}.entry.${i}.key`] !== undefined; i++) out[p[`${name}.entry.${i}.key`]] = p[`${name}.entry.${i}.value`] ?? "";
    return out;
}

function tagsOf(p: Record<string, string>): Record<string, string> {
    const out: Record<string, string> = {};
    for (let i = 1; p[`Tags.member.${i}.Key`] !== undefined; i++) out[p[`Tags.member.${i}.Key`]] = p[`Tags.member.${i}.Value`] ?? "";
    return out;
}

function attributeXml(attrs: Record<string, string>): string {
    return `    <Attributes>\n${Object.entries(attrs).map(([k, v]) => `      <entry>\n        <key>${k}</key>\n        <value>${esc(v)}</value>\n      </entry>\n`).join("")}    </Attributes>`;
}

/** A page of items, and the NextToken for the next one. */
function page<T>(s: SNSState, items: T[], token: string | undefined): { items: T[]; next?: string } {
    const from = token ? parseInt(token.replace("page-", ""), 10) : 0;
    const items2 = items.slice(from, from + s.pageSize);
    return { items: items2, next: from + s.pageSize < items.length ? `page-${from + s.pageSize}` : undefined };
}

function subscriptionMember(x: FakeSubscription): string {
    return `      <member>\n        <TopicArn>${x.topic}</TopicArn>\n        <Protocol>${x.protocol}</Protocol>\n        <SubscriptionArn>${x.pending ? "PendingConfirmation" : x.arn}</SubscriptionArn>\n        <Owner>${ACCOUNT}</Owner>\n        <Endpoint>${esc(x.endpoint)}</Endpoint>\n      </member>\n`;
}

const PENDING_PROTOCOLS = ["http", "https", "email", "email-json"];

function call(s: SNSState, req: Request): Response {
    const p = form(req);
    const action = p.Action;
    const topic = p.TopicArn !== undefined ? s.topics.get(p.TopicArn) : undefined;
    const noTopic = () => fail(404, "NotFound", "Topic does not exist");
    const sub = p.SubscriptionArn !== undefined ? s.subscriptions.get(p.SubscriptionArn) : undefined;
    const noSub = () => fail(404, "NotFound", "Subscription does not exist");
    switch (action) {
        case "ListTopics": {
            const { items, next } = page(s, [...s.topics.values()], p.NextToken);
            return ok(action, `    <Topics>\n${items.map((t) => `      <member>\n        <TopicArn>${t.arn}</TopicArn>\n      </member>\n`).join("")}    </Topics>` +
                (next ? `\n    <NextToken>${next}</NextToken>` : ""));
        }
        case "CreateTopic": {
            const name = p.Name;
            const attrs = entries(p, "Attributes");
            if (!/^[a-zA-Z0-9_-]+(\.fifo)?$/.test(name ?? "")) return fail(400, "InvalidParameter", "Invalid parameter: Topic Name");
            if (name.endsWith(".fifo") !== (attrs.FifoTopic === "true")) return fail(400, "InvalidParameter", "Invalid parameter: Fifo Topic names must end with .fifo and Standard Topic cannot end with .fifo");
            const arn = `arn:aws:sns:us-east-1:${ACCOUNT}:${name}`;
            const old = s.topics.get(arn);
            if (old) {
                for (const [k, v] of Object.entries(attrs)) {
                    if (old.attributes[k] !== v) return fail(400, "InvalidParameter", "Invalid parameter: Attributes Reason: Topic already exists with different attributes");
                }
                return ok(action, `    <TopicArn>${arn}</TopicArn>`);
            }
            s.topics.set(arn, { arn, name, attributes: { ...attrs }, tags: tagsOf(p) });
            s.changes.push(`CreateTopic ${name}`);
            return ok(action, `    <TopicArn>${arn}</TopicArn>`);
        }
        case "GetTopicAttributes": {
            if (!topic) return noTopic();
            const subs = [...s.subscriptions.values()].filter((x) => x.topic === topic.arn);
            const attrs: Record<string, string> = Object.assign({
                TopicArn: topic.arn,
                Owner: ACCOUNT,
                SubscriptionsConfirmed: String(subs.filter((x) => !x.pending).length),
                SubscriptionsPending: String(subs.filter((x) => x.pending).length),
                SubscriptionsDeleted: "0",
                Policy: `{"Version":"2008-10-17","Id":"__default_policy_ID","Statement":[]}`,
                EffectiveDeliveryPolicy: `{"http":{"defaultHealthyRetryPolicy":{"numRetries":3}}}`,
            } as Record<string, string>, topic.attributes);
            if (attrs.FifoTopic === "true" && !("ContentBasedDeduplication" in attrs)) attrs["ContentBasedDeduplication"] = "false";
            if (!("DisplayName" in attrs)) attrs["DisplayName"] = "";
            return ok(action, attributeXml(attrs));
        }
        case "SetTopicAttributes":
            if (!topic) return noTopic();
            if (p.AttributeName === "FifoTopic") return fail(400, "InvalidParameter", "Invalid parameter: AttributeName");
            topic.attributes[p.AttributeName] = p.AttributeValue ?? "";
            s.changes.push(`SetTopicAttributes ${topic.name} ${p.AttributeName}`);
            return ok(action, "");
        case "DeleteTopic":
            if (!topic) return noTopic();
            s.topics.delete(topic.arn);
            for (const x of [...s.subscriptions.values()]) if (x.topic === topic.arn) s.subscriptions.delete(x.arn);
            s.changes.push(`DeleteTopic ${topic.name}`);
            return ok(action, "");
        case "ListTagsForResource": {
            const t = s.topics.get(p.ResourceArn);
            if (!t) return fail(404, "ResourceNotFound", "Resource does not exist");
            return ok(action, `    <Tags>\n${Object.entries(t.tags).map(([k, v]) => `      <member>\n        <Key>${esc(k)}</Key>\n        <Value>${esc(v)}</Value>\n      </member>\n`).join("")}    </Tags>`);
        }
        case "TagResource": {
            const t = s.topics.get(p.ResourceArn);
            if (!t) return fail(404, "ResourceNotFound", "Resource does not exist");
            Object.assign(t.tags, tagsOf(p));
            return ok(action, "");
        }
        case "UntagResource": {
            const t = s.topics.get(p.ResourceArn);
            if (!t) return fail(404, "ResourceNotFound", "Resource does not exist");
            for (let i = 1; p[`TagKeys.member.${i}`] !== undefined; i++) delete t.tags[p[`TagKeys.member.${i}`]];
            return ok(action, "");
        }
        case "Subscribe": {
            if (!topic) return noTopic();
            const attrs = entries(p, "Attributes");
            let x = [...s.subscriptions.values()].find((y) => y.topic === topic.arn && y.protocol === p.Protocol && y.endpoint === p.Endpoint);
            if (x) {
                for (const [k, v] of Object.entries(attrs)) {
                    if ((x.attributes[k] ?? "") !== v) return fail(400, "InvalidParameter", "Invalid parameter: Attributes Reason: Subscription already exists with different attributes");
                }
            } else {
                const n = ++s.next;
                x = {
                    arn: `${topic.arn}:0000000${n}-aaaa-bbbb-cccc-dddddddddddd`,
                    topic: topic.arn,
                    protocol: p.Protocol,
                    endpoint: p.Endpoint,
                    attributes: attrs,
                    pending: PENDING_PROTOCOLS.indexOf(p.Protocol) >= 0,
                    n,
                };
                s.subscriptions.set(x.arn, x);
                s.changes.push(`Subscribe ${p.Protocol} ${p.Endpoint}`);
            }
            const shown = x.pending && p.ReturnSubscriptionArn !== "true" ? "pending confirmation" : x.arn;
            return ok(action, `    <SubscriptionArn>${shown}</SubscriptionArn>`);
        }
        case "ConfirmSubscription": {
            const x = [...s.subscriptions.values()].find((y) => `token-${y.n}` === p.Token && y.topic === p.TopicArn);
            if (!x) return fail(400, "InvalidParameter", "Invalid token");
            x.pending = false;
            s.changes.push(`ConfirmSubscription ${x.endpoint}`);
            return ok(action, `    <SubscriptionArn>${x.arn}</SubscriptionArn>`);
        }
        case "ListSubscriptionsByTopic": {
            if (!topic) return noTopic();
            const all = [...s.subscriptions.values()].filter((x) => x.topic === topic.arn);
            const { items, next } = page(s, all, p.NextToken);
            return ok(action, `    <Subscriptions>\n${items.map(subscriptionMember).join("")}    </Subscriptions>` + (next ? `\n    <NextToken>${next}</NextToken>` : ""));
        }
        case "GetSubscriptionAttributes":
            if (!sub) return noSub();
            return ok(action, attributeXml({
                Owner: ACCOUNT,
                RawMessageDelivery: "false",
                TopicArn: sub.topic,
                Endpoint: sub.endpoint,
                Protocol: sub.protocol,
                PendingConfirmation: String(sub.pending),
                ConfirmationWasAuthenticated: String(!sub.pending),
                SubscriptionArn: sub.arn,
                ...sub.attributes,
            }));
        case "SetSubscriptionAttributes":
            if (!sub) return noSub();
            if (sub.pending) return fail(400, "InvalidParameter", "Invalid parameter: SubscriptionArn");
            sub.attributes[p.AttributeName] = p.AttributeValue ?? "";
            s.changes.push(`SetSubscriptionAttributes ${p.AttributeName}`);
            return ok(action, "");
        case "Unsubscribe":
            if (!sub) return noSub();
            if (sub.pending) return fail(400, "InvalidParameter", "Invalid parameter: SubscriptionArn Reason: Cannot unsubscribe a subscription that is pending confirmation");
            s.subscriptions.delete(sub.arn);
            s.changes.push(`Unsubscribe ${sub.endpoint}`);
            return ok(action, "");
        case "Publish": {
            if (!topic) return noTopic();
            const fifo = topic.attributes.FifoTopic === "true";
            if (fifo && !p.MessageGroupId) return fail(400, "InvalidParameter", "Invalid parameter: The MessageGroupId parameter is required for FIFO topics");
            if (fifo && !p.MessageDeduplicationId && topic.attributes.ContentBasedDeduplication !== "true") {
                return fail(400, "InvalidParameter", "Invalid parameter: The topic should either have ContentBasedDeduplication enabled or MessageDeduplicationId provided explicitly");
            }
            s.published.push({ topic: topic.arn, message: p.Message, subject: p.Subject, group: p.MessageGroupId, dedup: p.MessageDeduplicationId });
            s.changes.push(`Publish ${topic.name}`);
            return ok(action, `    <MessageId>m-${++s.next}</MessageId>`);
        }
        case "AddPermission":
            if (!topic) return noTopic();
            s.changes.push(`AddPermission ${p.Label}`);
            return ok(action, "");
        case "RemovePermission":
            if (!topic) return noTopic();
            s.changes.push(`RemovePermission ${p.Label}`);
            return ok(action, "");
    }
    return fail(400, "InvalidAction", `Could not find operation ${action}`);
}

export const sns = fakeApi<SNSState>(SNS, () => {
    const st: SNSState = { topics: new Map(), subscriptions: new Map(), published: [], pageSize: 100, next: 0, changes: [] };
    return { state: st, routes: { "POST /": (req) => call(st, req) } };
});
