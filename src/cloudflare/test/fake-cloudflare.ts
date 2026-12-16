// A fake Cloudflare API for the cloudflare package's tests: one account, the
// zones tests add, and each product's resources in test/fake/<area>.ts.
// Answers come in Cloudflare's envelope ({success, errors, messages,
// result, result_info}), errors with Cloudflare's codes, and lists page.
//
// To fake another product, add test/fake/<area>.ts exporting
// `routes(st: CFState): Record<string, Route>` (helpers in fake/core.ts)
// and list it in AREAS below.
import { fakeApi } from "monk/test";
import { API, ACCOUNT, ACCOUNT_NAME, CFState, Route, ok, fail, paged } from "./fake/core.ts";
import { routes as dnsRoutes } from "./fake/dns.ts";
import { routes as zonesRoutes } from "./fake/zones.ts";
import { routes as workersRoutes } from "./fake/workers.ts";
import { routes as queuesRoutes } from "./fake/queues.ts";
import { routes as r2Routes } from "./fake/r2.ts";
import { routes as pagesRoutes } from "./fake/pages.ts";
import { routes as tunnelsRoutes } from "./fake/tunnels.ts";
import { routes as kvRoutes } from "./fake/kv.ts";
import { routes as d1Routes } from "./fake/d1.ts";
import { routes as hyperdriveRoutes } from "./fake/hyperdrive.ts";
import { routes as analyticsRoutes } from "./fake/analytics.ts";
import { routes as containersRoutes } from "./fake/containers.ts";

export * from "./fake/core.ts";

const AREAS: Array<(st: CFState) => Record<string, Route>> = [
  dnsRoutes,
  zonesRoutes,
  workersRoutes,
  queuesRoutes,
  r2Routes,
  pagesRoutes,
  tunnelsRoutes,
  kvRoutes,
  d1Routes,
  hyperdriveRoutes,
  analyticsRoutes,
  containersRoutes,
];

export const cloudflare = fakeApi<CFState>(API, () => {
  const st: CFState = { accounts: [{ id: ACCOUNT, name: ACCOUNT_NAME }], zones: new Map(), stores: {}, changes: [], seq: 0 };
  const routes: Record<string, Route> = {
    "GET /accounts": (req) => paged(req, st.accounts),
    "GET /zones": (req) => {
      const name = req.query?.name;
      const all = [...st.zones.values()].filter((z) => !name || z.name === name);
      return paged(req, all);
    },
    "GET /zones/:zone": (req) => {
      const z = st.zones.get(req.params.zone);
      return z ? ok(z) : fail(404, 7003, "Could not route to /zones/" + req.params.zone + ", perhaps your object identifier is invalid?");
    },
  };
  for (const area of AREAS) Object.assign(routes, area(st));
  return { state: st, routes };
});
