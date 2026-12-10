// End-to-end: an on-demand table with an index and Time to Live, changed by
// an update, and an app wired to it, all run by Monk from e2e/table.yaml
// against the cluster's AWS credentials:
//
//   monk entity test --e2e src/aws-dynamo-db
//
// The table is deleted with the rest when the test ends.
import { e2e, expect } from "monk/e2e";
import { DynamoDBTable } from "../table.ts";

const TABLE = "aws-dynamo-db-e2e/table";

e2e("a table with an index and TTL is updated and serves an app", (c) => {
    c.load("e2e/table.yaml", { vars: { step: "created", ttl_attribute: "expires_at" } });
    c.run("aws-dynamo-db-e2e/stack");
    c.waitReady("aws-dynamo-db-e2e/stack", { timeout: 600 });

    const name = `monk-entities-test-${c.id}`;
    let table = c.entity(DynamoDBTable, TABLE);
    expect(table.ready).toBe(true);
    expect(table.state.table_name).toBe(name);
    expect(table.state.table_arn).toContain(`:table/${name}`);
    expect(table.state.table_status).toBe("ACTIVE");
    expect(table.state.existing ?? false).toBe(false);
    expect(table.state.ttl_attribute_name).toBe("expires_at");
    expect(["ENABLED", "ENABLING"]).toContain(table.state.ttl_status);

    // What another service would be given: the table's name and ARN.
    c.waitLogs("aws-dynamo-db-e2e/app", `table-name=${name} table-arn=${table.state.table_arn}`, { timeout: 300 });

    // Actions run on the cluster; what they print goes to monk do's
    // output, which c.do doesn't return, so here they must just succeed.
    c.do(TABLE, "get-table-details");
    c.do(TABLE, "list-tags");
    c.do(TABLE, "put-item", { item: JSON.stringify({ pk: { S: "user#1" }, sk: { S: "profile" }, owner: { S: "e2e" } }) });
    c.do(TABLE, "get-item", { key: JSON.stringify({ pk: { S: "user#1" }, sk: { S: "profile" } }) });
    c.do(TABLE, "scan-table", { limit: "10" });
    c.do(TABLE, "get-cost-estimate");
    c.do(TABLE, "costs");

    // An update: new tags, and TTL on another attribute. DynamoDB refuses
    // a TTL change within about an hour of the last one, as here, minutes
    // after it was enabled: the update must not fail for it, and the table
    // keeps the TTL it has until a later readiness check makes the change.
    // (A group's member is updated through the group, as monk update does.)
    c.load("e2e/table.yaml", { vars: { step: "updated", ttl_attribute: "valid_until" } });
    c.update("aws-dynamo-db-e2e/stack");
    c.waitReady("aws-dynamo-db-e2e/stack", { timeout: 300 });
    table = c.entity(DynamoDBTable, TABLE);
    expect(table.ready).toBe(true);
    expect(table.state.table_status).toBe("ACTIVE");
    expect(["DISABLING", "DISABLED", "ENABLING", "ENABLED"]).toContain(table.state.ttl_status);
    c.do(TABLE, "list-tags");
});
