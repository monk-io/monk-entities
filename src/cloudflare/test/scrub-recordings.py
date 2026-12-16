#!/usr/bin/env python3
"""Replaces the real Cloudflare account in test/recordings/ with the fake one
tests use (fake/core.ts: ACCOUNT, ACCOUNT_NAME), so recordings name no real
account. Run after `monk entity test --record`, with the same environment:

  set -a; . src/cloudflare/test/.env; set +a
  python3 src/cloudflare/test/scrub-recordings.py

Tests that use an account read it with
t.env("CLOUDFLARE_ACCOUNT_ID", ACCOUNT, { secret: true }), so replays send the
fake account, which the scrubbed recordings then hold.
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

root = pathlib.Path(__file__).parent / "recordings"
changed = 0
for path in sorted(root.rglob("*.json")):
    text = path.read_text()
    new = text.replace(account, FAKE_ACCOUNT)
    # The recorder puts a placeholder where a secret t.env value was (the
    # account, read with { secret: true }); in account URLs it is the account.
    new = re.sub(r"/accounts/redacted-\d+", "/accounts/" + FAKE_ACCOUNT, new)
    for n in names:
        new = new.replace(json.dumps(n), json.dumps(FAKE_ACCOUNT_NAME))
    if new != text:
        json.loads(new)  # still JSON
        path.write_text(new)
        changed += 1
        print(f"scrubbed {path.relative_to(root.parent.parent.parent.parent)}")
print(f"{changed} recording(s) scrubbed")
