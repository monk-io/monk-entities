# monk-entities

TypeScript-based entity integration framework for the Monk platform. Each package under `src/` implements cloud resource management (AWS, Azure, GCP, DigitalOcean, SaaS providers) using the MonkEC compiler.

## Project structure

```
src/<package>/          # Entity source code (TypeScript)
dist/<package>/         # Compiled output (YAML + JS) — do not edit
doc/                    # Conventions, guides, reference docs
.claude/skills/         # Claude Code skills for entity development pipeline
```

## Key commands

```bash
# Compile a package
INPUT_DIR=./src/<package>/ OUTPUT_DIR=./dist/<package>/ ./monkec.sh compile

# Build all packages
./build.sh

# Type-check a package, and run its offline tests (test/*.test.ts)
monk entity check src/<package>
monk entity test src/<package>
monk entity test --explore src/<package>          # with faults injected
NEON_API_KEY=... monk entity test --record src/<package>  # record real API runs

# Run integration tests — Unix socket (requires sudo)
sudo INPUT_DIR=./src/<package>/ ./monkec.sh test --verbose
# Run integration tests — TCP (monkd on localhost, no sudo needed)
MONK_SOCKET=tcp://127.0.0.1:2137 INPUT_DIR=./src/<package>/ ./monkec.sh test --verbose

# Monk CLI (requires sudo, use -l for local)
sudo monk load dist/<package>/MANIFEST
sudo monk load src/<package>/test/stack-template.yaml
sudo monk run -l <namespace>/<entity>
sudo monk do <namespace>/<entity>/<action>
sudo monk delete --force <namespace>/<entity>
sudo monk ps
sudo monk describe <namespace>/<entity>
sudo monk cluster providers    # verify cloud credentials
```

> On Linux, `sudo` is typically required (daemon socket is root-owned). On macOS, `sudo` is usually not needed. `monk run` needs `-l` for local execution; without it, monk prompts interactively for tag selection.
```

## Entity development skills

Use these skills for the full integration development pipeline:

| Skill | Purpose |
|-------|---------|
| `/entity-plan` | Research API and produce PLAN.md |
| `/entity-implement` | Write code and compile |
| `/entity-write-tests` | Generate test files from source |
| `/entity-test` | Manual testing against monk daemon |
| `/entity-test-integration` | Automated monkec test runner |
| `/entity-new` | Orchestrator: all of the above |

## Critical conventions

- **Every package is built and published**: a new package under `src/` must be added to `build.sh` (`monkec_modules`, or `monk4_modules` if it builds only with `monk entity build`) and as `dist/<package>` to the top-level `MANIFEST`'s DIRS, in the same pull request. Otherwise it never reaches `dist/` or the catalog. `CHECK_ONLY=1 ./build.sh` checks this, and pull requests run it.
- **Shared library in Monk 4 packages**: a `monk4_modules` package imports `monkec/base` and `monkec/http-client` (the runtime provides them) and every other library module from `monkec-ts/*`, never `monkec/<other>`. The catalog's `monkec/*` is CommonJS, and loading a TypeScript copy under that name breaks every monkec-compiled package on the cluster. `src/monkec-ts/` holds symlinks to the sources in `src/monkec/`, not copies. `CHECK_ONLY=1 ./build.sh` enforces this.
- **MANIFEST REPO line**: must be just the package name (e.g., `REPO aws-route53`), not a URL
- **Reserved property names**: never use `description` or `type` in Definition/State interfaces
- **Offline tests**: every package should have `test/*.test.ts` (see `doc/entity-test.md`). Prefer a recorded live run (`t.recorded`) plus failure cases built on it with handlers; commit `test/faults.snap` from `--explore --update`. Pull requests type-check every package and run these tests.
- **API failures**: use `monkec/resilience`, or `monkec-ts/resilience` in a `monk4_modules` package (`doc/resilience.md`). `HttpClient` throws on every non-2xx; read `httpFailure(e)?.status` instead of checking `response.ok`. Never retry a POST that may have gone through; create with `ensureCreated`, delete with `deleteIfExists`, retry with `retry` + `isRetryable`, and set `expectJson: true` for JSON APIs.
- **Resources that exist already**: an entity refuses a resource it didn't create unless the definition sets `adopt: true`, and never changes or deletes an adopted one. Create with `ensureOwned` and the `OWNER_TAG` marker, guard `update()`/`delete()` with `leaveAdopted`, and register `adoptionContract` tests (`doc/resilience.md`). `CHECK_ONLY=1 ./build.sh` enforces it; packages not converted yet are in `scripts/adoption-pending.txt`, and a conversion removes its package.
- **Monk 4 template syntax**: grant secrets with `permissions: {secrets: [...]}`, not the deprecated `permitted-secrets`, and read connections with `@name.state.field` / `@name.ip`, not `connection-target(...) entity-state get-member(...)`. `scripts/monk4-template-syntax.py` rewrites both; see `doc/monk4-templates.md`.
- **Cloud grant on every instance**: Monk 4 gives an entity only the cloud access its own instance grants, so every example, README snippet and test stack instance of a cloud entity carries `permissions: {cloud: [aws]}` (a type's `permissions` is only a ceiling, and `defines:` copies nothing). `CHECK_ONLY=1 ./build.sh` checks the AWS packages.
- **Cloud builtins** (aws/azure/gcp): use `aws.get()`/`.post()`/etc., NOT `.do()` — `.do()` throws on errors losing the response body
- **Monk commands need `sudo` on Linux**; `monk run` needs `-l` flag
- **Integration tests**: use `run` action with `args: tag: "local"` (not `run` on groups)
- **Entity dependencies**: wire with `connection-target("name") entity-state get-member("field")` + `service: default`
- **Cost actions**: every billable entity needs `get-cost-estimate` (human-readable) and `costs` (JSON for billing)
- **Array-of-object Definition/State fields**: `MonkEntity` (`src/monkec/base.ts`) reconstructs these from the Monk runtime's flattened `field!0`, `field!1`, ... representation automatically — just declare `foo?: SomeObject[]` and read `this.definition.foo` normally. (Older packages have their own hand-rolled `collectArray()` helper predating this fix; harmless to leave, no need to add new ones.)

## Key docs

- `doc/entity-conventions.md` — naming, Definition/State patterns
- `doc/scaffold.md` — canonical entity template
- `doc/new-entity-guide.md` — end-to-end authoring workflow
- `doc/common-issues.md` — known pitfalls and fixes
- `doc/entity-test.md` — offline tests: fakes, recordings, fault exploration
- `doc/resilience.md` — handling API failures (`monkec/resilience`)
- `doc/testing.md` — YAML scenario tests against a Monk daemon
- `doc/http-client.md` — HttpClient API
- `doc/cost-estimation.md` — pricing API patterns per provider
- `doc/monk4-templates.md` — porting templates to Monk 4: `permissions.secrets`, `@conn.state.x` ArrowScript, running test stacks
