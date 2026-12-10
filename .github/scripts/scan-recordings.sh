#!/usr/bin/env bash
# Fails if a test recording (src/*/test/recordings/) holds what looks like a
# real credential or account detail. Recordings are scrubbed by hand after
# a live run, and this catches what the scrub missed. Placeholders the
# scrubs use (example.com emails, DO00EXAMPLEACCESSKEY, do-user-0,
# redacted-N passwords) and public test addresses (Amazon SES's mailbox
# simulator) are allowed.
set -uo pipefail

files=$(find src -path '*/test/recordings/*' -type f 2>/dev/null | sort)
[ -z "$files" ] && { echo "no recordings"; exit 0; }

found=0
check() { # check <what> <extended regex> [<allowed regex>]
    local what=$1 re=$2 allow=${3:-}
    local hits
    # shellcheck disable=SC2086
    hits=$(grep -HnoE -- "$re" $files | { if [ -n "$allow" ]; then grep -vE -- "$allow"; else cat; fi; })
    if [ -n "$hits" ]; then
        found=1
        # Print where, not the value itself.
        while IFS= read -r h; do
            echo "::error file=${h%%:*},line=$(cut -d: -f2 <<< "$h")::recording holds $what"
        done <<< "$hits"
    fi
}

check "a DigitalOcean API token" 'dop_v1_[0-9a-f]{8,}'
check "a base64 DigitalOcean API token" 'ZG9wX3Yx[A-Za-z0-9+/=]{8,}'
check "a DigitalOcean OAuth or refresh token" 'do[or]_v1_[0-9a-f]{8,}'
check "a Spaces access key id" '\bDO[0-9A-Z]{18}\b' ':(DO0{18}|DO00EXAMPLEACCESSKEY)$'
check "a DigitalOcean account id" 'do-user-[0-9]+' ':do-user-0$'
check "an email address" '[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}' '@(example\.(com|org|net)|[^:]*\.ondigitalocean\.com|simulator\.amazonses\.com)$'
check "a password in a URI" '[a-z][a-z0-9+.-]*://[^/:@" ]+:[^/@" ]+@' ':(redacted-[0-9]+|x+|\*+|password|secret|test[a-z-]*)@$'

if [ "$found" = 1 ]; then
    echo "Scrub these by hand (see the test file's header for what each recording replaces), then run the replay again."
    exit 1
fi
echo "recordings: $(wc -w <<< "$files") files, nothing found"
