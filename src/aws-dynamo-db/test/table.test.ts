// Tests for the DynamoDB table's Time to Live, run by
// `monk entity test src/aws-dynamo-db`, against the fake in fake-dynamodb.ts.
import { test, expect, Test } from "monk/test";
import { DynamoDBTable, DynamoDBTableDefinition } from "../table.ts";
import { adoptionContract } from "../../monkec/test/adoption.ts";
import { dynamodb, addTable } from "./fake-dynamodb.ts";

const TABLE: DynamoDBTableDefinition = {
    region: "us-east-1",
    table_name: "orders",
    attribute_definitions: [{ AttributeName: "id", AttributeType: "S" }],
    key_schema: [{ AttributeName: "id", KeyType: "HASH" }],
};

function aws(t: Test) {
    t.provider("aws", { Access: "AKIAEXAMPLE", Secret: "secret" });
}

test("TTL is enabled once the table is active, and reported in state", (t) => {
    aws(t);
    const api = t.use(dynamodb);
    const tbl = t.entity(DynamoDBTable, { ...TABLE, time_to_live: { attribute_name: "expires_at" } });
    tbl.create();
    expect(api.state.tables.get("orders")?.ttl.status).toBe("DISABLED");
    tbl.waitReady();
    expect(api.state.tables.get("orders")?.ttl.attribute).toBe("expires_at");
    expect(["ENABLING", "ENABLED"]).toContain(tbl.state.ttl_status ?? "");
    expect(tbl.state.ttl_attribute_name).toBe("expires_at");
    if (!t.exploring) expect(api.state.ttlChanges).toEqual(["orders enable expires_at"]);

    // Ready again: nothing to change, so nothing is sent.
    tbl.checkReadiness();
    if (!t.exploring) expect(api.state.ttlChanges.length).toBe(1);
});

test("a table without time_to_live leaves TTL alone", (t) => {
    aws(t);
    const api = t.use(dynamodb);
    const tbl = t.entity(DynamoDBTable, TABLE);
    tbl.create();
    tbl.waitReady();
    expect(api.state.ttlChanges).toEqual([]);
    expect(tbl.state.ttl_status).toBe(undefined);
});

test("an update disables TTL, and a table whose TTL is already as asked is left alone", (t) => {
    aws(t);
    const api = t.use(dynamodb);
    const tbl = t.entity(DynamoDBTable, { ...TABLE, time_to_live: { attribute_name: "expires_at" } });
    tbl.create();
    tbl.waitReady();

    tbl.redefine({ ...TABLE, time_to_live: { attribute_name: "expires_at", enabled: false } });
    tbl.update();
    expect(["DISABLING", "DISABLED"]).toContain(api.state.tables.get("orders")?.ttl.status ?? "");
    expect(["DISABLING", "DISABLED"]).toContain(tbl.state.ttl_status ?? "");

    tbl.update();
    if (!t.exploring) expect(api.state.ttlChanges).toEqual(["orders enable expires_at", "orders disable expires_at"]);
});

test("a TTL change DynamoDB refuses for now does not fail the step, and is made later", (t) => {
    aws(t);
    const api = t.use(dynamodb);
    const tbl = t.entity(DynamoDBTable, { ...TABLE, time_to_live: { attribute_name: "expires_at" } });
    tbl.create();
    tbl.waitReady();

    api.state.cooldown = true;
    tbl.redefine({ ...TABLE, time_to_live: { attribute_name: "expires_at", enabled: false } });
    tbl.update();
    expect(tbl.output.join("\n")).toContain("not changed yet");
    expect(api.state.tables.get("orders")?.ttl.attribute).toBe("expires_at");
    expect(tbl.state.ttl_status).toBe("ENABLED");

    // An hour on, the next readiness check makes the change.
    api.state.changed.clear();
    tbl.checkReadiness();
    expect(["DISABLING", "DISABLED"]).toContain(api.state.tables.get("orders")?.ttl.status ?? "");
}, { explore: false });

test("moving TTL to another attribute disables it first, then enables it on the new one", (t) => {
    aws(t);
    const api = t.use(dynamodb);
    const tbl = t.entity(DynamoDBTable, { ...TABLE, time_to_live: { attribute_name: "expires_at" } });
    tbl.create();
    tbl.waitReady();
    tbl.checkReadiness();

    tbl.redefine({ ...TABLE, time_to_live: { attribute_name: "ttl" } });
    tbl.update();
    tbl.checkReadiness();
    tbl.checkReadiness();
    expect(api.state.tables.get("orders")?.ttl.attribute).toBe("ttl");
    expect(api.state.ttlChanges).toEqual(["orders enable expires_at", "orders disable expires_at", "orders enable ttl"]);
}, { explore: false });

test("the table is deleted", (t) => {
    aws(t);
    const api = t.use(dynamodb);
    const tbl = t.entity(DynamoDBTable, { ...TABLE, time_to_live: { attribute_name: "expires_at" } });
    tbl.create();
    tbl.waitReady();
    tbl.waitDeleted();
    expect(api.state.tables.get("orders")?.status).toBe("DELETING");
});

test("point-in-time recovery asked for is turned on once the table is active", (t) => {
    aws(t);
    const api = t.use(dynamodb);
    const tbl = t.entity(DynamoDBTable, { ...TABLE, point_in_time_recovery_enabled: true });
    tbl.create();
    expect(api.state.tables.get("orders")?.pitr).toBe("DISABLED");
    tbl.waitReady();
    expect(api.state.tables.get("orders")?.pitr).toBe("ENABLED");
    expect(tbl.state.point_in_time_recovery_status).toBe("ENABLED");

    tbl.redefine({ ...TABLE, point_in_time_recovery_enabled: false });
    tbl.update();
    expect(api.state.tables.get("orders")?.pitr).toBe("DISABLED");
});

test("the table is tagged with its owner, and an update keeps the tag", (t) => {
    aws(t);
    const api = t.use(dynamodb);
    const tbl = t.entity(DynamoDBTable, { ...TABLE, tags: { team: "shop" } });
    tbl.create();
    tbl.waitReady();
    const owner = api.state.tables.get("orders")?.tags["monk.io/owner"] ?? "";
    expect(owner).toContain("table");
    tbl.redefine({ ...TABLE, tags: { team: "orders" } });
    tbl.update();
    expect(api.state.tables.get("orders")?.tags).toEqual({ team: "orders", "monk.io/owner": owner });
});

test("an adopted table is left as it is: no TTL, recovery, tags or delete", (t) => {
    aws(t);
    const api = t.use(dynamodb);
    addTable(api.state, "orders", "someone-else");
    const def = { ...TABLE, adopt: true, time_to_live: { attribute_name: "expires_at" }, point_in_time_recovery_enabled: true, tags: { team: "shop" } };
    const tbl = t.entity(DynamoDBTable, def);
    tbl.create();
    tbl.waitReady();
    expect(tbl.state.existing).toBe(true);
    tbl.update();
    tbl.do("costs");
    expect(JSON.parse(tbl.output[tbl.output.length - 1]).costs.month.amount).toBe("0");
    tbl.delete();
    expect(api.state.changes).toEqual([]);
    expect(api.state.tables.get("orders")?.tags).toEqual({ "monk.io/owner": "someone-else" });
}, { explore: false });

// The adoption rule (doc/resilience.md): someone else's table is refused
// without adopt: true, used as it is with it, and a table whose create
// answer was lost is this entity's.
let contractApi: any;
adoptionContract("a DynamoDB table", {
    entity: DynamoDBTable,
    definition: TABLE,
    setup: (t) => { aws(t); contractApi = t.use(dynamodb); },
    foreign: (_t) => { addTable(contractApi.state, "orders", "someone-else"); },
    exists: (_t) => contractApi.state.tables.has("orders"),
    writes: (_t) => contractApi.state.changes.length,
    loseCreate: (_t) => contractApi.fault("POST /", "lost", { times: 1, when: (req: any) => (req.headers["X-Amz-Target"] ?? "").indexOf("CreateTable") >= 0 }),
});
