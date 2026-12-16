# DigitalOcean Inference

Models served on dedicated GPUs with DigitalOcean Dedicated Inference, and an
access token for their endpoint, kept in a secret; and model routers, which
send each prompt to a serverless model picked by its task.

| Entity | What it manages |
|---|---|
| `digitalocean-inference/dedicated-inference` | One Dedicated Inference (`/v2/dedicated-inferences`) |
| `digitalocean-inference/model-router` | One serverless inference model router (`/v2/gen-ai/models/routers`) |

Requests are authenticated with the DigitalOcean provider's token.

Serverless inference keys (model access keys) are not managed here: the
API reference still lists `/v2/gen-ai/models/api_keys`, but on 2026-12-03
DigitalOcean answered both its list and its create with `404 not found`, so
they can only be made in the control panel.

## Dedicated Inference

```yaml
namespace: my-app

chat-models:
  defines: digitalocean-inference/dedicated-inference
  name: chat-models
  region: atl1
  model_deployments:
    - model_slug: mistralai/Mistral-7B-Instruct-v0.3
      accelerators:
        - accelerator_slug: gpu-mi300x1-192gb
  permitted-secrets:
    chat-models-dedicated-inference-token: true
```

| Property | Required | Description |
|---|---|---|
| `name` | yes | Name, unique in the team: letters, digits, `_` and `-` |
| `region` | yes | `atl1`, `nyc2` or `tor1` |
| `model_deployments` | yes | Models to serve: `model_slug`, `model_provider` (default `hugging_face`), `accelerators` (`accelerator_slug`, `scale` default 1, `type` default `prefill_decode`) |
| `vpc_uuid` | no | VPC (default: the region's default VPC) |
| `enable_public_endpoint` | no | Expose a public endpoint (default `true`) |
| `hugging_face_token_secret_ref` | no | Secret with a Hugging Face token, for gated models |
| `create_token` | no | Keep an endpoint access token in a secret (default `true`) |
| `token_secret_ref` | no | Secret for the token (default `<name>-dedicated-inference-token`) |
| `adopt` | no | Use a Dedicated Inference of this name that someone else made, as it is (below) |

List every secret the entity reads or writes in `permitted-secrets`.

State: `id`, `name`, `status` (`new`, `provisioning`, `updating`, `active`,
`deleting`, `error`), `region`, `vpc_uuid`, `public_endpoint` and
`private_endpoint` (URLs, `https://...`), `token_id`, `token_secret`, `existing`.

Create and update return at once; the readiness check waits until the
Dedicated Inference is `active`, and fails
on `error`. When GPUs are short DigitalOcean keeps trying for an hour or
two, so the check waits up to 2.5 hours (300 checks, 30 seconds apart). An update sends the whole spec and keeps each model's deployment
(matched by `model_slug`), so changing a model's GPUs doesn't redeploy it anew.
An update that changes nothing in the spec sends nothing, since DigitalOcean
would redeploy anyway; the Hugging Face token is sent on create and with spec
changes.
Deleting waits until DigitalOcean no longer has it. A delete tried again while
one is being deleted (DigitalOcean refuses it with `403` "operation in
progress") counts as done; the same holds for instances a lost create made.

A Dedicated Inference with the same name that this entity didn't make is
refused, with an error saying to set `adopt: true` or choose another name: it
bills by the hour for its GPUs, so it is never taken over by accident. A
Dedicated Inference can't carry a marker (no tags or description), so the
entity tells its own by its state: one found by name before its create is
someone else's. With `adopt: true` it is used as it is (`existing` is true):
never redeployed, changed or deleted. No access token is made for it (making
one would change it), so the entity keeps no token and writes no secret. A
create whose response is lost finds the one it made (by name, made since the
create) instead of making a second; it is never sent again while one with
the name is there, as DigitalOcean refuses a second of a name.
When the lookups can't answer, create doesn't fail: the readiness check looks
for it (it never sends a create), and delete deletes what it finds.
DigitalOcean's list doesn't always show names, so instances listed without
one are read one by one to find the name.

### The access token

The token DigitalOcean returns on create is written to the secret
`token_secret_ref`; it is never in state or output. A token's value is shown
only once, so when it is lost (a lost create response, a deleted secret)
the entity makes a new token, `monk-<name>-<random>`, and revokes
the one it had. A token create couldn't keep is made by the readiness check
that finds the Dedicated Inference `active`, once, not by every check before.

```yaml
app:
  defines: runnable
  permitted-secrets:
    chat-models-dedicated-inference-token: true
  variables:
    endpoint:
      type: string
      value: <- connection-target("models") entity-state get-member("public_endpoint")
      env: INFERENCE_URL
    token:
      type: string
      value: <- secret("chat-models-dedicated-inference-token")
      env: INFERENCE_TOKEN
```

### Actions

```bash
monk do my-app/chat-models/get            # the Dedicated Inference
monk do my-app/chat-models/sizes          # GPU sizes and prices by region
monk do my-app/chat-models/list-tokens    # token IDs and names
monk do my-app/chat-models/create-token --name=ci --secret=ci-inference-token
monk do my-app/chat-models/revoke-token --token_id=<id>
monk do my-app/chat-models/rotate-token   # new token in the entity's secret
```

On an adopted Dedicated Inference, `create-token`, `revoke-token` and
`rotate-token` are refused: the entity doesn't change it.

## Model router

A model router is one model name for serverless inference. It sends each
prompt to a model picked by the kind of task the prompt is (summarization,
translation, code generation, ...), and falls back on other models when the
picked one fails. Clients call it like a model, by its name, with a model
access key made in the control panel. It costs nothing until it is called.

```yaml
namespace: my-app

chat-router:
  defines: digitalocean-inference/model-router
  name: chat-router
  router_description: Routes chat traffic
  preset: general
```

Or with a configuration of its own:

```yaml
support-router:
  defines: digitalocean-inference/model-router
  name: support-router
  fallback_models:
    - openai-gpt-5.4-mini
  policies:
    - task_slug: summarization
      models: [openai-gpt-5.4-mini, glm-5.3-flash]
      prefer: cheapest
    - custom_task:
        name: Ticket triage
        description: Sort support tickets by product and urgency
      models: [glm-5.3-flash]
```

| Property | Required | Description |
|---|---|---|
| `name` | yes | Name, unique in the team: lowercase `a-z`, `0-9` and `-`, at most 255 characters; the model name clients call |
| `router_description` | no | Description |
| `preset` | no | Router preset slug (`general`, `writing`, `software-engineering`, `knowledge-base-document`); its policies and fallback models are used where `policies` or `fallback_models` are not set |
| `fallback_models` | no* | Models to fall back on, in order; at least one, from here or from the preset |
| `policies` | no | Task routing: each has `task_slug` (a task preset) or `custom_task` (`name`, `description`), `models`, and `prefer` (`none`, `cheapest` or `fastest`; default `none`) |
| `adopt` | no | Use a router of this name that someone else (or DigitalOcean) made, as it is (below) |

`monk do <router>/presets` lists the router presets and the task presets.

State: `id` (UUID), `name`, `existing`.

Create and update answer at once; the router is ready when DigitalOcean
returns it. An update sends the whole configuration again (PUT), and can
rename the router; there is no field that can't change. A router the entity
made that was deleted outside Monk is created again by the next update. A preset is read
again on each update, so a router follows DigitalOcean's changes to it. The deprecated
`regions` field is never sent: routers serve every region.

A router with the same name that this entity didn't make is refused, with
an error saying to set `adopt: true` or choose another name. A router can't
carry a marker (no tags; its description is the definition's), so the
entity tells its own by its state: one found by name before its create is
someone else's. With `adopt: true` it is used as it is (`existing` is true):
never changed, and left in place on delete. When an adopted router is gone,
update and the readiness check fail and say so; it isn't made again, since
it wasn't the entity's. DigitalOcean puts a router it manages,
`inference-router`, in the team; an entity named so needs `adopt: true`, and
only reads it. A create whose
response is lost finds the router it made (by name, made since the create)
instead of making a second; DigitalOcean's list may show routers without their
creation time, so each one with the name is read for it.

Seen live (2026-12-03), unlike the API reference: the list showed only
`uuid`, `name` and `description` of the managed router (no `config`, no
times); the managed `inference-router` is read without `config` or times; the
presets lists page with `links` that point at
`/v2/gen-ai/models/router-presets` and `/router-task-presets`. Creating,
renaming and deleting a router worked, and DigitalOcean answered each with
`200` at once.

### Actions

```bash
monk do my-app/chat-router/get       # name, description, fallback models, policies
monk do my-app/chat-router/presets   # router presets and task presets
```

## Tests

```bash
monk entity check src/digitalocean-inference
monk entity test src/digitalocean-inference
monk entity test --explore src/digitalocean-inference
```

`test/dedicated-inference.test.ts` runs against a fake of the Dedicated
Inference API (`test/fake-do-inference.ts`), and `test/model-router.test.ts`
against a fake of the model router API (`test/fake-do-routers.ts`).
`test/lifecycle.test.ts` replays live runs against real DigitalOcean; its
header says how to record them again.
