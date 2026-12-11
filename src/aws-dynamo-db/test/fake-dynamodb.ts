// A fake DynamoDB JSON API for the aws-dynamo-db package's tests: tables
// and their Time to Live. Every call is a POST to / told apart by its
// X-Amz-Target header. Tables keep their tags (ListTagsOfResource,
// TagResource, UntagResource). A table is ACTIVE from the second read on, and a
// TTL change finishes (ENABLING -> ENABLED) by the time it is read.
import { fakeApi, json, Request, Response } from "monk/test";

export const DYNAMODB = "https://dynamodb.us-east-1.amazonaws.com";

export interface FakeTable {
    name: string;
    status: string;
    reads: number;
    ttl: { status: string; attribute?: string };
    /** Point-in-time recovery: ENABLED or DISABLED. */
    pitr: string;
    tags: Record<string, string>;
}

export interface DynamoDBState {
    tables: Map<string, FakeTable>;
    /** When true, a TTL change soon after the last one is refused, as by DynamoDB within about an hour. */
    cooldown: boolean;
    /** Tables whose TTL was changed since cooldown was last cleared. */
    changed: Set<string>;
    /** The TTL changes made: "orders enable expires_at", ... */
    ttlChanges: string[];
    /** Every call that changes something: "CreateTable orders", ... */
    changes: string[];
}

/** Plants a table someone else made (its owner tag names another entity, or none). */
export function addTable(s: DynamoDBState, name: string, owner?: string): FakeTable {
    const t: FakeTable = { name, status: "ACTIVE", reads: 2, ttl: { status: "DISABLED" }, pitr: "DISABLED", tags: owner ? { "monk.io/owner": owner } : {} };
    s.tables.set(name, t);
    return t;
}

function tableOfArn(s: DynamoDBState, arn: string): FakeTable | undefined {
    return s.tables.get(String(arn ?? "").replace(/^.*:table\//, ""));
}

function error(type: string, message: string, status = 400): Response {
    return json(status, { __type: `com.amazonaws.dynamodb.v20120810#${type}`, message });
}

function header(req: Request, name: string): string {
    for (const k of Object.keys(req.headers ?? {})) if (k.toLowerCase() === name) return req.headers[k];
    return "";
}

function describe(t: FakeTable): any {
    return {
        TableName: t.name,
        TableStatus: t.status,
        TableArn: `arn:aws:dynamodb:us-east-1:123456789012:table/${t.name}`,
        BillingModeSummary: { BillingMode: "PAY_PER_REQUEST" },
    };
}

function call(s: DynamoDBState, req: Request): Response {
    const action = header(req, "x-amz-target").replace(/^DynamoDB_20120810\./, "");
    const b = req.json();
    const t = b.TableName ? s.tables.get(b.TableName) : undefined;
    const missing = () => error("ResourceNotFoundException", `Requested resource not found: Table: ${b.TableName} not found`);
    if (!/^(Describe|List)/.test(action)) s.changes.push(`${action} ${b.TableName ?? b.ResourceArn ?? ""}`);
    switch (action) {
        case "CreateTable": {
            if (t) return error("ResourceInUseException", `Table already exists: ${b.TableName}`);
            const tags: Record<string, string> = {};
            for (const tag of b.Tags ?? []) tags[tag.Key] = tag.Value;
            const nt: FakeTable = { name: b.TableName, status: "CREATING", reads: 0, ttl: { status: "DISABLED" }, pitr: "DISABLED", tags };
            s.tables.set(nt.name, nt);
            return json(200, { TableDescription: describe(nt) });
        }
        case "DescribeTable": {
            if (!t) return missing();
            t.reads++;
            if (t.status === "DELETING") {
                s.tables.delete(t.name);
                return missing();
            }
            if (t.reads >= 2 && t.status !== "ACTIVE") t.status = "ACTIVE";
            return json(200, { Table: describe(t) });
        }
        case "DeleteTable": {
            if (!t) return missing();
            t.status = "DELETING";
            return json(200, { TableDescription: describe(t) });
        }
        case "DescribeTimeToLive": {
            if (!t) return missing();
            // A change in progress is done by the time it is read.
            if (t.ttl.status === "ENABLING") t.ttl.status = "ENABLED";
            if (t.ttl.status === "DISABLING") t.ttl = { status: "DISABLED" };
            const out: any = { TimeToLiveStatus: t.ttl.status };
            if (t.ttl.attribute) out.AttributeName = t.ttl.attribute;
            return json(200, { TimeToLiveDescription: out });
        }
        case "UpdateTimeToLive": {
            if (!t) return missing();
            if (t.status !== "ACTIVE") return error("ResourceInUseException", `Table is being updated: ${t.name}`);
            const spec = b.TimeToLiveSpecification;
            const on = t.ttl.status === "ENABLED" || t.ttl.status === "ENABLING";
            if (spec.Enabled && on) return error("ValidationException", "TimeToLive is already enabled");
            if (!spec.Enabled && !on) return error("ValidationException", "TimeToLive is already disabled");
            if (s.cooldown && s.changed.has(t.name)) {
                return error("ValidationException", "Time to live has been modified multiple times within a fixed interval");
            }
            t.ttl = spec.Enabled ? { status: "ENABLING", attribute: spec.AttributeName } : { status: "DISABLING", attribute: spec.AttributeName };
            s.changed.add(t.name);
            s.ttlChanges.push(`${t.name} ${spec.Enabled ? "enable" : "disable"} ${spec.AttributeName}`);
            return json(200, { TimeToLiveSpecification: spec });
        }
        case "DescribeContinuousBackups":
            if (!t) return missing();
            return json(200, { ContinuousBackupsDescription: { ContinuousBackupsStatus: "ENABLED", PointInTimeRecoveryDescription: { PointInTimeRecoveryStatus: t.pitr } } });
        case "UpdateContinuousBackups": {
            if (!t) return missing();
            if (t.status !== "ACTIVE") return error("ContinuousBackupsUnavailableException", "Backups are being enabled for the table");
            t.pitr = b.PointInTimeRecoverySpecification?.PointInTimeRecoveryEnabled ? "ENABLED" : "DISABLED";
            return json(200, { ContinuousBackupsDescription: { ContinuousBackupsStatus: "ENABLED", PointInTimeRecoveryDescription: { PointInTimeRecoveryStatus: t.pitr } } });
        }
        case "UpdateTable":
            if (!t) return missing();
            return json(200, { TableDescription: describe(t) });
        case "ListTagsOfResource": {
            const tt = tableOfArn(s, b.ResourceArn);
            if (!tt) return error("ResourceNotFoundException", "Requested resource not found");
            return json(200, { Tags: Object.keys(tt.tags).map((k) => ({ Key: k, Value: tt.tags[k] })) });
        }
        case "TagResource": {
            const tt = tableOfArn(s, b.ResourceArn);
            if (!tt) return error("ResourceNotFoundException", "Requested resource not found");
            for (const tag of b.Tags ?? []) tt.tags[tag.Key] = tag.Value;
            return json(200, {});
        }
        case "UntagResource": {
            const tt = tableOfArn(s, b.ResourceArn);
            if (!tt) return error("ResourceNotFoundException", "Requested resource not found");
            for (const k of b.TagKeys ?? []) delete tt.tags[k];
            return json(200, {});
        }
        default:
            return error("UnknownOperationException", `unknown operation ${action}`);
    }
}

export const dynamodb = fakeApi<DynamoDBState>(DYNAMODB, () => {
    const st: DynamoDBState = { tables: new Map(), cooldown: false, changed: new Set(), ttlChanges: [], changes: [] };
    return { state: st, routes: { "POST /": (req) => call(st, req) } };
});
