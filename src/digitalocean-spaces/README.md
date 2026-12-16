# DigitalOcean Spaces

This module manages DigitalOcean Spaces (S3-compatible object storage):
Spaces access keys, and Spaces (buckets) with their versioning, CORS,
lifecycle rules and tags.

## Entities

- `digitalocean-spaces/spaces-keys`: A Spaces access key, written to two secrets.
- `digitalocean-spaces/spaces-bucket`: Create/delete Space (bucket) using S3-compatible client with credentials from secrets.

## Spaces keys

```yaml
shop-keys:
  defines: digitalocean-spaces/spaces-keys
  name: shop
  grants:
    - bucket: shop-assets
      permission: readwrite
  access_key_secret_ref: shop-spaces-id
  secret_key_secret_ref: shop-spaces-secret
  permitted-secrets:
    shop-spaces-id: true
    shop-spaces-secret: true
```

| Property | Description |
|---|---|
| `name` | Key name (default: `monk-<instance path>-<random>`, the random part kept in `state.name_marker`) |
| `grants` | `bucket` (empty for all) and `permission` (`read`, `readwrite`, `fullaccess`); default full access to all buckets. Kept as defined on update |
| `access_key_secret_ref` | Secret for the access key ID (default `do-spaces-access-key`) |
| `secret_key_secret_ref` | Secret for the secret key (default `do-spaces-secret-key`) |

Give each instance its own secret names: two instances on the default names
overwrite each other's secrets (the last one made wins). Delete removes the
secrets only while the access key secret holds the instance's own key, so
deleting one instance doesn't remove keys another wrote there. A bucket reads
the keys through its own `access_key_secret_ref` / `secret_key_secret_ref`.

If writing the secrets fails midway (the access key ID written, the secret key
not), the key just made is deleted and the step fails. The next update sees
that the access key secret holds a key that is gone (or nothing) and makes a
new key for both secrets.

The secret key is shown only when the key is made, so renaming the secrets
makes a new key, and a create whose response is lost deletes the key it made
and makes it again. The key is looked for a few times (listing may lag); one
not found yet is remembered (`state.create_sent`), and the next update and
delete look for it again and delete it. If no new key could be made, the
create ends without one and the next update makes it. With the default name,
the random part tells this instance's keys from anyone else's; with a `name`
from the definition, a key of that name counts as this instance's only if it
was made since the lost create was sent (within a few minutes), so another
key of the same name made in that window would be deleted too: give each
instance its own `name`. Deleting the entity deletes the key and removes its
secrets. State: `access_key`, `name`, `name_marker`, `access_key_secret`,
`secret_key_secret`.

## Definition

- `region` (string): Spaces region, e.g. `nyc3`, `ams3`, `sfo3`.
- `bucket_name` (string): Bucket (Space) name.
- `lifecycle_configuration.rules` (array): Lifecycle rules with fields `id`, `status`, optional `filter` (prefix/tags), optional `expiration` (days/date), optional `transitions` (days/date/storage_class).
- `versioning` (boolean), `cors_configuration.cors_rules` (array), `tags` (map): applied on create and update.
- `empty_on_delete` (boolean, default `false`): when the bucket is deleted, delete its contents first — every object version, delete marker and unfinished multipart upload. Only a Space the entity made is emptied. One caveat: S3 gives a Space no creation time, so a Space with this name found while a create whose response was lost is pending is taken as the entity's (see below); if someone else made a Space with that name in that window, it is emptied too.
- `public_read_access` / `public_write_access` (boolean): **not applied**. DigitalOcean Spaces has no Public Access Block; setting either to `true` only logs a warning. Make objects public with their ACL.
- `access_key_secret_ref` / `secret_key_secret_ref` (string): secrets holding the Spaces keys (default `do-spaces-access-key` / `do-spaces-secret-key`).
- `adopt` (boolean, default `false`): use a Space someone else made, as it is (see below).

## A Space that existed before

If a Space named `bucket_name` already exists when the entity is created and
the entity didn't make it, the create fails: set `adopt: true` to use it, or
choose another name. With `adopt: true` the entity adopts it
(`state.existing` is `true`, `state.created` is `false`) and doesn't change
it: versioning, CORS, lifecycle rules and tags from the definition are not
applied, on create or on update; the entity says so in its output. Deleting
the entity leaves the Space and its contents in place, and its `costs` are 0.

Spaces can't carry an owner marker (Spaces answers bucket tagging with 501),
so only the entity's state tells its own Space from someone else's.

## Spaces keys and existing keys

A Spaces key's secret is only in the answer to its create, so `spaces-keys`
never uses a key someone else made: every create makes a new key, and it
has no `adopt`. A key an older version of the entity made (state with
`existing: true`, no `name_marker` and no secret names) is the entity's: an
update keeps it, its name and its secrets (`do-spaces-access-key` /
`do-spaces-secret-key`) as they are, and delete deletes it, as before.

## A create whose response is lost

S3 gives a Space no creation time. When a create's response is lost and the
Space can't be checked right away, the create is left pending
(`state.create_sent`); a Space found while it is pending is the entity's
(`created: true`), never one that existed before. The readiness check finds
it and applies its settings, the next update looks for it (and creates it
again only if it isn't there), and a delete looks for it a while and deletes
it. A create Spaces refuses (a 4xx, such as 409 for a name in use) fails as
it is.

## Deleting a bucket

DigitalOcean won't delete a Space that has anything in it, and a versioned
Space keeps old versions and delete markers after its objects are deleted.
Without `empty_on_delete`, deleting a Space that isn't empty fails with
`Space '<name>' is not empty`, and nothing is deleted. To delete it with its
contents, set `empty_on_delete: true`, or empty it first:

```bash
monk do <namespace>/space/empty-bucket
```

State written by an older version may have `existing: true` and no `created`:
that version set `existing` on every Space, made or found, so it doesn't say
which. Such a Space is not taken for an adopted one: its settings are
applied on update, as that version did. It is never emptied on delete (even
with `empty_on_delete`), and is deleted only if it is empty; the delete says
why. If the Space is the entity's, run `empty-bucket`, then delete again.

## Actions

| Action | What it does |
|---|---|
| `empty-bucket` | Deletes every object version, delete marker and unfinished upload |
| `get-bucket-info` | Prints the Space's name, region, location and URL |
| `list-objects` | Lists objects: `--prefix`, `--max_keys` (default 1000) |
| `generate-presigned-url` | Prints a presigned URL: `--object_key` (required), `--method` (default GET), `--expires` seconds (default 3600) |
| `get-bucket-statistics` | Prints the number and total size of the Space's objects |
| `get-cost-estimate` | Prints an estimate of the monthly cost, from DigitalOcean's published Spaces pricing |
| `costs` | Prints this Space's monthly cost as JSON, for Monk's billing: storage beyond the included 250 GB; the $5 base, per account, as `account_base_monthly` |

```bash
monk do <namespace>/space/list-objects --prefix=photos/
```

## State

- `created` (boolean): whether the entity made the Space. `false` means it
  was adopted (`adopt: true`): it is not changed, and deleting the entity
  leaves it in place.
- `bucket_name` (string), `region` (string), `endpoint` (string, e.g. `nyc3.digitaloceanspaces.com`).
- `existing` (`true` or unset): `true` for an adopted Space. Older versions
  set it on every Space, so update and delete decide on `created` only.

## Auth

The S3 requests are signed with the Spaces keys in the secrets
`do-spaces-access-key` and `do-spaces-secret-key` (or the ones named by
`access_key_secret_ref` / `secret_key_secret_ref`); list them in
`permitted-secrets`. `spaces-keys` makes them.

## Tests

```bash
monk entity test src/digitalocean-spaces
monk entity test --explore src/digitalocean-spaces
```

`test/bucket.test.ts` covers creating, adopting and deleting a bucket, against
a fake of the Spaces S3 API; `test/spaces-keys.test.ts` covers keys, against a
fake of the Spaces keys API.

## Example

See `src/digitalocean-spaces/example.yaml` for a full example.

## Build

```bash
./build.sh digitalocean-spaces
monk load dist/digitalocean-spaces/MANIFEST
```
