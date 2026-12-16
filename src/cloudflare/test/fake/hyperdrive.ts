// hyperdrive in the fake Cloudflare API (see ../fake-cloudflare.ts). Empty until
// its entities' tests need it.
import { CFState, Route } from "./core.ts";

export function routes(_st: CFState): Record<string, Route> {
  return {};
}
