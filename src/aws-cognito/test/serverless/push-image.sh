#!/bin/sh
# Builds the container test function's image (arm64) from dist/ and pushes
# it to the ECR repository monk-entities-test-customers-api, made if
# missing; prints the image URI. With --delete, deletes the repository.
# Uses the AWS CLI's credentials and podman (or docker).
set -eu
here=$(cd "$(dirname "$0")" && pwd)
repo=monk-entities-test-customers-api
region=${AWS_REGION:-us-east-1}
engine=$(command -v podman || command -v docker)

if [ "${1:-}" = "--delete" ]; then
  aws ecr delete-repository --region "$region" --repository-name "$repo" --force >/dev/null
  echo "deleted $repo" >&2
  exit 0
fi

[ -f "$here/dist/index.js" ] || { echo "run build.sh first" >&2; exit 1; }
aws ecr describe-repositories --region "$region" --repository-names "$repo" >/dev/null 2>&1 ||
  aws ecr create-repository --region "$region" --repository-name "$repo" \
    --tags Key=purpose,Value=monk-entities-test >/dev/null
registry=$(aws sts get-caller-identity --query Account --output text).dkr.ecr.$region.amazonaws.com
aws ecr get-login-password --region "$region" | "$engine" login --username AWS --password-stdin "$registry" >&2
tag=$(shasum -a 256 "$here/dist/index.js" | cut -c1-12)
# Lambda wants a single-platform image manifest, not an index.
"$engine" build --platform linux/arm64 -t "$registry/$repo:$tag" "$here" >&2
"$engine" push --format v2s2 "$registry/$repo:$tag" >&2 2>/dev/null || "$engine" push "$registry/$repo:$tag" >&2
echo "$registry/$repo:$tag"
