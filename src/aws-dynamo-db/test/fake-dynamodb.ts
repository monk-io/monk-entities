// A fake DynamoDB JSON API for the aws-dynamo-db package's tests: tables
// and their Time to Live. Every call is a POST to / told apart by its
// X-Amz-Target header. A table is ACTIVE from the second read on, and a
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
}

export interface DynamoDBState {
    tables: Map<string, FakeTable>;
    /** When true, a TTL change soon after the last one is refused, as by DynamoDB within about an hour. */
    cooldown: boolean;
    /** Tables whose TTL was changed since cooldown was last cleared. */
    changed: Set<string>;
    /** The TTL changes made: "orders enable expires_at", ... */
    ttlChanges: string[];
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
    switch (action) {
        case "CreateTable": {
            if (t) return error("ResourceInUseException", `Table already exists: ${b.TableName}`);
            const nt: FakeTable = { name: b.TableName, status: "CREATING", reads: 0, ttl: { status: "DISABLED" }, pitr: "DISABLED" };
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
        default:
            return error("UnknownOperationException", `unknown operation ${action}`);
    }
}

export const dynamodb = fakeApi<DynamoDBState>(DYNAMODB, () => {
    const st: DynamoDBState = { tables: new Map(), cooldown: false, changed: new Set(), ttlChanges: [] };
    return { state: st, routes: { "POST /": (req) => call(st, req) } };
});
