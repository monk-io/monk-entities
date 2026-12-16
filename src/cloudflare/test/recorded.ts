// What the package's recorded tests share: the real API they reach on
// --live/--record runs, the token and account they read from the
// environment, and a fix for what recordings can't show.
//
// Record with src/cloudflare/test/.env (CLOUDFLARE_API_TOKEN,
// CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_TEST_ZONE), then scrub the account:
//   set -a; . src/cloudflare/test/.env; set +a
//   monk entity test --record --run "<test name>" src/cloudflare
//   python3 src/cloudflare/test/scrub-recordings.py
// Test resources are named monk-test-*; record only on the test zone.
import { Test, withJson } from "monk/test";
import { API, ACCOUNT } from "./fake/core.ts";

export { API, ACCOUNT };

/** Answers the API from the recording (or the real API on live runs). */
export function live(t: Test, from?: string): void {
  if (from) t.recorded(API, { from });
  else t.recorded(API);
}

/** The test zone's name. Call after live(). */
export function testZone(t: Test): string {
  return t.env("CLOUDFLARE_TEST_ZONE", "example.com");
}

/**
 * The account ID: the real one on live runs, the fake one on replays.
 * Not read as a secret: the recorder would write a placeholder into request
 * URLs, which replays can't match; scrub-recordings.py puts the fake account
 * in place of the real one instead. Call after live().
 */
export function testAccount(t: Test): string {
  return t.env("CLOUDFLARE_ACCOUNT_ID", ACCOUNT);
}

/** Gives an instance the API token. Call after live(). */
export function token(t: Test, e: { secret: (k: string, v: string) => void }): void {
  e.secret("cloudflare-api-token", t.env("CLOUDFLARE_API_TOKEN", "test-token", { secret: true }));
}

/**
 * A recording holds what Cloudflare answered, not what it holds: a resource
 * made by a create whose answer was lost is in no recorded listing. This
 * keeps what creates on createRoute made and adds them to listings on
 * listRoute, as Cloudflare would. Routes are "METHOD path" under API, e.g.
 *   rememberCreated(t, "POST /zones/:zone/dns_records", "GET /zones/:zone/dns_records");
 * idOf picks the identity to dedupe on (default: id).
 */
export function rememberCreated(t: Test, createRoute: string, listRoute: string, idOf: (r: any) => string = (r) => r?.id): void {
  const created: any[] = [];
  const [cm, cp] = createRoute.split(" ");
  const [lm, lp] = listRoute.split(" ");
  t.http.use(`${cm} ${API}${cp}`, (req, next) => {
    const resp = next();
    try {
      const r = JSON.parse(resp.body ?? "").result;
      if (r && idOf(r)) created.push(r);
    } catch (_e) {
      // not a create answer; nothing to remember
    }
    return resp;
  });
  t.http.use(`${lm} ${API}${lp}`, (req, next) =>
    withJson(next(), (body) => {
      if (!Array.isArray(body?.result)) return;
      const known = new Set(body.result.map(idOf));
      body.result = [...body.result, ...created.filter((r) => !known.has(idOf(r)))];
    })
  );
}
