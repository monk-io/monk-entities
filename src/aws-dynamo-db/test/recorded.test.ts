// A table's lifecycle against the real DynamoDB, replayed from
// test/recordings/ on plain runs. Record it again with:
//   set -a; . <file with AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY>; set +a
//   monk entity test --record --run recorded src/aws-dynamo-db
import { test, expect, Test } from "monk/test";
import { DynamoDBTable, DynamoDBTableDefinition } from "../table.ts";

const API = "https://dynamodb.us-east-1.amazonaws.com";

function live(t: Test) {
    t.recorded(API);
    t.provider("aws", {
        Access: t.env("AWS_ACCESS_KEY_ID", "AKIAEXAMPLE", { secret: true }),
        Secret: t.env("AWS_SECRET_ACCESS_KEY", "secret", { secret: true }),
    });
}

const TABLE: DynamoDBTableDefinition = {
    region: "us-east-1",
    table_name: "monk-entities-test-recorded-table",
    attribute_definitions: [{ AttributeName: "id", AttributeType: "S" }],
    key_schema: [{ AttributeName: "id", KeyType: "HASH" }],
    billing_mode: "PAY_PER_REQUEST",
    time_to_live: { attribute_name: "expires_at" },
    tags: { purpose: "monk-entities-test" },
};

test("recorded: an on-demand table gets TTL, is updated, and is deleted", (t) => {
    live(t);
    const tbl = t.entity(DynamoDBTable, TABLE);
    tbl.create();
    // A replayed recording holds no state: when exploration fails the create
    // and the step runs again, the replay already describes the table.
    if (!t.exploring) expect(tbl.state.existing).toBe(false);
    tbl.waitReady(600);
    expect(tbl.state.table_status).toBe("ACTIVE");
    expect(tbl.state.table_arn).toContain(":table/monk-entities-test-recorded-table");
    expect(["ENABLING", "ENABLED"]).toContain(tbl.state.ttl_status ?? "");
    expect(tbl.state.ttl_attribute_name).toBe("expires_at");

    // New tags, and TTL off: DynamoDB refuses a second TTL change within
    // about an hour, which is reported without failing the update.
    tbl.redefine({ ...TABLE, time_to_live: { attribute_name: "expires_at", enabled: false }, tags: { purpose: "monk-entities-test", step: "updated" } });
    tbl.update();
    if (!t.exploring) {
        expect(tbl.output.join("\n")).toContain("Time to Live on monk-entities-test-recorded-table not changed yet");
        expect(["ENABLING", "ENABLED"]).toContain(tbl.state.ttl_status ?? "");
    }

    tbl.delete();
    if (!t.exploring) expect(tbl.state.table_status).toBe("DELETING");
});
