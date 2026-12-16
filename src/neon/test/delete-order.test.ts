// Deleting a role and the database it owns, as a stack deletes them: the
// database first, then the role, run by `monk entity test src/neon`.
//
// Neon deletes a database in an operation that runs after the DELETE
// returns, and until it finishes refuses to delete the owner role with
// 422 ROLE_OWNS_OBJECTS (seen live: "cannot delete role that is owner of a
// database"). These tests fake Neon's answers.
import { test, expect, json, Test } from "monk/test";
import { Database } from "../database.ts";
import { Role } from "../role.ts";

const API = "https://console.neon.tech/api/v2";
const BRANCH = `${API}/projects/:project/branches/:branch`;
const OWNS = { code: "ROLE_OWNS_OBJECTS", message: 'cannot delete role that is owner of a database; role_name:"app", db_name:"appdb"' };

function role(t: Test) {
    const r = t.entity(Role, { secret_ref: "neon-api-key", project_id: "proj-test", branch_id: "br-test", name: "app", can_login: true });
    r.secret("neon-api-key", "test-key");
    return r;
}

function database(t: Test) {
    const d = t.entity(Database, { secret_ref: "neon-api-key", project_id: "proj-test", branch_id: "br-test", name: "appdb", owner_name: "app" });
    d.secret("neon-api-key", "test-key");
    return d;
}

/** Fakes a role and a database it owns, and the operation that deletes the database. */
function fakeNeon(t: Test) {
    const neon = { databaseGone: false, opPolls: 0, roleDeleted: false };
    t.http.use(`POST ${BRANCH}/roles`, () =>
        json(201, { role: { name: "app", password: "pw", protected: false }, operations: [] }));
    t.http.use(`POST ${BRANCH}/databases`, () =>
        json(201, { database: { id: 1, name: "appdb", branch_id: "br-test", owner_name: "app" }, operations: [] }));
    t.http.use(`DELETE ${BRANCH}/databases/:name`, () =>
        json(200, { database: { name: "appdb" }, operations: [{ id: "op-del", status: "running" }] }));
    t.http.use(`GET ${API}/projects/:project/operations/:op`, () => {
        neon.opPolls++;
        if (neon.opPolls >= 2) neon.databaseGone = true;
        return json(200, { operation: { id: "op-del", status: neon.databaseGone ? "finished" : "running" } });
    });
    t.http.use(`DELETE ${BRANCH}/roles/:name`, () => {
        if (!neon.databaseGone) return json(422, OWNS);
        neon.roleDeleted = true;
        return json(200, { role: { name: "app" }, operations: [] });
    });
    return neon;
}

test("deleting a database waits for Neon to finish, so its owner role can be deleted next", (t) => {
    const neon = fakeNeon(t);
    const r = role(t);
    const d = database(t);
    r.create();
    d.create();
    d.delete();
    expect(neon.databaseGone).toBe(true);
    r.delete();
    expect(neon.roleDeleted).toBe(true);
});

test("a role that still owns a database being deleted is deleted once the database is gone", (t) => {
    const neon = fakeNeon(t);
    const r = role(t);
    r.create();
    // The database's delete runs elsewhere (another entity, another run):
    // Neon finishes it after a few seconds.
    let refusals = 0;
    t.http.use(`DELETE ${BRANCH}/roles/:name`, (req, next) => {
        if (refusals++ < 2) return json(422, OWNS);
        neon.databaseGone = true;
        return next();
    });
    r.delete();
    expect(neon.roleDeleted).toBe(true);
});

test("a role whose database is never deleted fails its delete clearly", (t) => {
    fakeNeon(t);
    const r = role(t);
    r.create();
    expect(() => r.delete()).toThrow(/ROLE_OWNS_OBJECTS|owner of a database/);
});
