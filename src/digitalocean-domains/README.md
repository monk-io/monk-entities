# DigitalOcean Domains

Entities for DigitalOcean DNS: domains (zones) and the records in them.

| Entity | What it manages |
|---|---|
| `digitalocean-domains/domain` | A domain, with an optional A record for the domain itself |
| `digitalocean-domains/dns-record` | One DNS record in a domain: A, AAAA, CAA, CNAME, MX, NS, SRV or TXT |

Requests are authenticated with the DigitalOcean provider's token; no secrets are needed.

## Domain

```yaml
namespace: my-app

domain:
  defines: digitalocean-domains/domain
  name: example.com
  ip_address: 192.0.2.10   # optional: an A record for example.com
  ttl: 1800                # optional: default TTL for the add-*-record actions
```

| Property | Required | Description |
|---|---|---|
| `name` | yes | Domain name; can't change |
| `ip_address` | no | IP address of an A record for the domain itself, used only when the domain is made; a later change is reported, not applied (manage that record with a `dns-record` after) |
| `ttl` | no | Default TTL in seconds for records the add-*-record actions make (1800) |
| `adopt` | no | Use a domain someone else made, as it is (`false`) |

State: `name`, `ttl`, `zone_file`, `existing`, `ip_address` (the one the
domain was made with).

Changing `name` fails with an error that says so: DigitalOcean has no
domain update (a change of case or a trailing dot is no change). A changed
`ip_address` is reported by update and not applied: the A record it made
stays as it is.

Earlier versions ignored a changed `name`. A deployment whose definition
names another domain than the one it made now fails its next update: set
`name` back, or delete the domain and create it again.

A domain that is already in the DigitalOcean account and that the entity
didn't make is **refused**: the create fails, saying to set `adopt: true` or
choose another name. With `adopt: true` it is **adopted**: `existing` is true
(it is unset otherwise), `ip_address` is not applied, update changes nothing,
and deleting the entity leaves the domain in place. Only a domain the entity
created is deleted. A domain can't carry an owner marker (DigitalOcean gives
domains no tags or description), so only the entity's state tells its own
domain from someone else's.

**Upgrading from the older version:** it set `existing` on domains it created
as well as on ones it adopted, so its state can't tell them apart. Such state
counts as adopted, as the adoption rule has it for anything recorded as
`existing`: deleting an instance it made leaves the domain (and its records)
in place, where the older version deleted it. Delete the domain by hand if it
is no longer wanted.

A create whose response is lost is never taken for an adopted domain. If the
domain can't be found right away, the create is left pending
(`state.create_sent`): the readiness check and the next update look for it
(the update sends the create again if it is never there), and a delete looks
for it a while and deletes it. A domain has no creation time, so a domain
found while the create is pending counts as the entity's.

Actions:

```bash
monk do my-app/domain/info
monk do my-app/domain/records
monk do my-app/domain/add-a-record --name=www --ip=192.0.2.10 [--ttl=3600]
monk do my-app/domain/add-cname-record --name=blog --target=www.example.com. [--ttl=3600]
monk do my-app/domain/list-all-domains
```

Adding a record that is already there adds nothing. `records` and
`list-all-domains` read every page of the list. Actions fail when the API
does, including when it answers with something garbled (no empty list is
made up).

## DNS record

```yaml
www:
  defines: digitalocean-domains/dns-record
  domain: <- connection-target("domain") entity-state get-member("name")
  record_type: A
  name: www          # "@" for the domain itself
  data: 192.0.2.10
  ttl: 300
  connections:
    domain:
      runnable: my-app/domain
      service: default
  depends:
    wait-for:
      runnables:
        - my-app/domain
      timeout: 120
```

| Property | Required | Description |
|---|---|---|
| `domain` | yes | Domain the record is in |
| `record_type` | yes | A, AAAA, CAA, CNAME, MX, NS, SRV or TXT |
| `name` | yes | Name within the domain; `@` for the domain itself |
| `data` | yes | IP address, host name (end it with `.`), or text |
| `ttl` | no | TTL in seconds (1800) |
| `priority`, `port`, `weight` | no | For MX and SRV records |
| `flags`, `tag` | no | For CAA records |
| `adopt` | no | Use a record someone else made, as it is (`false`) |

State: `id`, `domain`, `record_type`, `name`, `fqdn`, `data`, `ttl`, `existing`.

Changing `data`, `ttl`, `name` or the MX/SRV/CAA fields updates the record in
place. If the record was deleted outside Monk (the update gets a 404), it is
created again from the definition. The domain and the record type can't be
changed: delete the record and create it again.

A record that is already there (same type and name; for types that allow
several records per name, also the same data, and the `priority`, `port`,
`weight`, `flags` and `tag` the definition sets for MX, SRV and CAA) and that
the entity didn't make is refused, unless the definition sets `adopt: true`.
Then it is adopted (`existing` true; unset otherwise): it is not changed, and
it is left in place on delete. A CNAME of that name that points elsewhere is
refused even with `adopt: true`. Records have no tags, so only state tells
the entity's record from someone else's.

The domain's `add-a-record` and `add-cname-record` actions keep no state:
a record that is already there is used as it is (neither changed nor
deleted).

A create whose response is lost is never taken for an adopted record, so a
record the entity made is never left behind on delete (a dangling CNAME
invites a subdomain takeover). As for domains, it is left pending, looked for
by the readiness check, the next update and delete; a record with the same
type, name and data (and those fields) found while it is pending counts as the entity's. The
domain's `add-*-record` actions keep no state: if one fails midway, running it
again finds the record it made.

## Tests

```bash
monk entity check src/digitalocean-domains
monk entity test src/digitalocean-domains
monk entity test --explore src/digitalocean-domains
```

`test/domains.test.ts` runs against a fake of the DNS API (`test/fake-do-dns.ts`).
`test/lifecycle.test.ts` replays a recorded live run. The recording
(`test/recordings/lifecycle/*.json`) is not checked in yet, so three of its
tests fail with "no recording" until someone records it with a real token:

```bash
DIGITALOCEAN_TOKEN=... DO_TEST_DOMAIN=monk-entities-test-<something>.com \
  monk entity test --record --run lifecycle src/digitalocean-domains
```

The domain needn't be registered, but no other DigitalOcean account may have it.
