# Porting templates to Monk 4

What changes in a package's templates (examples, `test/stack-template.yaml`,
README and INTEGRATION snippets) when it moves to Monk 4, and how to check
the result. Entity code is covered by `doc/resilience.md` (adoption, retries)
and the package-level rules in `CLAUDE.md`. The Cloudflare package
(`src/cloudflare`) is ported this way and can serve as the example.

The reference for everything below is the `monk` binary itself, so it is
always the version you run:

```bash
monk help language entity     # fields an entity template takes (runnable, group, service, common)
monk help language syntax     # ArrowScript grammar, with examples
monk help language operators  # every operator, with deprecated names
```

## Grants: `permissions`

`permitted-secrets` is deprecated on entities, runnables and groups. List the
global secrets an instance reads under `permissions.secrets`, next to the
other grants:

```yaml
# Before
my-worker:
  defines: cloudflare/cloudflare-workers-deployment
  permissions:
    tasks: {max: 1}
    blobs: [worker]
  permitted-secrets:
    cloudflare-api-token: true
    my-app-database-url: true

# Monk 4
my-worker:
  defines: cloudflare/cloudflare-workers-deployment
  permissions:
    tasks: {max: 1}
    blobs: [worker]
    secrets: [cloudflare-api-token, my-app-database-url]
```

An item may be a glob in each `/`-separated segment (`gh-*`). The grants an
instance can have (from `monk help language entity`):

| Key | Gives |
|---|---|
| `secrets` | global secrets it may read |
| `cloud` | the cluster's cloud credentials, e.g. `cloud: [aws]` |
| `tasks` | running tasks (containers run to completion), e.g. `tasks: {max: 1}` |
| `blobs` | reading the named blobs |
| `net` | hosts its scripts may reach with `http` and `rpc-call` |
| `monk` | reading or acting on other runnables, groups and entities |
| `exec` | runnables whose containers its scripts may exec into |
| `workloads` | runnables its code may create, update and remove |
| `during` | any of these, only during some lifecycle phases |

A type's own `permissions` is only a ceiling, and `defines:` copies nothing,
so every instance in examples, README snippets and test stacks carries its
own grants (see the cloud-grant rule in `CLAUDE.md`). The offline test
harness checks secrets the same way as the daemon, so definitions in
`test/*.test.ts` can use the same form:
`{ ...DEF, permissions: { secrets: ["cloudflare-api-token"] } }`.

## ArrowScript: `@` connections and `.` access

A connection is read with `@name.part`, and a value's fields with `.field`
or `["key"]`, in place of the operator chains:

| Before | Monk 4 |
|---|---|
| `connection-target("db") entity-state get-member("id")` | `@db.state.id` |
| `connection-ip("app")` | `@app.ip` |
| `connection-port("app")` | `@app.port` |
| `connection-hostname("app")` | `@app.host` |
| `connection-domain-name("app")` | `@app.domain` |
| `connection-public-ip("app")` | `@app.public.ip` |
| `connection-target("app")` | `@app.target` |
| `connection-target("app") entity` | `@app.def` |
| `connection-target("app") variables` | `@app.vars` |
| `"http://" connection-ip("app") ":" connection-port("app") concat-all` | `` `http://${@app.ip}:${@app.port}` `` |
| `entity-state("path") get-member("a")` | `entity-state("path").a` |
| `get-entity-state`, `get-entity`, `get-runnable-state` | `entity-state`, `entity`, `runnable-state` |

The full list of parts is `connectionParts` in monk's `pkg/vm/compiler.go`:
`address`, `addr`, `host`, `ip`, `port`, `public.ip`, `public.port`,
`public.addr`, `domain`, `target`, `state`, `def`, `vars`, `status`,
`peers`, `peers.ips`. A connection whose name isn't an identifier is quoted:
`@"my db".state.x`.

Inside a backtick template, `${name}` is the variable `name` and anything
else in `${ }` is code, so connections go there directly:

```yaml
bindings-json: <- `{"r2":[{"name":"ASSETS","bucket_name":"${@bucket.state.id}"}]}`
```

`secret("name")` has no `@` form and stays as it is. The YAML value still
starts with `<-` to mark it as a script.

## Doing it

1. Rewrite what can be rewritten mechanically, then list what's left:

   ```bash
   python3 scripts/monk4-template-syntax.py src/<package>/*.yaml src/<package>/test/*.yaml src/<package>/*.md src/<package>/*.mdx
   python3 scripts/monk4-template-syntax.py --check src/<package>/*.yaml src/<package>/test/*.yaml src/<package>/*.md src/<package>/*.mdx
   ```

   The script handles `permitted-secrets` blocks (merging them into an
   existing `permissions:` block) and the connection chains above. Rewrite
   what `--check` still lists by hand, and fix prose that names the old forms
   ("grant it in permitted-secrets"), including descriptions and error
   messages in the entity code.

2. Read the diff. YAML snippets in Markdown at indent 0 are bounded by their
   code fence; check those especially.

3. `monk check <file>` on each example and on `test/MANIFEST` (or the stack
   template). With no daemon answering on the local socket it checks the
   files alone (`--offline`); a `secret-unused` warning on a runnable that
   inherits another template is then expected, since it can't see the base.

4. Run the test stack against a daemon (below), and `monk entity test` for
   the offline tests.

## Test stacks

A package's `test/stack-template.yaml` and `test/*integration.test.yaml` run
its entities against a Monk daemon and the real API. They don't run in CI,
which only type-checks packages and runs the offline `test/*.test.ts`, so
run them by hand after a port:

```bash
monk entity build --out ./dist ./src/<package>   # a monk4_modules package
monk load dist/<package>/MANIFEST
monk secrets add -g <secret>                      # value from stdin or the prompt
monk load src/<package>/test/MANIFEST             # or the stack template
monk run -l <namespace>/stack
monk do <namespace>/<entity>/<action>
monk delete --force <namespace>/stack
```

- A `test/MANIFEST` (`LOAD stack-template.yaml`, `BLOBS name:dir`) loads the
  template and uploads blobs the stack needs, e.g. source for an entity that
  deploys in a task.
- Dependencies the stack needs from another provider can come from that
  provider's entities in the same template (the Cloudflare Hyperdrive stack
  makes its Postgres with the `neon` package), so a run needs no hand setup.
- Afterwards, list the provider's resources and confirm nothing named
  `monk-test-*` is left.
- The monkec test runner (`./monkec.sh test`) runs in an amd64 container and
  compiles with monkec, so it can't run a `monk4_modules` package's stack;
  run the steps with the monk CLI as above.
