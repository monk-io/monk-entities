# Handling API failures (`monkec/resilience`)

Every API times out, rate limits, answers 5xx now and then, and sometimes
loses the response to a request it carried out. An entity step that fails is
run again later, so the question is what happens on that run: does it create
a second resource, fail forever on a 404, or crash on a garbled body?

`monkec/resilience` has small, separate helpers for the common cases. Use the
ones you need; none requires a particular client or base class.

Which name to import it by depends on how the package is built. Packages in
`build.sh`'s `monkec_modules` (compiled by monkec for Monk 3) import
`monkec/resilience`. Packages in `monk4_modules` (built with `monk entity
build`, run as TypeScript by Monk 4) import `monkec-ts/resilience`: the
catalog's `monkec/*` modules are the compiled JavaScript, which TypeScript
can't import. Both names are the same file, `src/monkec/resilience.ts`
(`src/monkec-ts/resilience.ts` links to it). The examples below use
`monkec/resilience`. `CHECK_ONLY=1 ./build.sh` fails on a package that uses
the wrong one.
`monk entity test --explore` (see `doc/entity-test.md`) shows which faults
an entity handles.

## How a request failed

`HttpClient` throws an `Error` named `HttpError` that says how a request
failed:

| Property | |
|---|---|
| `status` | the status the API answered with; `0` if no answer came |
| `kind` | `"status"` (an error status), `"transport"` (no answer: timeout, reset), `"malformed"` (see `expectJson`) |
| `method`, `url` | the request |
| `body`, `headers` | the response, if any |

Read them with `httpFailure(err)`, which returns them, or `undefined` for
any other error:

```ts
import { httpFailure } from "monkec/resilience";

try {
    client.get(`/things/${id}`);
} catch (e) {
    if (httpFailure(e)?.status !== 404) throw e;
}
```

The error messages are as before, so code that matches on them keeps
working; prefer the properties in new code.

Create the client with `expectJson: true` when the API always answers with
JSON. A body that isn't JSON, like a proxy's HTML error page, then throws an
`HttpError` of kind `"malformed"` instead of being returned as a string that
later code reads fields from.

```ts
this.client = new HttpClient({ baseUrl, headers, expectJson: true });
```

## Retrying

```ts
import { retry, isRetryable } from "monkec/resilience";

const data = retry(() => this.client.request(method, path, { body }).data, {
    when: (e) => isRetryable(e, method),
    what: `${method} ${path}`,
});
```

`retry` waits 1s, 2s, 4s… between attempts (options `attempts`, `delayMs`,
`maxDelayMs`), or as long as the API's `Retry-After` asks. It gives up once
the waits would pass `budgetMs` (default 2 minutes), so a step ends in good
time and the next run takes over.

`isRetryable(err, method)` decides what is safe to send again:

- 423, 429 and 503 always: the API refused the request without carrying it
  out.
- Timeouts, resets, 500, 502, 504 and garbled answers only for GET, HEAD,
  OPTIONS, PUT and DELETE: the request may have gone through, and only these
  are harmless to repeat.
- Never a `POST` that may have gone through: sending it again can create a
  second resource. Use `ensureOwned` for creates.

Pass your own `when` for API-specific cases.

## Creating without duplicates, and resources that exist already

Every entity follows one rule for a resource it didn't create:

- **What an entity creates carries an owner marker** naming it: the tag
  `OWNER_TAG` (`monk.io/owner`) set to `this.path`, or, where labels can't
  hold `/` or `.` (GCP, Atlas), `OWNER_LABEL` set to `ownerLabel(this.path)`.
- **A resource carrying its own marker is its own**: a create that failed
  partway, finished on the next run.
- **Someone else's resource is refused**, with an error saying to set
  `adopt: true` or choose another name, unless the definition sets
  `adopt: true`.
- **An adopted resource is read-only**: `state.existing` is true, and
  `update()` and `delete()` leave it as it is. Its costs are 0.

```ts
import { ensureOwned, leaveAdopted, OWNER_TAG } from "monkec/resilience";

// Definition: adopt?: boolean ("use a resource someone else made, as it is")
const { resource, existing } = ensureOwned({
    find: () => this.lookUp(this.definition.name),
    create: () => this.client.post("/things", { body: { ...body, tags: { [OWNER_TAG]: this.path } } }).data,
    ownerOf: (r) => r.tags?.[OWNER_TAG],
    owner: this.path,
    adopt: this.definition.adopt,
    ownedBefore: !!this.state.id && !this.state.existing,
    what: `thing ${this.definition.name}`,
});
this.state.existing = existing;
this.state.id = resource.id;

override update(): void {
    if (leaveAdopted(this.state.existing, `thing ${this.definition.name}`, "update")) return;
    ...
}
override delete(): void {
    if (leaveAdopted(this.state.existing, `thing ${this.definition.name}`, "delete")) return;
    ...
}
```

`ensureOwned` looks the resource up first, and creates it only when there is
none. If the create fails in a way that leaves unknown whether it worked (no
response, 5xx, garbled answer), it looks again a few times before giving up;
a resource found then didn't exist when the step started, so it is the
entity's own.

**Resources that can't carry a marker** (no tags, labels or metadata):
leave out `ownerOf`, and anything found before the create counts as someone
else's. Where the API takes a client token (Route 53's and CloudFront's
CallerReference, EKS's clientRequestToken, Stripe's Idempotency-Key) or has
a free-text field (a description, a comment), use it as the marker instead.
Say how in a comment in the entity's file, which the check reads:
`// ownership: state-only, records have no tags`.

**Upgrading an entity** to this rule must not turn its own resources into
foreign ones: `ownedBefore` (its state already holds the resource's ID and
`existing` isn't set) keeps one it created before it carried a marker as its
own; add the marker on its next update. One recorded as `existing` stays
adopted without `adopt: true`.

**Tests.** Register the three adoption tests with `adoptionContract` from
`src/monkec/test/adoption.ts`: someone else's resource is refused; with
`adopt: true` it is used and nothing is changed or deleted; a create whose
answer is lost leaves a resource that is the entity's own.

**The check.** `CHECK_ONLY=1 ./build.sh` runs `scripts/check-adoption.py`,
which fails a package whose entities find existing resources without
`ensureOwned`, set `state.existing` themselves, have no `adopt` in their
Definition, change or delete an adopted resource in `update()` or
`delete()`, have no owner marker or `// ownership:` comment, or have no
`adoptionContract` test. Packages not converted yet are listed in
`scripts/adoption-pending.txt`; remove a package when you convert it. A line
may opt out with `// adoption: ok <reason>`, and an entity that never looks
for an existing resource says so with `// adoption: none, <reason>`.

`ensureCreated`, which adopts whatever it finds, remains for packages not
converted yet.

`find` needs something the entity chose to look the resource up by: a name,
or a client token the API stores. For resources the API names itself there
is nothing to find, and a lost create response can't be told apart from no
create.

Why look again within the step: when a step throws, the state it set is not
kept, so the next run can't know the previous one already sent the create.

## Deleting

```ts
import { deleteIfExists } from "monkec/resilience";

if (!deleteIfExists(() => this.client.delete(`/things/${this.state.id}`))) {
    cli.output("already deleted");
}
```

A 404 or 410 counts as deleted: the resource was removed elsewhere, or an
earlier delete went through and its response was lost.

## Waiting for operations

When polling an operation, retry the poll requests (they are GETs), and
throw as soon as the operation reports failure. Don't wrap the whole loop in
a `try`/`catch` that keeps polling: that turns "the operation failed" into
"the operation timed out" minutes later. See `waitForOperation` in
`src/neon/neon-base.ts`.
