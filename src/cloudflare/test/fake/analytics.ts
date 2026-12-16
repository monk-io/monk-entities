// The GraphQL analytics API in the fake Cloudflare API (POST /graphql), which
// the cost actions of several products read: one route for all of them.
// KV and D1 tests plant the account's datasets with setAnalytics(); Workers
// tests plant per-script usage in fake/workers.ts's usage().
import { json, Request } from "monk/test";
import { CFState, Route, store } from "./core.ts";
import { usage } from "./workers.ts";

/** What the GraphQL analytics API answers for the account (its viewer.accounts[0]). */
export function setAnalytics(st: CFState, account: Record<string, unknown>): void {
  store(st, "graphql").set("account", account);
}

export function routes(st: CFState): Record<string, Route> {
  return {
    "POST /graphql": (req: Request) => {
      const account: Record<string, unknown> = { ...(store(st, "graphql").get("account") ?? {}) };
      const b = (req.json() ?? {}) as { variables?: { s?: string } };
      const u = usage(st).get(b.variables?.s ?? "");
      account.workersInvocationsAdaptive = u ? [{ sum: u }] : [];
      return json(200, { data: { viewer: { accounts: [account] } }, errors: null });
    },
  };
}
