/**
 * @fileoverview AWS Lambda Invocation entity: invokes a function once per
 * deploy (e.g. a database migration or seed) and keeps the result.
 */

// adoption: none, an invocation is an action run once per deploy, not a
// resource: there is nothing to find, own or adopt.

import { MonkEntity, action } from "monkec/base";
import cli from "cli";
import crypto from "crypto";
import { invokeFunction, InvokeResult } from "./lambda-api.ts";

/** The most of a function's response kept in state. */
const MAX_PAYLOAD_IN_STATE = 32 * 1024;

/**
 * Definition of a one-off Lambda invocation.
 * @interface InvocationDefinition
 */
export interface InvocationDefinition {
    /**
     * @description AWS region of the function
     * @example "us-east-1"
     */
    region: string;
    /**
     * @description Function name or ARN, e.g. from the function entity's state
     */
    function_name: string;
    /**
     * @description JSON event sent to the function
     * @default "{}"
     */
    payload?: string;
    /**
     * @description Version or alias to invoke
     */
    qualifier?: string;
    /**
     * @description RequestResponse waits for the function and keeps its response; Event only queues it
     * @default "RequestResponse"
     */
    invocation_type?: "RequestResponse" | "Event";
    /**
     * @description Whether a function error fails the deploy
     * @default true
     */
    fail_on_error?: boolean;
    /**
     * @description Any value; changing it invokes the function again (e.g. the function's code_sha256, to run after every code change)
     */
    trigger?: string;
    /**
     * @description How long to wait for the function, in seconds
     * @default 300
     */
    timeout_seconds?: number;
}

/**
 * State of a one-off Lambda invocation.
 * @interface InvocationState
 */
export interface InvocationState {
    /** @description Function invoked */
    function_name?: string;
    /** @description HTTP status of the invoke call (200, or 202 for Event) */
    status_code?: number;
    /** @description Set when the function failed, e.g. Unhandled */
    function_error?: string;
    /** @description What the function returned (truncated to 32 KiB) */
    response_payload?: string;
    /** @description Function version that ran */
    executed_version?: string;
    /** @description When the function was invoked (ISO 8601) */
    invoked_at?: string;
    /** @description Hash of what was invoked; the function is invoked again only when it changes */
    input_hash?: string;
}

/**
 * @description AWS Lambda Invocation entity.
 * Invokes a Lambda function once with a JSON payload when it is created, and again only when
 * its definition (payload, function, qualifier, trigger) changes. The result (status code,
 * function error, response payload) is kept in state. Useful for migrations, seeding and
 * other one-off deploy steps. Deleting it changes nothing in AWS.
 *
 * A failure that may have run the function (a timeout, a lost response) is not retried
 * within the step; the next reconcile invokes it again, so handlers should be idempotent.
 *
 * ## Secrets
 * - Reads: none (authenticated via AWS provider)
 * - Writes: none
 *
 * ## State Fields for Composition
 * - `state.status_code` - HTTP status of the invoke call
 * - `state.function_error` - Function error type, if it failed
 * - `state.response_payload` - The function's response
 *
 * ## Composing with Other Entities
 * Works with:
 * - `aws-lambda/lambda-function` - The function to invoke (wire `function_name` from its state)
 */
export class Invocation extends MonkEntity<InvocationDefinition, InvocationState> {

    static readonly readiness = { period: 5, initialDelay: 1, attempts: 6 };

    private inputHash(): string {
        const d = this.definition;
        return crypto.sha256(JSON.stringify({
            function_name: d.function_name,
            payload: this.payload(),
            qualifier: d.qualifier ?? "",
            invocation_type: d.invocation_type ?? "RequestResponse",
            trigger: d.trigger ?? "",
        }));
    }

    /** The payload, checked to be JSON. */
    private payload(): string {
        const raw = this.definition.payload;
        if (raw === undefined || raw === null || String(raw).trim() === "") return "{}";
        const text = typeof raw === "string" ? raw : JSON.stringify(raw);
        try {
            JSON.parse(text);
        } catch (e) {
            throw new Error(`payload is not valid JSON: ${(e as Error).message}`);
        }
        return text;
    }

    private invoke(): InvokeResult {
        const d = this.definition;
        const payload = this.payload();
        const type = d.invocation_type ?? "RequestResponse";
        if (type !== "RequestResponse" && type !== "Event") {
            throw new Error(`invocation_type must be RequestResponse or Event, not ${type}`);
        }
        cli.output(`Invoking ${d.function_name}${d.qualifier ? `:${d.qualifier}` : ""} (${type})`);
        const result = invokeFunction(d.region, d.function_name, payload, {
            invocationType: type,
            qualifier: d.qualifier,
            timeoutMs: (d.timeout_seconds ?? 300) * 1000,
        });
        const shown = result.payload.length > MAX_PAYLOAD_IN_STATE ? result.payload.slice(0, MAX_PAYLOAD_IN_STATE) : result.payload;

        this.state.function_name = d.function_name;
        this.state.status_code = result.status_code;
        this.state.function_error = result.function_error;
        this.state.response_payload = shown;
        this.state.executed_version = result.executed_version;
        this.state.invoked_at = new Date().toISOString();
        this.state.input_hash = this.inputHash();

        cli.output(`Status: ${result.status_code}${result.executed_version ? `, version ${result.executed_version}` : ""}`);
        if (result.payload) cli.output(`Response: ${shown}`);
        if (result.function_error) {
            cli.output(`Function error: ${result.function_error}`);
            if (d.fail_on_error !== false) {
                throw new Error(`Function ${d.function_name} failed (${result.function_error}): ${shown.slice(0, 1000)}`);
            }
        }
        return result;
    }

    override create(): void {
        this.invoke();
    }

    override update(): void {
        if (this.state.input_hash === this.inputHash() && this.state.status_code !== undefined) {
            cli.output("Nothing that affects the invocation changed; not invoking again");
            return;
        }
        this.invoke();
    }

    override delete(): void {
        // An invocation leaves nothing behind to remove.
    }

    override checkReadiness(): boolean {
        if (this.state.status_code === undefined) return false;
        return !this.state.function_error || this.definition.fail_on_error === false;
    }

    @action("invoke")
    invokeAgain(): void {
        this.invoke();
    }

    @action("get-result")
    getResult(): void {
        cli.output(JSON.stringify({
            function_name: this.state.function_name,
            status_code: this.state.status_code,
            function_error: this.state.function_error,
            executed_version: this.state.executed_version,
            invoked_at: this.state.invoked_at,
            response_payload: this.state.response_payload,
        }, null, 2));
    }
}
