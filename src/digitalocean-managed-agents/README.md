# DigitalOcean Managed Agents

> **Public preview.** DigitalOcean Managed Agents (Harness Runtime and Action
> Gateway) have been in public preview since 2026-09-21. The API may still
> change, and these entities are built from the published OpenAPI spec and
> tested against a fake of it only; nothing here has run against the real
> API yet (see [Assumptions to check](#assumptions-to-check)).

| Entity | What it manages |
|---|---|
| `digitalocean-managed-agents/environment-config` | A Harness Runtime Environment Config (`/v2/harness-runtime/configs`) |
| `digitalocean-managed-agents/trigger` | A webhook or cron trigger (`/v2/harness-runtime/triggers`) |
| `digitalocean-managed-agents/template` | A custom sandbox template (`/v2/harness-runtime/templates`) |
| `digitalocean-managed-agents/mcp-server` | A remote MCP server and its enabled tools (`/v2/action-gateway/mcp-servers`) |
| `digitalocean-managed-agents/toolbelt` | A versioned toolbelt (`/v2/action-gateway/toolbelts`) |
| `digitalocean-managed-agents/provider-credential` | A provider API key or OAuth client (`/v2/action-gateway/provider-credentials`) |

Requests are authenticated with the DigitalOcean provider's token. List every
secret an entity reads or writes in its `permitted-secrets`.

Every entity works the same way with what is already there and with failures:

- A resource with the same name (or `server_ref`, or provider + display name)
  that someone else made is refused, with an error that says to set
  `adopt: true` or choose another name. With `adopt: true` it is used as it
  is: never changed (no PATCH/PUT), and left in place on delete;
  `state.existing` is `true` for it. None of these resources can carry an
  owner marker (no tags, and their names, display names and descriptions are
  the definition's), so ownership is told from state: a resource is the
  entity's own only if its state records it, or a create whose answer was
  lost made it (see the next point).
- A create whose response is lost doesn't create twice: the entity looks the
  name up again and takes only one created since the create was sent. When
  the lists answer it isn't there, the create is sent once more, within the
  same step. If it still isn't listed, the create doesn't fail (that would
  lose the state that says it was sent): `create_sent` (and `pending_digest`,
  a digest of what was sent) is kept. The readiness check only looks for it
  (it never sends a create); the next update looks, and sends it again only
  when the lists answer that it isn't there; a delete looks for a while
  (about 80 seconds) and deletes every one it finds. The one found is
  recorded as made from what was sent, so a definition or secret changed
  meanwhile is applied by the next update. It is never taken for someone
  else's (but see "Assumptions to check").
- An update finds a resource deleted outside Monk and creates it again. One
  that was adopted is not: it was never the entity's, so the update leaves
  it, and the readiness check says it is gone.
- Changes the API can't apply are refused with an error that says what to do,
  rather than ignored.
- Updates compare what they would send with what is there (or what was last
  sent, for write-only fields) on every update, even with the definition
  unchanged, and send nothing when nothing changed; so a changed secret value,
  or a resource deleted outside Monk, is applied by the next `monk update`
  (an MCP server's API key is the one exception; see below).
- An update (PATCH) whose answer is lost is taken as applied only when the
  fields it changed show the values sent; otherwise it is sent again.
- Secret values come only from secrets, and are never in state, output or
  errors (an API error that quotes a request has them replaced by
  `(hidden)`). What was sent is remembered as a digest that hashes secret
  values with a random key of the entity's (`digest_key`).
- That random key is kept in state unless `digest_key_secret_ref` names a
  secret for it (Environment Config, Trigger, MCP server, Provider
  credential). Anyone who can read state and a digest could test guesses of a
  short secret against them. We recommend setting it (and listing the
  secret in `permitted-secrets`); it is optional only so that existing
  deployments keep working unchanged. The key is read from the secret; a
  missing or empty one gets the key, written by the entity
  (`digest_key_secret` in state) and removed on delete. A key already in
  state moves to the secret, so digests stay the same and nothing is sent
  again; removing the field moves it back. A secret that already holds a
  value the entity didn't write is used as the key, never written over, and
  left on delete.

## Environment Config

A saved environment spec that sessions are created from (`{name, config_id}`).

```yaml
support-agent:
  defines: digitalocean-managed-agents/environment-config
  name: support-agent
  manifest_yaml: |
    apiVersion: agents.digitalocean.com/v1alpha1
    kind: Agent
    spec:
      runtime:
        adapter: opencode
      secrets:
        - name: OPENAI_API_KEY
          source: tenantSecret
          value: ${secret:openai-api-key}
  permitted-secrets:
    openai-api-key: true
```

| Property | Required | Description |
|---|---|---|
| `name` | yes | Config name, unique (ignoring case) among the team's active configs |
| `manifest_yaml` | yes | Environment spec (YAML, flat or `v1alpha1` envelope). `${secret:<name>}` is replaced by that Monk secret's value, as a double-quoted YAML string, when sent. It must be a whole value on its own (`key: ${secret:x}` or `- ${secret:x}`); one in a quoted string, a block scalar, a flow collection or with other text is refused |
| `insights_logs`, `insights_traces`, `insights_metrics` | no | Insights telemetry opt-in, sent beside the manifest |
| `digest_key_secret_ref` | no | Secret holding the key secret digests are hashed with, so state holds no key; list it in `permitted-secrets` (see above). Without it the key is kept in state |
| `adopt` | no | Use an active config of this name that someone else made, as it is (never revised or deleted); without it, such a config is refused |

State: `config_id`, `config_name`, `content_hash`, `agentspec_schema_version`,
`region`, `manifest_digest`, `digest_key`, `digest_key_secret`, `retired_config_ids`,
`create_sent`, `pending_name`, `existing`.

**Configs can't be changed** (the API has no update; "clone to a new config to
change content"). A changed manifest, Insights choice or secret value makes a
new config and then soft-deletes the old one; `state.config_id` is the current
one, and is never deleted as a replaced one. Active names are unique, so a
revision takes `<name>` if no active config holds it, else `<name>--r<n>`
with the lowest `n` no active config holds (`<name>` cut to 56 characters).
A defined name can't end in `--r<n>`, so no other entity's config is named
like a revision of this one (configs named `<name>-<n>` by earlier versions
are still taken as this entity's revisions). A
config that still has active sessions can't be deleted (409): it is kept in
`retired_config_ids` and deleted by a later readiness check or update, and
deleting the entity fails with a message until its sessions end. Sessions
created from a soft-deleted config keep working.

Actions:

```bash
monk do ns/support-agent/get                 # the config with its sanitized manifest
monk do ns/support-agent/list-sessions       # sessions created from it (--status=SESSION_STATUS_ALL for ended ones)
monk do ns/support-agent/start-session --name=demo [--workspace_id=<id>] [--resume_on_topoff=true]
monk do ns/support-agent/regions             # regions the team may use
monk do ns/support-agent/sandbox-sizes       # sandbox sizes and prices
```

## Trigger

Fires an agent run on a webhook delivery or a cron schedule.

```yaml
nightly-check:
  defines: digitalocean-managed-agents/trigger
  name: nightly-check
  kind: cron
  cron_expr: "0 9 * * 1-5"
  timezone: America/New_York
  session_template: |
    apiVersion: agents.digitalocean.com/v1alpha1
    kind: Agent
    spec:
      permissions:
        defaultAction: allow
      runtime:
        adapter: opencode
  prompt_template: Check yesterday's deploys.
  output_mode: slack
  slack_webhook_secret_ref: slack-webhook-url
  permitted-secrets:
    slack-webhook-url: true
```

| Property | Required | Description |
|---|---|---|
| `name` | yes | Trigger name, unique among the team's triggers |
| `kind` | yes | `webhook` or `cron`; can't change |
| `webhook_provider` | no | `github`, `gitlab` or `custom` (default); can't change |
| `cron_expr`, `timezone` | for cron | Cron expression and IANA timezone |
| `session_mode` | no | `fresh` (default: a new session from `session_template` each firing) or `reuse` (resume `bound_session_id`); can't change |
| `session_template` | for fresh | Agent manifest (YAML); `${secret:<name>}` as for configs (a whole value). It must set `spec.permissions.defaultAction` to `allow` or `deny`: a trigger runs unattended, so nobody can be asked |
| `bound_session_id` | for reuse | The paused session to resume |
| `prompt_template` | yes | The prompt sent on each firing |
| `output_mode` | no | `none` (default), `email` or `slack` |
| `output_email` | for email | Address the output goes to |
| `slack_webhook_secret_ref` | for slack | Secret with the Slack incoming webhook URL |
| `paused` | no | Pause the trigger (default `false`) |
| `webhook_secret_ref` | no | Secret the webhook secret goes to (default `<name>-trigger-webhook-secret`) |
| `digest_key_secret_ref` | no | Secret holding the key secret digests are hashed with, so state holds no key; list it in `permitted-secrets` (see above). Without it the key is kept in state |
| `adopt` | no | Use a trigger of this name that someone else made, as it is (never changed or deleted; its webhook secret stays its owner's); without it, such a trigger is refused |

State: `trigger_id`, `name`, `kind`, `status`, `session_mode`, `webhook_url`
(the Payload URL for the external system), `webhook_provider`, `next_run_at`,
`webhook_secret` (the secret's name), `webhook_secret_lost`,
`webhook_secret_stale`, `setup_pending`, `settings_digest`, `digest_key`, `digest_key_secret`,
`create_sent`, `pending_digest`, `existing`.

A webhook trigger's secret is returned once, by the create; it is written to
`webhook_secret_ref`. A changed `webhook_secret_ref` (or `name`, for the
default secret name) moves the value to the new secret and removes the old
one; nothing is rotated. If the secret is lost, the entity rotates it and
writes the new one: with no grace period when the create's answer was lost
(no one has the secret), and with DigitalOcean's default grace period (5
minutes) when the secret was removed from Monk, so a system that still has
the old one keeps working while it is updated. Only a secret confirmed
missing is replaced; one that can't be read (not in `permitted-secrets`, say)
fails the update instead. If a rotation succeeds but writing the new secret
fails, the secret Monk has is stale: it is removed, `webhook_secret_stale` is
set (an update then doesn't fail, and leaves the rest to the readiness
check), and the next update or readiness check rotates again. Deleting the
trigger removes its webhook secret.
The entity writes only to a secret that is missing or its own: if
`webhook_secret_ref` (or the default name) already holds a value it didn't
write, the create fails before a trigger is made, and a renamed
`webhook_secret_ref` fails the update, so a secret someone else owns is
never overwritten or removed on delete. Point it at an unused secret.
An adopted trigger's secret is its owner's: the entity has none, never
rotates it, and leaves it on delete.

Actions:

```bash
monk do ns/nightly-check/get
monk do ns/nightly-check/list-executions [--status=failed]
monk do ns/repo-hook/rotate-secret [--grace_period_seconds=300]   # webhook triggers
```

## Template

A custom sandbox template: an OCI image rebased onto a base template.

```yaml
agent-base:
  defines: digitalocean-managed-agents/template
  name: agent-base
  base_template: coding-opencode
  source_oci_ref: registry.digitalocean.com/my-team/agent-base:1.2
```

| Property | Required | Description |
|---|---|---|
| `name` | yes | Template name; can't change |
| `base_template` | yes | `coding-base`, `coding-claude-code`, `coding-codex`, `coding-hermes`, `coding-opencode` or `langgraph` |
| `source_oci_ref` | yes | The image to build from |
| `adopt` | no | Use a template of this name that someone else made, as it is (never rebuilt or deleted); without it, such a template is refused |

State: `template_id`, `name`, `status`, `base_template`, `source_oci_ref`,
`create_sent`, `existing`.

Create and a changed `base_template`/`source_oci_ref` start a build; the
readiness check waits up to 30 minutes for `TEMPLATE_STATUS_READY` and fails
with the build's error on `TEMPLATE_STATUS_FAILED`. An update of a template
whose last build failed sends its definition again, even unchanged, so a
build that failed for a passing reason (a registry down for a while) is
built again. Actions: `get`, `list-builds`.

DigitalOcean doesn't delete a template while it builds (409 "template has an
active build", seen live). Delete waits for the build to end, then deletes
the template. One delete waits ten minutes in all, shared by every template
it deletes (its own and any a lost create made); a build still running after
that fails the delete with a message saying so.

## MCP server

```yaml
docs-mcp:
  defines: digitalocean-managed-agents/mcp-server
  server_ref: docs
  endpoint: https://mcp.example.com/mcp
  api_key_secret_ref: docs-mcp-key
  enabled_tools: [search, get_page]
  permitted-secrets:
    docs-mcp-key: true
```

| Property | Required | Description |
|---|---|---|
| `server_ref` | yes | Identifier, unique in the team; its tools are `<server_ref>_<name>`; can't change |
| `endpoint` | yes | HTTPS URL of the MCP endpoint (streamable HTTP); can't change |
| `auth` | no | `none`, `secret` or `connection` (default `secret` when a key is given, else `none`); can't change |
| `api_key_secret_ref` | for secret | Secret with the key or token sent in the Authorization header (see below on changing it) |
| `credential_ref` | for secret | Or a reference to a secret stored with DigitalOcean |
| `oauth_client_id`, `oauth_client_secret_ref`, `oauth_authorize_url`, `oauth_token_url`, `oauth_scopes`, `oauth_authorization_ttl_seconds` | for connection | The team's OAuth client; each user authorizes. A changed client secret is rotated in place |
| `discovery_user_id` | for connection | User whose connection discovers and verifies tools |
| `server_description` | no | Shown on the catalog card; can change |
| `enabled_tools` | no | Tools to enable (names or slugs); all others are disabled. Unset leaves tools as they are |
| `digest_key_secret_ref` | no | Secret holding the key secret digests are hashed with, so state holds no key; list it in `permitted-secrets` (see above). Without it the key is kept in state |
| `adopt` | no | Use a server registered under this `server_ref` by someone else, as it is (never changed or deleted); without it, such a server is refused |

State: `server_ref`, `endpoint`, `auth`, `sync_status`, `last_synced_at`,
`tool_count`, `enabled_tools` (slugs), `resync_sent`, `setup_pending`,
`registration_digest` (secret values left out), `credential_digest`,
`digest_key`, `digest_key_secret`, `create_sent`, `existing`.

A new server has no tools: the entity asks DigitalOcean to discover them
(resync), and the readiness check waits for discovery, fails on a failed one
with its reason, and then enables `enabled_tools`. The endpoint, `auth`,
`credential_ref` and OAuth settings can't change once registered (the API
has no way to): a change is refused; delete and create the server again.
Secret values are another matter:

- `auth: connection`: a changed OAuth client secret is rotated in place,
  through the team's OAuth credential the server's `credentialRef` names
  (`PATCH /v2/action-gateway/provider-credentials/{id}`, with the same
  `oauth_client_id`). If other MCP servers use the same credential (not
  checked live; DigitalOcean may make one credential per server), they get
  the new secret too, which is right for servers that use the same OAuth
  client.
- `auth: secret` with `api_key_secret_ref`: DigitalOcean keeps the key and
  can't change it. A changed key doesn't fail updates; each says that the
  server still uses the old key until it is deleted and created again. To
  rotate a key without that, register the server with `credential_ref` (a
  secret stored with DigitalOcean) and rotate it there.

For `auth: connection`, the consent link DigitalOcean returns carries a token
and is not printed; authorize in the control panel. Actions: `get`,
`list-tools`, `resync [--user_id=<id>]`.

## Toolbelt

```yaml
support-tools:
  defines: digitalocean-managed-agents/toolbelt
  name: support-tools
  display_name: Support tools
  tools: [docs_search, exa_web_search, jira_create_issue@2]
```

| Property | Required | Description |
|---|---|---|
| `name` | yes | Unique among active toolbelts; `a-z0-9_-`, not `search`; can't change |
| `display_name` | no | Label; set at create, can't change |
| `toolbelt_description` | no | Description; set at create, can't change |
| `tools` | no | Catalog tool slugs, optionally pinned as `<slug>@<version>`; the toolbelt holds exactly these |
| `adopt` | no | Use a toolbelt of this name that someone else made, as it is (never changed or deleted); without it, such a toolbelt is refused |

State: `name`, `version`, `reference` (`toolbelt:<name>@<version>`, what a
session's tools name), `tools`, `create_sent`, `existing`.

Changing `tools` adds and removes members through `tools/add` and
`tools/remove`; each change that changes membership makes a new version, and
`state.reference` follows it. New members are added first and dropped ones
removed last, so a failure loses none. The API adds a pin only at the tool's
current released version, so a new pin is checked first against
`/v2/action-gateway/tools/{slug}/versions` and refused, changing nothing, if
it isn't that version; a member whose pin moves is removed and added again
with it (and added back at its old pin if that fails). Action:
`get [--version=<n>]`.

## Provider credential

```yaml
wiki-credential:
  defines: digitalocean-managed-agents/provider-credential
  provider: wiki          # the server_ref of an MCP server that takes no key
  display_name: wiki
  kind: none
```

A provider takes only the kinds DigitalOcean allows for it: `none` only for
a registered MCP server that needs no credentials, which DigitalOcean names
after the server whatever `display_name` says, and which can't be changed
afterwards; `api_key` and `oauth_client` only for catalog providers that
take them (on 2026-12-03, `exa` took no `api_key`). Anything else is
refused by DigitalOcean when the credential is created.

| Property | Required | Description |
|---|---|---|
| `provider` | yes | Catalog provider slug; can't change |
| `display_name` | yes | Label, unique per provider ignoring case; can change (for kind `none`, DigitalOcean uses the server's reference) |
| `kind` | yes | `api_key`, `oauth_client` or `none`; can't change |
| `api_key_secret_ref` | for api_key | Secret with the API key |
| `client_id`, `client_secret_ref` | for oauth_client | The OAuth client; `client_id` can't change |
| `base_url` | no | Provider API origin, where the provider takes one; removing it clears it (sends `""`) |
| `credential_parameters` | no | Non-secret settings of providers that declare them (not with `base_url`, which DigitalOcean derives from them); can change, can't be removed |
| `reusable_by_team` | no | Share with the team; can't be undone |
| `redirect_url` | no | OAuth redirect URI; can't change |
| `digest_key_secret_ref` | no | Secret holding the key secret digests are hashed with, so state holds no key; list it in `permitted-secrets` (see above). Without it the key is kept in state |
| `adopt` | no | Use a credential with this provider and display name that someone else made, as it is (never changed or deleted); without it, such a credential is refused |

State: `id` (for a connection's `credential.team_credential.credential_id`),
`provider`, `display_name`, `kind`, `status`, `scope`, `base_url`,
`client_id`, `sent_digest`, `base_url_sent`, `params_sent`, `digest_key`, `digest_key_secret`,
`create_sent`, `pending_digest`, `existing`.

A changed secret value is sent as a rotation (PATCH): the credential keeps its
ID and connections. Deleting it deletes the connections that use it. A
disabled credential fails the readiness check (it can't be enabled again
through the API). Action: `get`.

## Not covered

- **Sessions** (`/v2/harness-runtime/sessions`, checkpoints, fork, exec,
  workspace transfers, events, port-forward) are runtime things, started from
  a config (`start-session`) rather than declared.
- **Persistent workspaces** (`/v2/harness-runtime/workspaces`) are a separate
  preview, enabled per team.
- **Provider logins** (`/v2/harness-runtime/auth/{provider}`) are interactive.
- Action Gateway **connections**, **users** and **end user limits** are per
  end user; **sessions** are runtime; **endpoints** and **output views** are
  not covered yet; the **data plane** (`actions.do-ai.run`) is for agents.
- Config **clone**: a revision is a create from the definition instead.

## Seen live

- On 2026-12-04 the harness runtime (`/v2/harness-runtime/...`: configs,
  triggers, templates) answered about one request in six with `403 You are
  not authorized to perform this operation`, and the same request a moment
  later with 200. Such a 403 is retried, as a refusal is safe to send again;
  a 403 that stays still fails, after five retries (about a minute). The action
  gateway (MCP servers, toolbelts, provider credentials) didn't do this, and
  its 403s are not retried.

## Assumptions to check

Read from the spec, to check against the real API:

- Lists that may be empty are assumed to carry the (empty) list key; a list
  answer without it is treated as malformed.
- `GET /v2/harness-runtime/configs/{id}` is assumed to answer 404 for a
  soft-deleted config (the spec says it gets an *active* config).
- A lost create is recognized by its name and a `created_at`/`createdAt`
  no more than 5 minutes before the create was sent; MCP servers and
  toolbelts are read by name directly, the others found in their lists. A
  toolbelt's `created_at` is its latest version's. None of these resources
  has a field the entity could mark as its own instance's (names, display
  names and descriptions are the user's), so this is the residual risk: a
  resource with the same name that someone else creates in that window,
  while a lost create of this entity is pending and its own was never made,
  is taken as this entity's (and deleted with it). Revisions of an
  Environment Config are named `--r<n>`, which no other entity's defined
  name can be, so only something outside Monk can take such a name.
- A lost create that DigitalOcean lists only after a delete's looks (about 80
  seconds) is left behind.
- A PATCH applies whole: one whose changed fields show the values sent was
  applied, write-only ones (secret material, a trigger's output and template)
  included.
- `GET /v2/action-gateway/tools/{slug}/versions` marks the current release
  `latest`, and its `version` (`v3`) is the number pins use (`@3`); an MCP
  server's tools aren't listed (404), and their pins are left to the API.
- A connection MCP server's `credentialRef` is the ID of its team OAuth
  credential, which takes `client_id` and `client_secret` in a PATCH.
- A missing Monk secret is told by its error saying "not found" (or "does not exist", "no such secret"); any other
  error reading it is not taken as missing.
- Discovery that answered 202 is assumed done when `lastSyncedAt` is set.
- Trigger: `webhook_secret` only in the create answer and rotations, as the
  spec says.

## Tests

```bash
monk entity check src/digitalocean-managed-agents
monk entity test src/digitalocean-managed-agents
monk entity test --explore src/digitalocean-managed-agents
```

`test/<entity>.test.ts` run against a fake of both APIs
(`test/fake-do-managed-agents.ts`), answered in the spec's shapes, with
helpers in `test/harness.ts` and `test/gateway.ts`; `test/adoption.test.ts`
runs the adoption contract (`src/monkec/test/adoption.ts`) for every entity.
There is no recording
against real DigitalOcean yet. A failing secret write (a rotated webhook
secret that can't be stored) can't be injected in the test harness, so that
path has no test.

`test/faults.snap` accepts non-benign outcomes of one cause only: a trigger
create whose answer is lost loses the webhook secret with it, so the entity
rotates the secret, which exploring reports as `duplicate` (a rotation the
normal run doesn't make). That is the only way to get a usable secret again.
