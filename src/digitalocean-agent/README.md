# DigitalOcean Agent

An agent on DigitalOcean's Agent Platform (GenAI): its model, instruction and
settings, knowledge bases, guardrails, endpoint visibility, and an API key for
its endpoint.

| Entity | What it manages |
|---|---|
| `digitalocean-agent/agent` | One agent (`/v2/gen-ai/agents`) |
| `digitalocean-agent/knowledge-base` | A knowledge base and its data sources (`/v2/gen-ai/knowledge_bases`) |
| `digitalocean-agent/workspace` | A workspace grouping agents (`/v2/gen-ai/workspaces`) |
| `digitalocean-agent/provider-key` | An OpenAI or Anthropic API key for agents (`/v2/gen-ai/openai/keys`, `/v2/gen-ai/anthropic/keys`) |
| `digitalocean-agent/evaluation-test-case` | An evaluation test case, its dataset, and evaluation runs against agents (`/v2/gen-ai/evaluation_*`) |

Requests are authenticated with the DigitalOcean provider's token.

## Agent

```yaml
namespace: my-app

agent:
  defines: digitalocean-agent/agent
  name: weather-agent
  instruction: "be a weather reporter"
  model_id: "OpenAI GPT-oss-120b"
  region: tor1
  visibility: public
  api_key_secret_ref: weather-agent-api-key
  permitted-secrets:
    weather-agent-api-key: true
```

| Property | Required | Description |
|---|---|---|
| `name` | yes | Agent name |
| `instruction` | yes | System instruction |
| `model_id` | one of these | Model name, inference name or UUID, e.g. `OpenAI GPT-oss-120b` or `openai-gpt-oss-120b`; `monk do <agent>/models` lists them |
| `model_uuid` | | Model UUID |
| `inference_name` | | Alias of `model_id` |
| `agent_description` | no | Description, not used in inference (sent as `description`) |
| `region` | no | Region slug, e.g. `tor1` |
| `project_id` | no | Project ID (default: the account's default project) |
| `workspace_uuid` | no | Workspace UUID |
| `tags` | no | Tags |
| `knowledge_base_uuids` | no | Knowledge bases; the agent is kept to exactly these |
| `guardrail_uuids` | no | Guardrails; the agent is kept to exactly these |
| `temperature`, `top_p`, `max_tokens`, `k` | no | Model and retrieval settings |
| `provide_citations` | no | Whether responses cite their sources |
| `retrieval_method` | no | `rewrite`, `step_back`, `sub_queries` or `none` |
| `visibility` | no | `public` or `private` (default: as DigitalOcean deploys it) |
| `create_api_key` | no | Whether to make an endpoint API key (default `true`) |
| `api_key_secret_ref` | no | Secret the API key is written to (default `<name>-agent-api-key`); list it in `permitted-secrets` |
| `adopt` | no | Use an agent someone else made, as it is: the one agent with this `name` (default `false`) |

`public_endpoint` and `publish` are ignored: only `visibility: public` makes
an endpoint public. Older versions sent them to an endpoint DigitalOcean
doesn't have, so agents made with them stayed private, and they stay private
after an upgrade.
`wait_ready`, `wait_timeout_sec` and `wait_interval_sec` are ignored: the
readiness check waits for the deployment.

State: `id`, `name`, `status` (e.g. `deploying`, `running`), `endpoint`,
`visibility`, `model_uuid`, `api_key_uuid`, `api_key_secret`, `existing`,
and `endpoint_api_key` while `api_key_secret_ref` isn't set.

The agent is ready when its deployment is running; the readiness check then
sets the endpoint visibility, and finishes what create couldn't (settings,
guardrails, the API key): only on that check, so checks that aren't ready
make no key and give none a new secret. A failed deployment fails the check. Updates send
the whole definition and don't wait for the agent to redeploy. Deleting the
agent waits until DigitalOcean no longer has it, and removes the API key's
secret.

The agent is tagged `monk:<instance path>:<random>`, so a create whose response
is lost finds the agent it made instead of making a second one. Create looks
for it a few times; when the listings answer that it isn't there, the create is
sent again, with the same tag. When they can't answer, create doesn't fail
(that would lose the tag): it keeps the tag, and the readiness check looks for
the agent by it. The readiness check never sends a create; an update sends it
again if the agent is never listed. Delete deletes every agent with the tag
(a create sent again while the listings lag may have made two).

The tag is the agent's owner marker. DigitalOcean doesn't keep agent names
unique, so another agent with the same name is no conflict: without `adopt`
it is left alone, and the entity makes its own. With `adopt: true` the entity
uses the one agent with its `name` (it fails if there are several, and makes
its own if there is none): `existing` is true in state, the readiness check
only reads it (status and endpoint), and create, update and delete never
change, tag or delete it; no API key is made for it, so `endpoint_api_key`
and `api_key_secret` stay empty. Agents made by older versions of the entity
(no tag, `existing: false` in state) stay the entity's own; the next update
adds the tag.

An update of an agent that was deleted outside Monk creates it again, with a
new API key written to the same secret.

### The API key

The entity makes one API key for the endpoint and writes it to the secret
`api_key_secret_ref`. The key is never in state or in any output. An app reads
it like any secret:

```yaml
app:
  defines: runnable
  permitted-secrets:
    weather-agent-api-key: true
  variables:
    defines: variables
    endpoint-url:
      type: string
      value: <- connection-target("agent") entity-state get-member("endpoint")
      env: ENDPOINT_URL
    endpoint-api-key:
      type: string
      value: <- secret("weather-agent-api-key")
      env: ENDPOINT_API_KEY
```

```bash
curl -X POST "$ENDPOINT_URL/api/v1/chat/completions" \
  -H "Authorization: Bearer $ENDPOINT_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"messages":[{"role":"user","content":"Weather in Paris?"}],"stream":false}'
```

The secret must not exist yet, unless the entity wrote it: the entity never
writes over a secret it didn't write (delete would remove it too), so a create
or update whose `api_key_secret_ref` names a secret that is already there fails
and asks for another name. A secret written by an earlier try of the same step
(one whose key, with that name, is on the entity's own agent) is written again.
A secret the entity can't read (not in `permitted-secrets`) counts as not there.

Older versions kept the key only in state, as `endpoint_api_key`, and
templates written for them read it from there
(`entity-state get-member("endpoint_api_key")`). So that they keep working, a
definition without `api_key_secret_ref` still gets the key in state as
`endpoint_api_key`, as well as in its secret. Anyone who can read the entity's
state can read the key then. Set `api_key_secret_ref` to keep it only in the
secret: the next update clears it from state, and readers must then take it
from the secret.

An agent made by an older version gets its key written to the secret on the
next readiness check or update; it is kept and not replaced.

### Actions

```bash
monk do my-app/agent/get                       # the agent, API key secrets hidden
monk do my-app/agent/models                    # models an agent can use
monk do my-app/agent/list-api-keys               # key UUIDs and names
monk do my-app/agent/create-api-key --name=ci --secret=ci-agent-key
monk do my-app/agent/regenerate-api-key          # new secret for the entity's key
monk do my-app/agent/delete-api-key --api_key_uuid=<uuid>
```

`revoke-api-key` is an alias of `delete-api-key`. `set-guardrails`,
`set-knowledge-bases`, `deploy` and `make-public` are gone: set
`guardrail_uuids`, `knowledge_base_uuids` and `visibility` instead.

## Knowledge base

```yaml
docs:
  defines: digitalocean-agent/knowledge-base
  name: product-docs
  region: tor1
  embedding_model: gte-large-en-v1.5
  data_sources:
    - spaces_bucket: my-docs
      spaces_region: nyc3
    - web_url: https://example.com/docs
      crawling_option: path
```

| Property | Required | Description |
|---|---|---|
| `name`, `region` | yes | Name and region |
| `embedding_model` | yes | Embedding model: name, inference name or UUID; `monk do <kb>/models` lists them |
| `data_sources` | no | Documents to index; the knowledge base is kept to exactly these. Each is a Spaces bucket (`spaces_bucket`, `spaces_region`, `item_path`) or a website (`web_url`, `crawling_option`: `scoped`, `path`, `domain`, `subdomains` or `sitemap`; `embed_media`), with an optional `chunking_algorithm` (`section_based`, `hierarchical`, `semantic`, `fixed_length`) |
| `project_id` | no | Project (default: the account's default project) |
| `database_id` | no | OpenSearch database to use (default: DigitalOcean makes one) |
| `size` | no | Size of the database DigitalOcean makes: `small`, `medium`, `large`, `extra_large` |
| `vpc_uuid`, `tags` | no | VPC for the database; tags |
| `adopt` | no | Use a knowledge base someone else made, as it is: the one with this `name` (default `false`) |

State: `id` (give it to an agent's `knowledge_base_uuids`), `name`,
`database_id`, `database_status`, `indexing` (status of the last indexing job),
`existing`.

It is ready when its database is online. Data sources that were never
indexed are indexed on update (only those, since indexing costs embedding
tokens), unless indexing is running. `region`, `embedding_model` and a given
`database_id` can't change; an update that changes them fails. An update of a
knowledge base that was deleted outside Monk creates it again, and deletes the
OpenSearch database DigitalOcean made for the old one (as delete would).

DigitalOcean doesn't delete the OpenSearch database it made for a knowledge
base along with it, and the database bills on. So the entity deletes it,
unless `database_id` was given, `keep_database: true` is set, or another
knowledge base uses it.

Like the agent, it is tagged `monk:<instance path>:<random>`, and a lost create
is handled the same way: create looks for it by the tag, sends it again only
when the listings answer that it isn't there, and otherwise leaves it to the
readiness check, which only looks. Delete deletes every knowledge base with the
tag, each with the database DigitalOcean made for it (by the rules above).

The tag is the knowledge base's owner marker. As with agents, names aren't
unique, so another knowledge base with the same name is left alone and the
entity makes its own, unless `adopt: true`: then it uses the one with its
`name` (it fails if there are several): `existing` is true in state, and
create, update, delete and `reindex-now` never change, index or delete it or
its database.

Actions: `get`, `models`, `data-sources`, `reindex-now`.

## Workspace

```yaml
support:
  defines: digitalocean-agent/workspace
  name: support
  workspace_description: Support agents

agent:
  defines: digitalocean-agent/agent
  # ...
  workspace_uuid: <- connection-target("workspace") entity-state get-member("id")
  connections:
    workspace:
      runnable: my-app/support
      service: data
```

Put agents in a workspace with the agent's `workspace_uuid`, as above: the
agent then depends on the workspace, so it is deleted first.
DigitalOcean won't delete a workspace that still has agents, and the entity
doesn't move or delete them; such a delete fails and names the agents.

`agent_uuids` moves existing agents (made elsewhere) into the workspace; agents
are never moved out (DigitalOcean can only move agents into another
workspace). A workspace can't carry an owner marker (no tags, and its
description is yours), so one with the same name that is there before the
create is someone else's: create fails and says to set `adopt: true` or
choose another name. With `adopt: true` it is used as it is: it is never
changed (its name, description and agents are its owner's, so `agent_uuids`
are not moved into it; create and update say so), and it is left in place on
delete; then `existing` is true in state. A create whose response is lost
finds the workspace it made (by name, made since the create), which is the
entity's own.

An update of a workspace the entity made that was deleted outside Monk creates
it again; until then the readiness check fails and says so. An adopted one is
not made again. State: `id`, `name`, `existing`. Action: `agents`.

## Provider key

```yaml
openai-key:
  defines: digitalocean-agent/provider-key
  provider: openai          # or anthropic
  name: team-openai
  api_key_secret_ref: team-openai-key
  permitted-secrets:
    team-openai-key: true
```

Optional: since 2026-02-19 DigitalOcean calls OpenAI and Anthropic models
with its own keys by default, so agents need none of these. Add one only to
bill the provider's models to your own provider account.

| Property | Required | Description |
|---|---|---|
| `provider` | yes | `openai` or `anthropic`; can't change |
| `name` | yes | Key name; changing it renames the key in place |
| `api_key_secret_ref` | yes | Secret holding the provider's API key; list it in `permitted-secrets` |
| `digest_key_secret_ref` | no | Secret holding the key the API key's digest is hashed with, so state holds no key; list it in `permitted-secrets`. Without it the key is kept in state |

The key is read from the secret and sent to DigitalOcean, which checks it with
the provider: a key the provider doesn't take fails the create (or update)
with DigitalOcean's `invalid openai api key` / `invalid anthropic key` (seen
live), and the key is never printed. It is never kept in state either: state
keeps a digest of it, hashed with a random key of the instance's own. Every
update reads the secret, and a new value is sent in place (the key keeps its
UUID and the agents that use it). DigitalOcean never returns the key.

That random key is kept in state unless `digest_key_secret_ref` names a
secret for it. Anyone who can read state and the digest could test guesses of
a short API key against them. We recommend setting it (and listing the
secret in `permitted-secrets`); it is optional only so that existing
deployments keep working unchanged. The key is read from the secret; a
missing or empty one gets the key, written by the entity and removed on
delete. A key already in state moves to the secret, so the digest stays the
same and nothing is sent again; removing the field moves it back. A secret
that already holds a value the entity didn't write is used as the key, never
written over, and left on delete.

A provider key can't carry an owner marker (no tags or free-text field), so
one with the same provider and name that is there before the create is
someone else's: create fails and says to set `adopt: true` or choose another
name. With `adopt: true` it is used as it is: never changed (no API key is
sent to it), and left in place on delete; then `existing` is true in state.
A create whose response is lost finds the key it made (by name, made since
the create), which is the entity's own. Delete refuses while agents use the key (it names them), since
they would lose it.

State: `id`, `name`, `provider`, `existing`. Actions: `get` (the key's details,
never the key), `agents` (the agents that use it).

## Evaluation test case

```yaml
support-eval:
  defines: digitalocean-agent/evaluation-test-case
  name: support-basics
  test_case_description: Two easy questions
  workspace_uuid: <- connection-target("workspace") entity-state get-member("id")
  metrics: ["Correctness (general hallucinations)"]
  star_metric: Ground truth faithfulness
  success_threshold_pct: 50
  rows:
    - query: What is 2+2?
      expected_response: "4"
    - query: What color is the sky on a clear day?
      expected_response: Blue
  connections:
    workspace:
      runnable: my-app/support
      service: data
```

| Property | Required | Description |
|---|---|---|
| `name` | yes | Test case name |
| `workspace_uuid` | yes | Workspace the test case belongs to (DigitalOcean requires one); can't change |
| `metrics` | yes | Metrics to score, by name or UUID; `monk do <instance>/metrics` lists them |
| `star_metric` | yes | The metric that decides whether a run passes; it is scored too |
| `success_threshold_pct` | no | Pass threshold of the star metric, 0 to 100, for a percentage metric |
| `success_threshold` | no | Pass threshold of the star metric, for a number metric |
| `rows` | one of | The dataset: each row a `query` and an optional `expected_response` (the ground truth, which metrics such as Ground truth faithfulness need) |
| `dataset_uuid` | one of | An existing evaluation dataset to use instead of `rows`; never deleted |
| `test_case_description` | no | Description; DigitalOcean gets it with the owner marker `monk.io/owner=<instance path>` on its last line |
| `adopt` | no | Use a test case someone else made (same name), as it is (default `false`) |

The entity writes `rows` as a CSV file (`query`, `expected_response`
columns), uploads it through a presigned URL DigitalOcean hands out, and
registers it as an evaluation dataset named `<name>-<digest of the rows>`.
Changed rows make a new dataset; the test case is switched to it, and the old
one is deleted. A name, description, metric or threshold change is sent in
place (DigitalOcean counts a new test case version when the metrics or
dataset change).

Actions:

| Action | What it does |
|---|---|
| `run --agent_uuids=<uuid,...>` | Starts an evaluation run against each agent (or `--agent_deployment_names=<name,...>`); `--run_name=<name>` names it. Each run bills the inference tokens its prompts (and the judging) use, so keep datasets small |
| `runs` | Lists the test case's runs: status, pass or fail, star metric score |
| `results --run=<uuid>` | A run's scores, overall and per prompt (default: the latest run); `--wait=<seconds>` waits for it to finish |
| `metrics` | Lists the metrics a test case can score |
| `get` | Shows the test case |

**Delete can't delete the test case.** DigitalOcean's API has no way to
delete an evaluation test case (the API reference lists none, and a DELETE
answers 405, seen live). Delete deletes the dataset the entity made, says that
the test case is left in place (by name and UUID), and forgets it. Deleting
the workspace doesn't delete the test case either (seen live):
it stays in the API's list with no workspace, the control panel no longer
shows it, and a PUT can't move it to another workspace (DigitalOcean answers
200 and ignores `workspace_uuid`, seen live). Only DigitalOcean support can
remove such a test case; it holds no data and costs nothing. So delete the
workspace only after the test cases in it are no longer wanted, and expect
them to stay.

A test case left this way has no dataset, so it can't run. Test cases carry
no tags, so the entity puts its owner marker (`monk.io/owner=<instance path>`)
on the last line of the test case's description. A later create from the
same instance (running the same stack again, say) finds the test case by
name, sees its marker, takes it over and gives it a new dataset; one in
another workspace fails the create, since a test case's workspace can't
change.

A test case with the same name and no marker of this instance is someone
else's: create fails and says to set `adopt: true` or choose another name.
With `adopt: true` it is used as it is: never changed, left in place on
delete, and `existing` is true in state. A create whose response is lost (the
dataset's or the test case's) finds what it made, by name, made since the
create, which is the entity's own. The
dataset's name is kept with the pending create, so when the rows change before
it is found, it is still found by that name, and deleted (it holds the old
rows) before the new dataset is made.

Seen live, and different from the API reference: a test case can't be read
by UUID (`GET /v2/gen-ai/evaluation_test_cases/{uuid}` answers 405), so the
entity reads the list; the star metric's threshold is never returned; empty
evaluation lists are answered `{}`; a dataset can be deleted while a test
case uses it; sending the same metrics again doesn't count a new version; and
a finished run may have no `pass_status` (then `runs` and `results` show the
star metric's score without passed or failed).

State: `id`, `name`, `version`, `workspace_uuid`, `dataset_uuid`,
`dataset_name`, `dataset_made`, `existing`.

Not covered: model evaluations (`/v2/gen-ai/model_evaluation_*`, scoring
models rather than agents), custom metrics, and multi-turn datasets.

## Tests

```bash
monk entity check src/digitalocean-agent
monk entity test src/digitalocean-agent
monk entity test --explore src/digitalocean-agent
```

`test/agent.test.ts` runs against a fake of the Agent Platform API (`test/fake-do-agents.ts`);
`test/knowledge-base.test.ts` covers knowledge bases and workspaces against `test/fake-do-kb.ts`;
`test/provider-key.test.ts` and `test/evaluation-test-case.test.ts` run against
`test/fake-do-evaluations.ts`. `test/lifecycle.test.ts` replays recordings of
live runs (its header says how to record them again); a live provider key
lifecycle needs a real OpenAI or Anthropic key, since DigitalOcean checks it
with the provider, so the recorded provider key test only records the refusal
of a fake key.
