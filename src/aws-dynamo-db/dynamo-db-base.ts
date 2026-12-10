import { MonkEntity, action } from "monkec/base";
import aws from "cloud/aws";
import { retry, isRetryable } from "monkec/resilience";

// Re-export action decorator to avoid duplicate 'base' variable in compiled output
export { action };

export interface AWSDynamoDBDefinition {
    /** @description AWS region for the DynamoDB table */
    region: string;
}

export interface AWSDynamoDBState {
    /** @description Indicates if the table pre-existed before this entity managed it */
    existing?: boolean;
    /** @description Table name */
    table_name?: string;
    /** @description Table ARN */
    table_arn?: string;
    /** @description Current table status (e.g., ACTIVE) */
    table_status?: string;
}

export interface DynamoDBErrorResponse {
    __type: string;
    message?: string;
}

export abstract class AWSDynamoDBEntity<
    TDefinition extends AWSDynamoDBDefinition,
    TState extends AWSDynamoDBState
> extends MonkEntity<TDefinition, TState> {
    
    protected region!: string;

    protected override before(): void {
        // AWS credentials are already injected into the aws built-in module
        this.region = this.definition.region;
    }

    protected makeDynamoDBRequest(action: string, body: any): any {
        const url = `https://dynamodb.${this.region}.amazonaws.com/`;
        
        const options = {
            service: "dynamodb",
            region: this.region,
            headers: {
                "X-Amz-Target": `DynamoDB_20120810.${action}`,
                "Content-Type": "application/x-amz-json-1.0"
            },
            body: typeof body === 'string' ? body : JSON.stringify(body),
            timeout: 30
        };

        const fail = (message: string, kind: string, status: number, respBody: string, headers: Record<string, string>, code?: string): Error => {
            // Shaped as monkec/resilience's HttpFailure, so callers can tell how it failed.
            const err: any = new Error(`DynamoDB API request failed: ${message}`);
            err.kind = kind;
            err.status = status;
            err.method = "POST";
            err.url = url;
            err.body = respBody;
            err.headers = headers;
            if (code) err.code = code;
            return err;
        };

        let response;
        try {
            response = aws.post(url, options);
        } catch (error) {
            throw fail(error instanceof Error ? error.message : 'Unknown error', "transport", 0, "", {});
        }

        // No status: the request got no answer (timeout, reset), which is not a success.
        if (!response || !response.statusCode) {
            throw fail(`no response to ${action}${response?.error ? `: ${response.error}` : ""}`, "transport", 0, "", {});
        }

        if (response.statusCode >= 400) {
            let errorMessage = `DynamoDB API error: ${response.statusCode} ${response.status}`;
            let code: string | undefined;
            try {
                const errorBody: DynamoDBErrorResponse = JSON.parse(response.body);
                if (errorBody.message) {
                    errorMessage += ` - ${errorBody.message}`;
                }
                if (errorBody.__type) {
                    errorMessage += ` - Type: ${errorBody.__type}`;
                    code = errorBody.__type.split("#").pop();
                }
            } catch (parseError) {
                errorMessage += ` - Raw: ${response.body}`;
            }
            throw fail(errorMessage, "status", response.statusCode, response.body ?? "", response.headers ?? {}, code);
        }

        // Parse response body if present
        if (response.body) {
            try {
                return JSON.parse(response.body);
            } catch (error) {
                throw fail(`Failed to parse DynamoDB API response: ${error instanceof Error ? error.message : 'Unknown error'}`, "malformed", response.statusCode, response.body, response.headers ?? {});
            }
        }

        return response;
    }

    protected waitForTableStatus(tableName: string, targetStatus: string, maxAttempts: number = 30, delaySeconds: number = 5): void {
        for (let attempt = 1; attempt <= maxAttempts; attempt++) {
            try {
                const response = this.makeDynamoDBRequest("DescribeTable", {
                    TableName: tableName
                });

                const currentStatus = response.Table?.TableStatus;

                if (currentStatus === targetStatus) {
                    return;
                }

                if (currentStatus === "DELETING" && targetStatus !== "DELETING") {
                    throw new Error(`Table ${tableName} is being deleted`);
                }

                if (attempt < maxAttempts) {
                    sleep(delaySeconds * 1000);
                }
            } catch (error) {
                if (error instanceof Error && error.message.includes("ResourceNotFoundException")) {
                    if (targetStatus === "DELETING" || targetStatus === "DELETED") {
                        return;
                    }
                }
                throw error;
            }
        }

        throw new Error(`Table ${tableName} did not reach ${targetStatus} status within ${maxAttempts * delaySeconds} seconds`);
    }

    protected tableExists(tableName: string): boolean {
        try {
            const response = this.makeDynamoDBRequest("DescribeTable", {
                TableName: tableName
            });
            return !!response.Table;
        } catch (error) {
            if (error instanceof Error && error.message.includes("ResourceNotFoundException")) {
                return false;
            }
            throw error;
        }
    }

    protected getTableInfo(tableName: string): any {
        try {
            // A read: safe to send again when it fails without an answer.
            const response = retry(() => this.makeDynamoDBRequest("DescribeTable", {
                TableName: tableName
            }), { when: (e) => isRetryable(e, "GET"), what: `describing DynamoDB table ${tableName}`, budgetMs: 30000 });
            return response.Table;
        } catch (error) {
            if (error instanceof Error && error.message.includes("ResourceNotFoundException")) {
                return null;
            }
            throw error;
        }
    }
}

