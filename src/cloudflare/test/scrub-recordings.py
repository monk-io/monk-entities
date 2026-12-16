#!/usr/bin/env python3
"""Replaces the real Cloudflare account in test/recordings/ with the fake one
tests use (fake/core.ts: ACCOUNT, ACCOUNT_NAME), so recordings name no real
account. Run after `monk entity test --record`, with the same environment:

  set -a; . src/cloudflare/test/.env; set +a
  python3 src/cloudflare/test/scrub-recordings.py

Tests that use an account read it with testAccount() (test/recorded.ts):
the real account on live runs, the fake one on replays, which the scrubbed
recordings then hold. A placeholder the recorder wrote into account URLs is
replaced with the fake account too, and tunnel connector tokens are redacted.

It also trims account-wide listings to the tests' own monk-test-* items, so
recordings name none of the account's other resources.
"""
import json
import os
import pathlib
import re
import sys

FAKE_ACCOUNT = "0123456789abcdef0123456789abcdef"
FAKE_ACCOUNT_NAME = "Test Account"

account = os.environ.get("CLOUDFLARE_ACCOUNT_ID", "").strip()
if not account:
    sys.exit("CLOUDFLARE_ACCOUNT_ID is not set; source src/cloudflare/test/.env first")
names = [n for n in os.environ.get("CLOUDFLARE_ACCOUNT_NAMES", "Monk.io").split(",") if n]

# Account-wide listings, and the field naming each item.
LISTINGS = re.compile(r"/accounts/[^/]+/(workers/scripts|storage/kv/namespaces|d1/database|queues|r2/buckets|pages/projects|cfd_tunnel|hyperdrive/configs|workers/domains|workers/durable_objects/namespaces|containers/applications)$")
NAME_FIELDS = ("id", "name", "title", "queue_name", "hostname")


def own(item):
    if not isinstance(item, dict):
        return True
    return any(str(item.get(f, "")).startswith("monk-test-") for f in NAME_FIELDS)


def trim(text):
    d = json.loads(text)
    for i in d.get("interactions", []):
        if i.get("method") != "GET" or not LISTINGS.search(i.get("url", "").split("?")[0]):
            continue
        res = i.get("response")
        if not isinstance(res, dict):
            continue
        result = res.get("result")
        if isinstance(result, list):
            res["result"] = [x for x in result if own(x)]
        elif isinstance(result, dict) and isinstance(result.get("buckets"), list):
            result["buckets"] = [x for x in result["buckets"] if own(x)]
    return json.dumps(d, indent=2, sort_keys=True) + "\n"


# Tunnel connector tokens (GET .../cfd_tunnel/:id/token answers a bare
# string, which the recorder doesn't take for a secret).
TUNNEL_TOKEN = re.compile(r"/cfd_tunnel/[^/]+/token$")


def scrub_tokens(text):
    data = json.loads(text)
    for i in data.get("interactions", []):
        if TUNNEL_TOKEN.search(i.get("url", "")) and isinstance(i.get("response"), dict) and isinstance(i["response"].get("result"), str):
            i["response"]["result"] = "redacted-tunnel-token"
    return json.dumps(data, indent=2, ensure_ascii=False) + "\n" if data != json.loads(text) else text


root = pathlib.Path(__file__).parent / "recordings"
changed = 0
for path in sorted(root.rglob("*.json")):
    text = path.read_text()
    new = scrub_tokens(text).replace(account, FAKE_ACCOUNT)
    # The recorder puts a placeholder where a secret t.env value was (the
    # account, read with { secret: true }); in account URLs it is the account.
    new = re.sub(r"/accounts/redacted-\d+", "/accounts/" + FAKE_ACCOUNT, new)
    for n in names:
        new = new.replace(json.dumps(n), json.dumps(FAKE_ACCOUNT_NAME))
    # Worker deployments name who made them (author_email), which the
    # recorder doesn't take for a field about a person.
    new = re.sub(r'("author_email":\s*)"[^"]*"', r'\1"redacted@example.com"', new)
    trimmed = trim(new)
    if json.loads(trimmed) != json.loads(new):
        new = trimmed
    if new != text:
        json.loads(new)  # still JSON
        path.write_text(new)
        changed += 1
        print(f"scrubbed {path.relative_to(root.parent.parent.parent.parent)}")
print(f"{changed} recording(s) scrubbed")
