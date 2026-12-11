// A fake Lambda API for the aws-lambda package's tests: functions (create,
// read, code and configuration updates, delete), function resource policies
// (AddPermission, RemovePermission, GetPolicy) and invocations.
import { fakeApi, json, text, Request, Response } from "monk/test";

export const LAMBDA = "https://lambda.us-east-1.amazonaws.com";

/** What a fake function does with an event. */
export type Handler = (event: any) => { error?: string; body: string };

export interface LambdaState {
    /** functions that exist, by name, with what they do */
    functions: Map<string, Handler>;
    /** function name (with :qualifier when given) -> statements */
    policies: Map<string, any[]>;
    /** every invocation that ran */
    invocations: { name: string; event: any; type: string; qualifier?: string }[];
    /** functions still being created: invoking them is refused this many more times */
    pending: Map<string, number>;
    /** configurations of functions made through the API, by name */
    configs: Map<string, any>;
    /** code uploads (CreateFunction and UpdateFunctionCode), in order */
    uploads: { name: string; zip: string }[];
    /** every call that changed a function or a policy: "POST /2015-03-31/functions/x/policy", ... */
    changes: string[];
}

/** A stand-in for the SHA-256 Lambda reports of a ZIP. */
function digest(zip: string): string {
    let h = 5381;
    for (let i = 0; i < zip.length; i++) h = ((h * 33) ^ zip.charCodeAt(i)) >>> 0;
    return `sha-${h.toString(16)}`;
}

function error(status: number, type: string, message: string): Response {
    return json(status, { Type: "User", message }, { "x-amzn-ErrorType": type });
}

function param(req: Request, name: string): string {
    const v = req.params[name];
    try {
        return decodeURIComponent(v);
    } catch (_e) {
        return v;
    }
}

function fnName(raw: string): string {
    const p = raw.split(":");
    return p.length >= 7 && p[0] === "arn" ? p[6] : raw;
}

function policyKey(req: Request, name: string): string {
    const q = req.query.Qualifier;
    return q ? `${name}:${q}` : name;
}

const ARN = (n: string) => `arn:aws:lambda:us-east-1:123456789012:function:${n}`;

export const lambda = fakeApi<LambdaState>(LAMBDA, () => {
    const st: LambdaState = {
        functions: new Map<string, Handler>([
            ["migrate", (event) => ({ body: JSON.stringify({ migrated: true, steps: event?.steps ?? 0 }) })],
            ["broken", () => ({ error: "Unhandled", body: JSON.stringify({ errorType: "Error", errorMessage: "boom" }) })],
            ["pre-signup", () => ({ body: "{}" })],
        ]),
        policies: new Map(),
        invocations: [],
        pending: new Map(),
        configs: new Map(),
        uploads: [],
        changes: [],
    };
    const notFound = (n: string) => error(404, "ResourceNotFoundException", `Function not found: ${ARN(n)}`);
    const changing = (h: (req: Request) => Response) => (req: Request) => {
        st.changes.push(`${req.method} ${req.path}`);
        return h(req);
    };
    return { state: st, routes: {
        "GET /2015-03-31/functions/:fn": (req) => {
            const n = fnName(param(req, "fn"));
            if (!st.functions.has(n)) return notFound(n);
            const c = st.configs.get(n);
            if (c) return json(200, { Configuration: c, Code: { RepositoryType: "S3", Location: "https://example.invalid/code.zip" }, Tags: c.Tags ?? {} });
            return json(200, { Configuration: { FunctionName: n, FunctionArn: ARN(n), State: "Active", LastUpdateStatus: "Successful", Runtime: "nodejs20.x" } });
        },
        "POST /2015-03-31/functions": changing((req) => {
            const b = req.json();
            if (st.functions.has(b.FunctionName)) return error(409, "ResourceConflictException", `Function already exist: ${b.FunctionName}`);
            if (!b.Code?.ZipFile && !b.Code?.ImageUri) return error(400, "InvalidParameterValueException", "Code is required");
            const c: any = {
                FunctionName: b.FunctionName, FunctionArn: ARN(b.FunctionName), Runtime: b.Runtime, Handler: b.Handler, Role: b.Role,
                MemorySize: b.MemorySize ?? 128, Timeout: b.Timeout ?? 3, PackageType: b.PackageType ?? "Zip",
                CodeSha256: digest(b.Code.ZipFile ?? b.Code.ImageUri), CodeSize: (b.Code.ZipFile ?? "").length,
                State: "Active", LastUpdateStatus: "Successful", Version: "$LATEST", Tags: b.Tags,
            };
            st.configs.set(b.FunctionName, c);
            st.functions.set(b.FunctionName, (event) => ({ body: JSON.stringify({ got: event }) }));
            if (b.Code.ZipFile) st.uploads.push({ name: b.FunctionName, zip: b.Code.ZipFile });
            const { Tags: _t, ...shown } = c;
            return json(201, shown);
        }),
        "PUT /2015-03-31/functions/:fn/code": changing((req) => {
            const n = fnName(param(req, "fn"));
            const c = st.configs.get(n);
            if (!c) return notFound(n);
            const b = req.json();
            if (!b.ZipFile && !b.ImageUri) return error(400, "InvalidParameterValueException", "ZipFile or ImageUri is required");
            c.CodeSha256 = digest(b.ZipFile ?? b.ImageUri);
            c.CodeSize = (b.ZipFile ?? "").length;
            if (b.ZipFile) st.uploads.push({ name: n, zip: b.ZipFile });
            const { Tags: _t, ...shown } = c;
            return json(200, shown);
        }),
        "PUT /2015-03-31/functions/:fn/configuration": changing((req) => {
            const n = fnName(param(req, "fn"));
            const c = st.configs.get(n);
            if (!c) return notFound(n);
            const b = req.json();
            for (const k of ["Runtime", "Handler", "Role", "MemorySize", "Timeout", "Description", "Environment"]) {
                if (b[k] !== undefined) c[k] = b[k];
            }
            const { Tags: _t, ...shown } = c;
            return json(200, shown);
        }),
        "DELETE /2015-03-31/functions/:fn": changing((req) => {
            const n = fnName(param(req, "fn"));
            if (!st.functions.has(n)) return notFound(n);
            st.functions.delete(n);
            st.configs.delete(n);
            st.policies.delete(n);
            return text(204, "");
        }),
        "GET /2015-03-31/functions/:fn/policy": (req) => {
            const n = fnName(param(req, "fn"));
            if (!st.functions.has(n)) return notFound(n);
            const list = st.policies.get(policyKey(req, n)) ?? [];
            if (list.length === 0) return error(404, "ResourceNotFoundException", "The resource you requested does not exist.");
            return json(200, { Policy: JSON.stringify({ Version: "2012-10-17", Id: "default", Statement: list }), RevisionId: "r1" });
        },
        "POST /2015-03-31/functions/:fn/policy": changing((req) => {
            const n = fnName(param(req, "fn"));
            if (!st.functions.has(n)) return notFound(n);
            const b = req.json();
            if (!b.StatementId || !b.Action || !b.Principal) return error(400, "InvalidParameterValueException", "StatementId, Action and Principal are required");
            const key = policyKey(req, n);
            const list = st.policies.get(key) ?? [];
            if (list.some((s) => s.Sid === b.StatementId)) {
                return error(409, "ResourceConflictException", `The statement id (${b.StatementId}) provided already exists. Please provide a new statement id, or remove the existing statement.`);
            }
            const s: any = {
                Sid: b.StatementId, Effect: "Allow",
                Principal: /^\d+$/.test(b.Principal) ? { AWS: `arn:aws:iam::${b.Principal}:root` } : { Service: b.Principal },
                Action: b.Action,
                Resource: ARN(key),
            };
            const cond: any = {};
            if (b.SourceArn) cond.ArnLike = { "AWS:SourceArn": b.SourceArn };
            if (b.SourceAccount) cond.StringEquals = { "AWS:SourceAccount": b.SourceAccount };
            if (b.PrincipalOrgID) cond.StringEquals = { ...(cond.StringEquals ?? {}), "aws:PrincipalOrgID": b.PrincipalOrgID };
            if (Object.keys(cond).length > 0) s.Condition = cond;
            list.push(s);
            st.policies.set(key, list);
            return json(201, { Statement: JSON.stringify(s) });
        }),
        "DELETE /2015-03-31/functions/:fn/policy/:sid": changing((req) => {
            const n = fnName(param(req, "fn"));
            if (!st.functions.has(n)) return notFound(n);
            const list = st.policies.get(policyKey(req, n)) ?? [];
            const sid = param(req, "sid");
            const at = list.findIndex((s) => s.Sid === sid);
            if (at < 0) return error(404, "ResourceNotFoundException", "No policy is associated with the given resource.");
            list.splice(at, 1);
            return json(204, {});
        }),
        "POST /2015-03-31/functions/:fn/invocations": (req) => {
            const n = fnName(param(req, "fn"));
            const handler = st.functions.get(n);
            if (!handler) return notFound(n);
            const left = st.pending.get(n) ?? 0;
            if (left > 0) {
                st.pending.set(n, left - 1);
                return error(409, "ResourceConflictException", "The operation cannot be performed at this time. The function is currently in the following state: Pending");
            }
            let event: any;
            try {
                event = JSON.parse(req.body || "null");
            } catch (_e) {
                return error(400, "InvalidRequestContentException", "Could not parse request body into json");
            }
            const type = req.headers["X-Amz-Invocation-Type"] ?? "RequestResponse";
            st.invocations.push({ name: n, event, type, qualifier: req.query.Qualifier });
            if (type === "Event") return text(202, "", { "X-Amz-Executed-Version": "$LATEST" });
            const out = handler(event);
            const headers: Record<string, string> = { "X-Amz-Executed-Version": req.query.Qualifier ?? "$LATEST" };
            if (out.error) headers["X-Amz-Function-Error"] = out.error;
            return text(200, out.body, headers);
        },
    } };
});
