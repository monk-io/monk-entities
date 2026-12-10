#!/bin/sh
# Bundles handler.ts into dist/index.js, the code of both test functions:
# the zip one gets dist/ as a Monk blob, the container one an image of it
# (push-image.sh). The AWS SDK comes with the Lambda runtime and base image.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
rm -rf "$here/dist"
mkdir -p "$here/dist"
deno run -A --no-lock npm:esbuild@0.25.4 "$here/handler.ts" \
  --bundle --platform=node --target=node20 --format=cjs \
  --external:@aws-sdk/* --outfile="$here/dist/index.js"
