#!/bin/sh
# Builds the container test function's image (arm64) from dist/ and pushes
# it to the ECR repository in registry.yaml, which Monk makes; prints the
# image URI. With --delete, deletes the repository, images and all. Needs
# only monk and podman (or docker): Monk makes the repository and its
# docker-login action writes a registry password to a Monk secret.
# Pass monk's flags (e.g. -rs <socket>) in MONK_FLAGS.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
repo=monk-entities-test-serverless/repository
secret=monk-entities-test-ecr-password
engine=$(command -v podman || command -v docker)
monk() { command monk ${MONK_FLAGS:-} "$@"; }

if [ "${1:-}" = "--delete" ]; then
  monk delete --yes "$repo" >&2
  echo "deleted $repo" >&2
  exit 0
fi

[ -f "$here/dist/index.js" ] || { echo "run build.sh first" >&2; exit 1; }
monk load "$here/registry.yaml" >&2
monk run -l "$repo" >&2
uri=$(monk describe "$repo" | sed -n 's/.*repository_uri *//p' | head -1)
[ -n "$uri" ] || { echo "the repository has no URI yet" >&2; exit 1; }
registry=${uri%%/*}
monk do "$repo/docker-login" >&2
monk secrets get --global "$secret" | "$engine" login --username AWS --password-stdin "$registry" >&2
tag=$(shasum -a 256 "$here/dist/index.js" | cut -c1-12)
# Lambda wants a single-platform image manifest, not an index.
"$engine" build --platform linux/arm64 -t "$uri:$tag" "$here" >&2
"$engine" push --format v2s2 "$uri:$tag" >&2 2>/dev/null || "$engine" push "$uri:$tag" >&2
echo "$uri:$tag"
