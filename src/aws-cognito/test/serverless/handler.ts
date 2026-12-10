// A customers API as a Lambda function behind an HTTP API with a Cognito
// JWT authorizer, written the way an app's own handler would be: middleware
// composed around a small route.
//
//   POST /api/customers   admins (cognito:groups has admin) or a client with
//                         the customers/write scope; Idempotency-Key header
//   GET  /api/customers   anyone signed in: how many customers there are
//
// Built by build.sh into dist/index.js (for the zip function, stored as a
// Monk blob) and an image (for the container function). The AWS SDK is in
// the Lambda runtime and base image, so it is left out of the bundle.
import { randomUUID } from "node:crypto";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DeleteCommand, DynamoDBDocumentClient, GetCommand, PutCommand, ScanCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";

const db = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const CUSTOMERS = process.env.CUSTOMERS_TABLE!;
const IDEMPOTENCY = process.env.IDEMPOTENCY_TABLE!;
const FLAVOR = process.env.FLAVOR ?? "zip";

interface Event {
    rawPath: string;
    headers?: Record<string, string>;
    body?: string;
    isBase64Encoded?: boolean;
    requestContext: {
        requestId: string;
        http: { method: string };
        authorizer?: { jwt?: { claims?: Record<string, string> } };
    };
}

interface Result {
    statusCode: number;
    headers?: Record<string, string>;
    body: string;
}

interface Ctx {
    correlationId: string;
    /** Who is calling: a user's sub, or an M2M client's ID. */
    caller: string;
    roles: string[];
    scopes: string[];
}

type Handler = (event: Event, ctx: Ctx) => Promise<Result>;
type Middleware = (next: Handler) => Handler;

class HttpError extends Error {
    constructor(readonly status: number, message: string) {
        super(message);
    }
}

function json(statusCode: number, body: unknown): Result {
    return { statusCode, headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
}

function header(event: Event, name: string): string | undefined {
    return event.headers?.[name.toLowerCase()];
}

const compose = (...middleware: Middleware[]) => (handler: Handler): Handler =>
    middleware.reduceRight((next, m) => m(next), handler);

/** Takes the caller's correlation ID, or makes one, and returns it. */
const withCorrelation: Middleware = (next) => async (event, ctx) => {
    ctx.correlationId = header(event, "x-correlation-id") ?? event.requestContext.requestId ?? randomUUID();
    const result = await next(event, ctx);
    result.headers = { ...result.headers, "x-correlation-id": ctx.correlationId, "x-handler-flavor": FLAVOR };
    return result;
};

/** Turns errors into JSON answers that carry the correlation ID. */
const withErrorHandling: Middleware = (next) => async (event, ctx) => {
    try {
        return await next(event, ctx);
    } catch (e) {
        if (e instanceof HttpError) return json(e.status, { error: e.message, correlation_id: ctx.correlationId });
        console.error(JSON.stringify({ correlation_id: ctx.correlationId, error: String(e) }));
        return json(500, { error: "internal error", correlation_id: ctx.correlationId });
    }
};

/**
 * Reads the caller from the claims the API's JWT authorizer checked, and
 * lets through those in one of roles (Cognito groups) or with one of
 * scopes. A request without claims never got past the authorizer.
 */
const withAuth = (opts: { roles?: string[]; scopes?: string[] }): Middleware => (next) => async (event, ctx) => {
    const claims = event.requestContext.authorizer?.jwt?.claims;
    if (!claims) throw new HttpError(401, "not signed in");
    // HTTP APIs pass list claims as "[admin staff]".
    ctx.roles = (claims["cognito:groups"] ?? "").replace(/^\[|\]$/g, "").split(/[\s,]+/).filter(Boolean);
    ctx.scopes = (claims.scope ?? "").split(" ").filter(Boolean);
    ctx.caller = claims.sub ?? claims.client_id ?? "unknown";
    const roles = opts.roles ?? [];
    const scopes = opts.scopes ?? [];
    if (roles.length === 0 && scopes.length === 0) return next(event, ctx);
    if (roles.some((r) => ctx.roles.includes(r)) || scopes.some((s) => ctx.scopes.includes(s))) return next(event, ctx);
    throw new HttpError(403, `needs role ${roles.join(" or ")}${scopes.length ? ` or scope ${scopes.join(" or ")}` : ""}`);
};

/**
 * Answers a request sent again with the same Idempotency-Key as the first
 * time, without running it again. Keys are kept per caller for a day (the
 * table's TTL removes them).
 */
const withIdempotency: Middleware = (next) => async (event, ctx) => {
    const key = header(event, "idempotency-key");
    if (!key) return next(event, ctx);
    const id = `${ctx.caller}#${key}`;
    try {
        await db.send(new PutCommand({
            TableName: IDEMPOTENCY,
            Item: { id, status: "IN_PROGRESS", expires_at: Math.floor(Date.now() / 1000) + 86400 },
            ConditionExpression: "attribute_not_exists(id)",
        }));
    } catch (e) {
        if ((e as { name?: string }).name !== "ConditionalCheckFailedException") throw e;
        const seen = (await db.send(new GetCommand({ TableName: IDEMPOTENCY, Key: { id }, ConsistentRead: true }))).Item;
        if (seen?.status === "COMPLETED") {
            const result = seen.result as Result;
            return { ...result, headers: { ...result.headers, "idempotent-replay": "true" } };
        }
        throw new HttpError(409, "a request with this Idempotency-Key is still being handled");
    }
    let result: Result;
    try {
        result = await next(event, ctx);
    } catch (e) {
        // It failed: let the client try again with the same key.
        await db.send(new DeleteCommand({ TableName: IDEMPOTENCY, Key: { id } }));
        throw e;
    }
    if (result.statusCode >= 500) {
        await db.send(new DeleteCommand({ TableName: IDEMPOTENCY, Key: { id } }));
        return result;
    }
    await db.send(new UpdateCommand({
        TableName: IDEMPOTENCY,
        Key: { id },
        UpdateExpression: "SET #s = :done, #r = :result",
        ExpressionAttributeNames: { "#s": "status", "#r": "result" },
        ExpressionAttributeValues: { ":done": "COMPLETED", ":result": result },
    }));
    return result;
};

const createCustomer: Handler = async (event, ctx) => {
    let input: { name?: unknown; email?: unknown };
    try {
        const raw = event.isBase64Encoded ? Buffer.from(event.body ?? "", "base64").toString() : event.body ?? "";
        input = JSON.parse(raw || "{}");
    } catch {
        throw new HttpError(400, "body is not JSON");
    }
    if (typeof input.name !== "string" || !input.name) throw new HttpError(400, "name is required");
    if (typeof input.email !== "string" || !input.email.includes("@")) throw new HttpError(400, "email is required");
    const customer = { id: randomUUID(), name: input.name, email: input.email, created_by: ctx.caller, created_at: new Date().toISOString() };
    await db.send(new PutCommand({ TableName: CUSTOMERS, Item: customer, ConditionExpression: "attribute_not_exists(id)" }));
    return json(201, customer);
};

const countCustomers: Handler = async () => {
    let count = 0;
    let start: Record<string, unknown> | undefined;
    do {
        const page = await db.send(new ScanCommand({ TableName: CUSTOMERS, Select: "COUNT", ExclusiveStartKey: start, ConsistentRead: true }));
        count += page.Count ?? 0;
        start = page.LastEvaluatedKey;
    } while (start);
    return json(200, { count });
};

const post = compose(withCorrelation, withErrorHandling, withAuth({ roles: ["admin"], scopes: ["customers/write"] }), withIdempotency)(createCustomer);
const get = compose(withCorrelation, withErrorHandling, withAuth({}))(countCustomers);
const notFound = compose(withCorrelation, withErrorHandling)(async () => { throw new HttpError(404, "no such route"); });

export const handler = async (event: Event): Promise<Result> => {
    const ctx: Ctx = { correlationId: "", caller: "", roles: [], scopes: [] };
    const method = event.requestContext.http.method;
    if (event.rawPath.endsWith("/api/customers")) {
        if (method === "POST") return post(event, ctx);
        if (method === "GET") return get(event, ctx);
    }
    return notFound(event, ctx);
};
