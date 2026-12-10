/**
 * @fileoverview Small helpers for the AWS Lambda REST API that throw errors
 * monkec/resilience understands, shared by the permission and invocation
 * entities and the function's invoke action.
 */
import { retry, isRetryable, httpFailure } from "monkec/resilience";
import aws from "cloud/aws";

/** A Lambda API response. */
export interface LambdaCallResult {
    status: number;
    headers: Record<string, string>;
    body: string;
}

/** What invoking a function returned. */
export interface InvokeResult {
    /** HTTP status of the invoke call: 200 for RequestResponse, 202 for Event */
    status_code: number;
    /** Set when the function itself failed, e.g. Unhandled */
    function_error?: string;
    /** The version that ran */
    executed_version?: string;
    /** What the function returned, as sent */
    payload: string;
}

function failure(message: string, kind: string, status: number, method: string, url: string, body: string, headers: Record<string, string>, code?: string): any {
    const err: any = new Error(message);
    err.kind = kind;
    err.status = status;
    err.method = method;
    err.url = url;
    err.body = body;
    err.headers = headers;
    if (code) err.code = code;
    return err;
}

/** A response header by name in any case. */
export function headerValue(headers: Record<string, string> | undefined, name: string): string | undefined {
    const want = name.toLowerCase();
    for (const k of Object.keys(headers ?? {})) if (k.toLowerCase() === want) return headers![k];
    return undefined;
}

/** The AWS error type of a failed Lambda request, e.g. ResourceConflictException. */
export function lambdaErrorType(err: unknown): string | undefined {
    const code = (err as any)?.code;
    return typeof code === "string" ? code : undefined;
}

/** Whether err says the function, policy or statement does not exist. */
export function isNotFound(err: unknown): boolean {
    return httpFailure(err)?.status === 404 || lambdaErrorType(err) === "ResourceNotFoundException";
}

/**
 * Sends one signed request to the Lambda API. body is sent as given. Any
 * status of 300 or more is thrown.
 */
export function lambdaCall(region: string, method: string, path: string, body?: string, timeoutMs = 30000): LambdaCallResult {
    const url = `https://lambda.${region}.amazonaws.com${path}`;
    const options: any = { service: "lambda", region, headers: {}, timeout: timeoutMs };
    if (body !== undefined) {
        options.headers["Content-Type"] = "application/json";
        options.body = body;
    }
    let response: any;
    if (method === "GET") response = aws.get(url, options);
    else if (method === "POST") response = aws.post(url, options);
    else if (method === "PUT") response = aws.put(url, options);
    else if (method === "DELETE") response = aws.delete(url, options);
    else throw new Error(`Unsupported HTTP method: ${method}`);

    if (!response || !response.statusCode) {
        throw failure(`AWS Lambda ${method} ${path} failed: ${response?.error ?? "no response"}`, "transport", 0, method, url, "", {});
    }
    const headers = response.headers ?? {};
    if (response.statusCode >= 300) {
        let message = "";
        let type = headerValue(headers, "x-amzn-errortype")?.split(":")[0];
        try {
            const parsed = JSON.parse(response.body || "{}");
            message = parsed.message ?? parsed.Message ?? parsed.errorMessage ?? "";
            // Lambda names the error in x-amzn-ErrorType; its body's Type is
            // only "User" or "Service".
            type = type || parsed.__type;
        } catch (_e) {
            message = (response.body || "").slice(0, 200);
        }
        throw failure(
            `AWS Lambda API error: ${response.statusCode}${type ? ` ${type}` : ""}${message ? ` - ${message}` : ""}`,
            "status", response.statusCode, method, url, response.body ?? "", headers, type,
        );
    }
    return { status: response.statusCode, headers, body: response.body ?? "" };
}

/** Sends a JSON request and parses the JSON answer ({} when empty). */
export function lambdaJson(region: string, method: string, path: string, body?: unknown): any {
    const res = lambdaCall(region, method, path, body === undefined ? undefined : JSON.stringify(body));
    if (!res.body) return {};
    try {
        const parsed = JSON.parse(res.body);
        if (parsed === null || typeof parsed !== "object") throw new Error("not an object");
        return parsed;
    } catch (_e) {
        throw failure(`AWS Lambda ${method} ${path} answered with a body that is not JSON`, "malformed", res.status, method, path, res.body, res.headers);
    }
}

/**
 * Sends a JSON request, retrying what is safe to send again. idempotent
 * marks a POST that is harmless to repeat.
 */
export function lambdaSend(region: string, method: string, path: string, body?: unknown, idempotent = false): any {
    const as = idempotent ? "PUT" : method;
    return retry(() => lambdaJson(region, method, path, body), {
        when: (e) => isRetryable(e, as),
        what: `Lambda ${method} ${path}`,
        budgetMs: 30000,
    });
}

/**
 * Invokes a function once. The invoke is never sent again after a failure
 * that may have run the function; only refusals (rate limits, a function
 * still being created or updated) are retried.
 */
export function invokeFunction(
    region: string,
    functionName: string,
    payload: string,
    opts: { invocationType?: string; qualifier?: string; timeoutMs?: number } = {},
): InvokeResult {
    let path = `/2015-03-31/functions/${encodeURIComponent(functionName)}/invocations`;
    const query: string[] = [];
    if (opts.qualifier) query.push(`Qualifier=${encodeURIComponent(opts.qualifier)}`);
    if (query.length > 0) path += `?${query.join("&")}`;
    const res = retry(() => {
        const url = `https://lambda.${region}.amazonaws.com${path}`;
        const options: any = {
            service: "lambda",
            region,
            headers: {
                "Content-Type": "application/json",
                "X-Amz-Invocation-Type": opts.invocationType || "RequestResponse",
            },
            body: payload,
            timeout: opts.timeoutMs ?? 300000,
        };
        const response: any = aws.post(url, options);
        if (!response || !response.statusCode) {
            throw failure(`AWS Lambda invoke of ${functionName} failed: ${response?.error ?? "no response"}`, "transport", 0, "POST", url, "", {});
        }
        if (response.statusCode >= 300) {
            const headers = response.headers ?? {};
            let message = "";
            let type = headerValue(headers, "x-amzn-errortype")?.split(":")[0];
            try {
                const parsed = JSON.parse(response.body || "{}");
                message = parsed.message ?? parsed.Message ?? "";
                type = type || parsed.__type;
            } catch (_e) {
                message = (response.body || "").slice(0, 200);
            }
            throw failure(
                `AWS Lambda invoke of ${functionName} failed: ${response.statusCode}${type ? ` ${type}` : ""}${message ? ` - ${message}` : ""}`,
                "status", response.statusCode, "POST", url, response.body ?? "", headers, type,
            );
        }
        return response;
    }, {
        // A 409 means the function is not ready (Pending, update in progress):
        // Lambda refused the invoke without running it.
        when: (e) => isRetryable(e, "POST") || httpFailure(e)?.status === 409,
        what: `invoking ${functionName}`,
        budgetMs: 60000,
    });
    const headers = res.headers ?? {};
    // A synchronous invoke answers with the function's result as JSON;
    // anything else (a proxy's error page) is not Lambda's answer. The
    // function may have run, so this is not sent again.
    if (res.statusCode === 200 && res.body) {
        try {
            JSON.parse(res.body);
        } catch (_e) {
            throw failure(`AWS Lambda invoke of ${functionName} answered with a body that is not JSON`, "malformed", res.statusCode, "POST", path, res.body, headers);
        }
    }
    return {
        status_code: res.statusCode,
        function_error: headerValue(headers, "X-Amz-Function-Error") || undefined,
        executed_version: headerValue(headers, "X-Amz-Executed-Version") || undefined,
        payload: res.body ?? "",
    };
}

/** A statement of a function's resource policy, as GetPolicy returns it. */
export interface PolicyStatement {
    Sid?: string;
    Effect?: string;
    Principal?: any;
    Action?: string | string[];
    Resource?: string;
    Condition?: Record<string, Record<string, string>>;
}

/**
 * The statement with id sid of a function's resource policy; null when the
 * function, its policy or the statement does not exist.
 */
export function findPolicyStatement(region: string, functionName: string, sid: string, qualifier?: string): PolicyStatement | null {
    let path = `/2015-03-31/functions/${encodeURIComponent(functionName)}/policy`;
    if (qualifier) path += `?Qualifier=${encodeURIComponent(qualifier)}`;
    let res: any;
    try {
        res = lambdaSend(region, "GET", path);
    } catch (err) {
        if (isNotFound(err)) return null;
        throw err;
    }
    if (typeof res.Policy !== "string") {
        throw failure(`GetPolicy of ${functionName} answered without a policy`, "malformed", 200, "GET", path, "", {});
    }
    let policy: any;
    try {
        policy = JSON.parse(res.Policy);
    } catch (_e) {
        throw failure(`GetPolicy of ${functionName} answered with a policy that is not JSON`, "malformed", 200, "GET", path, res.Policy, {});
    }
    const statements: PolicyStatement[] = Array.isArray(policy?.Statement) ? policy.Statement : (policy?.Statement ? [policy.Statement] : []);
    return statements.find((s) => s.Sid === sid) ?? null;
}
