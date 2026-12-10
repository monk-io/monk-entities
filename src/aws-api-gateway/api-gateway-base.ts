import { MonkEntity } from "monkec/base";
import { retry, isRetryable, httpFailure } from "monkec/resilience";
import aws from "cloud/aws";
import cli from "cli";

export interface AWSAPIGatewayDefinition {
    region: string;
}

export interface AWSAPIGatewayState {
    existing?: boolean;
    api_id?: string;
    api_endpoint?: string;
}

type GatewayV2Response = Record<string, any> & {
    ApiId?: string;
    Name?: string;
    ProtocolType?: string;
    ApiEndpoint?: string;
    Items?: Array<Record<string, any>>;
};

/**
 * The AWS error type of a failed request (e.g. ConflictException,
 * ResourceConflictException); undefined for anything else.
 */
export function awsErrorType(err: unknown): string | undefined {
    const code = (err as any)?.code;
    return typeof code === "string" ? code : undefined;
}

/** Whether err says the thing asked for does not exist. */
export function isNotFound(err: unknown): boolean {
    return httpFailure(err)?.status === 404 || awsErrorType(err) === "NotFoundException" || awsErrorType(err) === "ResourceNotFoundException";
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

function headerValue(headers: Record<string, string> | undefined, name: string): string | undefined {
    for (const k of Object.keys(headers ?? {})) if (k.toLowerCase() === name) return headers![k];
    return undefined;
}

/**
 * Sends one signed request to an AWS REST-JSON API and returns its JSON.
 * Failures are thrown as errors monkec/resilience understands (status, kind)
 * with the AWS error type as code.
 */
function awsJsonRequest(label: string, service: string, region: string, method: string, path: string, body?: unknown): any {
    const host = service === "apigateway" ? `apigateway.${region}.amazonaws.com` : `${service}.${region}.amazonaws.com`;
    const url = `https://${host}${path}`;
    const options: any = { service, region, headers: {}, timeout: 30000 };
    if (body !== undefined) {
        options.headers["Content-Type"] = "application/json";
        options.body = JSON.stringify(body);
    }
    let response: any;
    if (method === "GET") {
        response = aws.get(url, options);
    } else if (method === "POST") {
        response = aws.post(url, options);
    } else if (method === "PUT") {
        response = aws.put(url, options);
    } else if (method === "DELETE") {
        response = aws.delete(url, options);
    } else if (method === "PATCH") {
        // The aws builtin has no patch(); do() is the only way to send PATCH.
        response = aws.do(url, { ...options, method: "PATCH" });
    } else {
        throw new Error(`Unsupported HTTP method: ${method}`);
    }
    if (!response || !response.statusCode) {
        throw failure(`${label} ${method} ${path} failed: ${response?.error ?? "no response"}`, "transport", 0, method, url, "", {});
    }
    const headers = response.headers ?? {};
    if (response.statusCode >= 300) {
        let message = "";
        let type = headerValue(headers, "x-amzn-errortype")?.split(":")[0];
        try {
            const parsed = JSON.parse(response.body || "{}");
            message = parsed.message ?? parsed.Message ?? "";
            type = type || parsed.__type || parsed.Type;
        } catch (_e) {
            message = `Raw response: ${(response.body || "").slice(0, 200)}`;
        }
        if (type && type.indexOf("#") >= 0) type = type.split("#").pop();
        throw failure(
            `${label} error: ${response.statusCode} ${response.status ?? ""}${message ? ` - ${message}` : ""}${type ? ` (${type})` : ""}`,
            "status", response.statusCode, method, url, response.body ?? "", headers, type,
        );
    }
    if (!response.body) return {};
    try {
        const parsed = JSON.parse(response.body);
        if (parsed === null || typeof parsed !== "object") throw new Error("not an object");
        return parsed;
    } catch (_e) {
        throw failure(`${label} ${method} ${path} answered with a body that is not JSON`, "malformed", response.statusCode, method, url, response.body, headers);
    }
}

export abstract class AWSAPIGatewayEntity<
    D extends AWSAPIGatewayDefinition,
    S extends AWSAPIGatewayState
> extends MonkEntity<D, S> {

    protected region!: string;

    protected override before(): void {
        this.region = this.definition.region;
    }

    /** Sends one request to the API Gateway V2 API. */
    protected makeV2Request(method: string, path: string, body?: any): GatewayV2Response {
        cli.output(`[aws-api-gateway] request ${method} ${path}`);
        if (body !== undefined) {
            cli.output(`[aws-api-gateway] body: ${JSON.stringify(body)}`);
        }
        return awsJsonRequest("AWS API Gateway V2 API", "apigateway", this.region, method, path, body) as GatewayV2Response;
    }

    /**
     * Sends a request to the API Gateway V2 API, retrying what is safe to
     * send again. idempotent marks a POST that is harmless to repeat.
     */
    protected v2(method: string, path: string, body?: any, idempotent = false): GatewayV2Response {
        const as = idempotent ? "PUT" : method;
        return retry(() => this.makeV2Request(method, path, body), {
            when: (e) => isRetryable(e, as),
            what: `${method} ${path}`,
            budgetMs: 30000,
        });
    }

    /** GETs a V2 path; null when it is not found. */
    protected v2Find(path: string): GatewayV2Response | null {
        try {
            return this.v2("GET", path);
        } catch (err) {
            if (isNotFound(err)) return null;
            throw err;
        }
    }

    /** All items of a paginated V2 list. */
    protected v2List(path: string): Array<Record<string, any>> {
        const out: Array<Record<string, any>> = [];
        let token: string | undefined;
        for (let page = 0; page < 50; page++) {
            const sep = path.indexOf("?") >= 0 ? "&" : "?";
            const res = this.v2("GET", token ? `${path}${sep}nextToken=${encodeURIComponent(token)}` : path);
            const items = (res.items || res.Items || []) as Array<Record<string, any>>;
            if (!Array.isArray(items)) {
                throw failure(`GET ${path} answered without a list of items`, "malformed", 200, "GET", path, "", {});
            }
            out.push(...items);
            token = res.nextToken || res.NextToken;
            if (!token) break;
        }
        return out;
    }

    /**
     * Sends a request to the Lambda API, retrying what is safe to send
     * again. idempotent marks a POST that is harmless to repeat. region
     * defaults to the API's.
     */
    protected lambda(method: string, path: string, body?: any, idempotent = false, region?: string): any {
        const as = idempotent ? "PUT" : method;
        return retry(() => awsJsonRequest("AWS Lambda API", "lambda", region || this.region, method, path, body), {
            when: (e) => isRetryable(e, as),
            what: `Lambda ${method} ${path}`,
            budgetMs: 30000,
        });
    }
}
