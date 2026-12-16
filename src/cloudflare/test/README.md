# Cloudflare tests

## Offline tests

Every entity has a test file here (`<entity>.test.ts`), run by
`monk entity test` without a Cloudflare account or a Monk daemon
(see `doc/entity-test.md`):

```bash
monk entity check src/cloudflare                  # type-check
monk entity test src/cloudflare                   # all tests
monk entity test --run "dns record" src/cloudflare  # tests whose names match
monk entity test --explore src/cloudflare         # each test again with faults injected
```

Pull requests type-check the package and run these tests.

### What the tests run against

- **Recordings** (`recordings/<entity>/<test>.json`): most entities have a
  test named `recorded: ...` that ran once against the real Cloudflare API and
  is replayed from its recording on plain runs. Failure cases replay the same
  recording with handlers that change answers
  (`t.recorded(API, { from: "<test name>" })`). Helpers are in `recorded.ts`
  (`live`, `testZone`, `testAccount`, `token`, `rememberCreated`).
- **The fake API** (`fake-cloudflare.ts`, with one file per product area in
  `fake/<area>.ts`: zones, dns, workers, queues, r2, pages, tunnels, kv, d1,
  hyperdrive, analytics, containers): an in-memory Cloudflare with one
  account, Cloudflare's answer envelope, error codes and paging. Tests that
  need states a recording doesn't have (resources made by someone else,
  adoption, drift) use it. To fake another product, add `fake/<area>.ts`
  exporting `routes(st)` and list it in `AREAS` in `fake-cloudflare.ts`.
- **Adoption contract**: the adoption tests from `src/monkec/test/adoption.ts`
  check that resources Monk didn't create are refused without `adopt: true`
  and never changed or deleted with it.

## Recording again

Recorded tests create and delete real resources, all named `monk-test-*`, in
the test zone (`sonaric.xyz`) and its account. Record only there.

1. Copy `env.example` to `.env` (ignored by git) and fill it in: a token
   with the scopes listed there, the account ID, and `CLOUDFLARE_TEST_ZONE`.
2. Record the test, then scrub the recordings:

   ```bash
   set -a; . src/cloudflare/test/.env; set +a
   monk entity test --record --run '<test name>' src/cloudflare
   python3 src/cloudflare/test/scrub-recordings.py
   ```

   `--record` writes the recording only if the test passes; `--live` runs
   against the real API without writing anything. Whatever a live run leaves
   behind is deleted at its end, and anything that can't be is reported.

3. The scrub step replaces the real account ID and names with the fake
   account from `fake/core.ts`, trims account-wide listings to the tests'
   own `monk-test-*` items, and redacts tunnel connector tokens. Run it after
   every recording, then read the changed recordings before committing them.

## Fault exploration

`monk entity test --explore src/cloudflare` reruns each test with one fault
(500, 503, 429, timeout, reset, lost response, malformed body) injected into
each request its normal run made, and checks that the entity recovers,
converges on the next reconcile, or fails cleanly. Outcomes are kept in
`faults.snap`; any change of outcome fails until it is accepted:

```bash
monk entity test --explore --update src/cloudflare   # accept, then commit faults.snap
```

## YAML stack test (Monk daemon)

`stack-template.yaml` and `stack-integration.test.yaml` run every entity
against a Monk daemon and the real Cloudflare API, in the test zone, and
delete everything at the end. `MANIFEST` here loads the template and uploads
`worker/` as the `monk-test-worker` blob that `cloudflare-workers-deployment`
deploys with wrangler in a Monk task, with one nginx container (Workers Paid
plan). Build and load the package first; it builds with
`monk entity build`, not monkec:

```bash
monk entity build --out ./dist ./src/cloudflare
monk load dist/cloudflare/MANIFEST
set -a; . src/cloudflare/test/.env; set +a
printf %s "$CLOUDFLARE_API_TOKEN" | monk secrets add -g cloudflare-api-token
printf %s "$CLOUDFLARE_ACCOUNT_ID" | monk secrets add -g cloudflare-account-id
printf %s monk-test-secret-value | monk secrets add -g cloudflare-test-worker-secret
monk load src/cloudflare/test/MANIFEST
monk run -l cloudflare-test/stack
# ... the steps in stack-integration.test.yaml, then:
monk delete --force cloudflare-test/stack
```

Or with the monkec test runner, where it works (its container is amd64
only): `MONK_SOCKET=tcp://127.0.0.1:2137 INPUT_DIR=./src/cloudflare/ ./monkec.sh test --verbose`.

The stack adopts the test zone (`adopt: true`), so it never changes or
deletes it. A tunnel hostname is configured but no connector runs, so it
answers 530.

Hyperdrive is opt-in, in `cloudflare-test/hyperdrive-stack`: Cloudflare
connects to the database when the config is made and requires TLS, so the
group makes a throwaway Neon project with the `neon` package (project,
branch, role, database, compute, all `monk-test-*`) and puts the Hyperdrive
config in front of it. The Neon role writes its password to the
`cloudflare-test-db-password` secret, which Hyperdrive reads. Deleting the
group deletes the Neon project too.

```bash
monk load dist/neon/MANIFEST
printf %s "$NEON_API_KEY" | monk secrets add -g neon-api-key
monk run -l cloudflare-test/hyperdrive-stack
# ... the steps in hyperdrive-integration.test.yaml, then:
monk delete --force cloudflare-test/hyperdrive-stack
```

These stack tests don't run in CI, which only runs the offline tests above.
See `doc/monk4-templates.md` for porting templates and running stacks.
