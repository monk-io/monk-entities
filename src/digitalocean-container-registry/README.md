# DigitalOcean Container Registry

A private container registry on DigitalOcean (`/v2/registries`). An account
can have several registries; they share one subscription tier.

| Entity | What it manages |
|---|---|
| `digitalocean-container-registry/registry` | One registry |

Requests are authenticated with the DigitalOcean provider's token.

```yaml
namespace: my-app

images:
  defines: digitalocean-container-registry/registry
  name: shop-images
  region: fra1
  subscription_tier: basic
  permitted-secrets:
    shop-docker-config: true
```

| Property | Required | Description |
|---|---|---|
| `name` | yes | Name, unique across DigitalOcean: lowercase letters, digits and `-`, up to 63 |
| `region` | yes | Where its data is stored: `nyc3`, `sfo3`, `sfo2`, `ams3`, `sgp1`, `fra1`, `blr1` or `syd1` |
| `subscription_tier` | no | `starter`, `basic` or `professional`; see below |
| `storage_quota_bytes` | no | Ignored: DigitalOcean no longer takes a quota |
| `adopt` | no | Use a registry someone else made, as it is (`false`) |

The tier is the account's, shared by all its registries. It is set when a
registry is made in an account that has no subscription yet (then it is
required: without it, create fails with "set subscription_tier"); otherwise
it is only compared, and a difference is reported, not changed. Each tier
includes a number of registries (`starter`: one); a registry past
it fails with a message saying so: set `name` to the account's registry to
use it, or raise the tier yourself.

State: `name`, `region`, `subscription_tier`, `storage_usage_bytes`,
`server_url` (`registry.digitalocean.com/<name>`, the prefix of image names),
`created_at`, `existing`. `username` and `storage_quota_bytes` are no longer
used: they are cleared when the registry is read, and kept so state written by
older versions still loads.

A registry in the account with the same name that the entity didn't make is
refused: the create fails, saying to set `adopt: true` or choose another
name. With `adopt: true` it is used as it is (`existing` true): update
changes nothing, delete leaves it in place, and `costs` are 0. A registry
can't carry an owner marker (DigitalOcean gives registries no tags or
description), so only the entity's state tells its own registry from
someone else's.

The older version set `existing` on every update, also for a registry it
created, so its state can't tell them apart; such state counts as adopted,
as the adoption rule has it for anything recorded as `existing`. An instance
it made and then updated leaves its registry in place on delete; delete it by
hand if it is no longer wanted. (One it made and never updated has no
`existing`, and is deleted with the entity.)

A name taken by another account fails the create with a clear error. The
region can't change. A create whose response is lost finds the registry it
made (made since the create), and never takes it for someone else's; when
the lookups can't answer, the readiness check looks for it. An update before
anything was made creates as create does, and refuses someone else's
registry the same way.

## Changes from the earlier version

- It uses `/v2/registries`; DigitalOcean deprecated the single-registry
  `/v2/registry` API. Registries of the account that aren't this one are left
  alone. The earlier version took over any registry the account had, even
  with another name, and deleted it on delete.
- `state.username` is gone: it was the user part of the registry's
  credentials, which is a token.
- `create-registry` and `delete-registry` are gone: the lifecycle does that.
- `docker-credentials` is new: it writes the Docker config to a secret
  instead of printing anything. (The earlier README listed a
  `get-docker-credentials` action, but the earlier entity never had one.)
- A registry it didn't make is refused unless `adopt: true` is set; the
  earlier version used it silently.

## Actions

```bash
monk do my-app/images/get-registry
monk do my-app/images/list-registries        # all of the account's
monk do my-app/images/list-repositories
monk do my-app/images/get-storage-usage
monk do my-app/images/run-garbage-collection --type=untagged_manifests_only
monk do my-app/images/docker-credentials --secret=shop-docker-config [--read_write=true] [--expiry_seconds=3600]
monk do my-app/images/get-cost-estimate
monk do my-app/images/costs                  # the monthly cost as JSON, for Monk's billing
```

The tier is billed per account, not per registry, so `costs` reports `amount`
`0.00` for the registry and the tier's monthly price as
`account_base_monthly`, for the billing system to count once per account.

Garbage collection types: `untagged_manifests_only`,
`unreferenced_blobs_only`, `untagged_manifests_and_unreferenced_blobs` (also
taken as `unreferenced_blobs_and_manifests`, its earlier name), or
DigitalOcean's own names, e.g. `unreferenced blobs only`.

The secret written by `docker-credentials` is a Docker `config.json`; mount it
as `~/.docker/config.json`, or use it as an image pull secret.

## Tests

```bash
monk entity check src/digitalocean-container-registry
monk entity test src/digitalocean-container-registry
monk entity test --explore src/digitalocean-container-registry
```

`test/registry.test.ts` runs against a fake of the registries API
(`test/fake-do-registry.ts`), which pages lists as DigitalOcean does
(`page`, `per_page`, `links.pages.next`).
