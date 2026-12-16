// Tests for cloudflare-hyperdrive-config, run by `monk entity test src/cloudflare`.
//
// Fake API only (test/fake/hyperdrive.ts): Cloudflare connects to the origin
// database when a config is created or its origin changes, and refuses the
// config if it can't. There is no database reachable from Cloudflare to
// record against, so there is no recorded test here.
import { test, expect, Test } from "monk/test";
import { adoptionContract } from "../../monkec/test/adoption.ts";
import { CloudflareHyperdriveConfig, CloudflareHyperdriveConfigDefinition } from "../hyperdrive-config.ts";
import { cloudflare } from "./fake-cloudflare.ts";
import { configs, addConfig, failingHosts } from "./fake/hyperdrive.ts";

const ROUTE = "/accounts/:account/hyperdrive/configs";
const PASSWORD = "pw-s3cret-value-1";

const DEF: CloudflareHyperdriveConfigDefinition = {
  name: "app-db",
  origin_host: "db.example.com",
  origin_database: "app",
  origin_user: "app",
  password_secret: "app-db-password",
};

function setup(t: Test) {
  return t.use(cloudflare);
}

function make(t: Test, def: CloudflareHyperdriveConfigDefinition = DEF) {
  const h = t.entity(CloudflareHyperdriveConfig, def);
  h.secret("cloudflare-api-token", "t");
  h.secret("app-db-password", PASSWORD);
  return h;
}

test("a Hyperdrive config is created with the password from its secret, which is kept nowhere", (t) => {
  const api = setup(t);
  const h = make(t, { ...DEF, caching_max_age: 120, origin_connection_limit: 30 });
  h.create();
  h.waitReady();
  const live = configs(api.state).get(h.state.id ?? "");
  expect(live?.origin.password).toBe(PASSWORD);
  expect(live?.origin.port).toBe(5432);
  expect(live?.origin.scheme).toBe("postgres");
  expect(live?.caching.max_age).toBe(120);
  expect(live?.origin_connection_limit).toBe(30);
  expect(h.state.origin_host).toBe("db.example.com");
  expect(JSON.stringify(h.state)).not.toContain(PASSWORD);
  h.do("get-info");
  expect(h.output.join("\n")).toContain("db.example.com");
  expect(h.output.join("\n")).not.toContain(PASSWORD);
});

test("a MySQL origin defaults to port 3306", (t) => {
  const api = setup(t);
  const h = make(t, { ...DEF, origin_scheme: "mysql" });
  h.create();
  expect(configs(api.state).get(h.state.id ?? "")?.origin.port).toBe(3306);
});

test("nothing to change sends nothing, and a caching change doesn't resend the origin", (t) => {
  const api = setup(t);
  const h = make(t);
  h.create();
  const before = api.state.changes.length;
  h.update();
  expect(api.state.changes.length).toBe(before);
  h.redefine({ ...DEF, caching_disabled: true });
  h.update();
  expect(api.state.changes.slice(before)).toEqual(["PATCH hyperdrive app-db caching"]);
  expect(configs(api.state).get(h.state.id ?? "")?.caching.disabled).toBe(true);
});

test("a renamed config and a changed origin are sent, password included", (t) => {
  const api = setup(t);
  const h = make(t);
  h.create();
  h.redefine({ ...DEF, name: "app-db-2", origin_host: "db2.example.com" });
  h.update();
  const live = configs(api.state).get(h.state.id ?? "");
  expect(live?.name).toBe("app-db-2");
  expect(live?.origin.host).toBe("db2.example.com");
  expect(live?.origin.password).toBe(PASSWORD);
  expect(h.state.name).toBe("app-db-2");
  expect(h.state.origin_host).toBe("db2.example.com");
});

test("a config changed outside Monk is put back, and a deleted one made again", (t) => {
  const api = setup(t);
  const h = make(t);
  h.create();
  const live = configs(api.state).get(h.state.id ?? "");
  if (live) {
    live.origin.host = "elsewhere.example.com";
    live.caching.disabled = true;
  }
  h.redefine({ ...DEF, caching_disabled: false });
  h.update();
  expect(configs(api.state).get(h.state.id ?? "")?.origin.host).toBe("db.example.com");
  expect(configs(api.state).get(h.state.id ?? "")?.caching.disabled).toBe(false);

  configs(api.state).clear();
  h.update();
  expect(configs(api.state).size).toBe(1);
  expect([...configs(api.state).values()][0].origin.password).toBe(PASSWORD);
});

test("update-password sends the secret's new value", (t) => {
  const api = setup(t);
  const h = make(t);
  h.create();
  h.secret("app-db-password", "pw-rotated-value-2");
  h.do("update-password");
  expect(configs(api.state).get(h.state.id ?? "")?.origin.password).toBe("pw-rotated-value-2");
  expect(h.output.join("\n")).not.toContain("pw-rotated-value-2");
  // Exploration counts a resent PATCH as a duplicate; sending the same
  // password again changes nothing, so this one isn't explored.
}, { explore: false });

test("an origin Cloudflare can't reach fails the create, without the password in the error", (t) => {
  const api = setup(t);
  failingHosts(api.state).set("db.example.com", true);
  const h = make(t);
  let message = "";
  try {
    h.create();
  } catch (e) {
    message = String(e);
  }
  expect(message).toContain("Failed to connect");
  expect(message).not.toContain(PASSWORD);
  expect(configs(api.state).size).toBe(0);
});

test("a missing password secret fails clearly", (t) => {
  t.use(cloudflare);
  const h = t.entity(CloudflareHyperdriveConfig, DEF);
  h.secret("cloudflare-api-token", "t");
  expect(() => h.create()).toThrow(/Missing database password in secret app-db-password/);
});

test("a failing config listing is not taken for no config", (t) => {
  const api = setup(t);
  const h = make(t);
  api.fault(`GET ${ROUTE}`, 403, { times: 10 });
  expect(() => h.create()).toThrow();
  expect(configs(api.state).size).toBe(0);
});

test("a Hyperdrive config that is already gone counts as deleted", (t) => {
  const api = setup(t);
  const h = make(t);
  h.create();
  configs(api.state).clear();
  h.delete();
  expect(h.output.join("\n")).toContain("already gone");
  expect(h.state.id).toBeFalsy();
});

test("Hyperdrive costs nothing beyond the Workers plan", (t) => {
  setup(t);
  const h = make(t);
  h.create();
  h.do("costs");
  expect(JSON.parse(h.output.join("")).costs.month.amount).toBe("0.00");
  h.do("get-cost-estimate");
  expect(h.output.join("\n")).toContain("included in the Workers Free and Paid plans");
});

let contractApi: any;
adoptionContract("a Hyperdrive config", {
  entity: CloudflareHyperdriveConfig,
  // The contract makes its own instances; they read the secrets as global ones.
  definition: {
    ...DEF,
    "permitted-secrets": { "cloudflare-api-token": true, "app-db-password": true },
  } as CloudflareHyperdriveConfigDefinition,
  setup: (t) => {
    contractApi = t.use(cloudflare);
    t.secret("cloudflare-api-token", "t");
    t.secret("app-db-password", PASSWORD);
  },
  foreign: (_t) => {
    addConfig(contractApi.state, "app-db");
  },
  exists: (_t) => [...configs(contractApi.state).values()].some((c) => c.name === "app-db"),
  writes: (_t) => contractApi.state.changes.length,
  loseCreate: (_t) => contractApi.fault(`POST ${ROUTE}`, "lost", { times: 1 }),
});
