#!/bin/bash

set -e

# Build script for MonkEC modules
# Usage: ./build.sh [module1] [module2] ...

# Every package under src/ (except the shared src/lib) must be in exactly one
# of these lists, and its dist/ directory in the top-level MANIFEST's DIRS.
# A package left out is never compiled into dist/ and never published, and
# nothing else fails (aws-cognito sat unpublished this way). The checks below
# enforce it; `CHECK_ONLY=1 ./build.sh` runs only the checks.
#
# monkec_modules compile with monkec (./monkec.sh compile): templates with
# the compiled JavaScript, which Monk 3 needs.
monkec_modules=(monkec monk-bridge monk-endpoints mongodb-atlas neon netlify vercel aws-dynamo-db aws-s3 aws-sqs aws-iam aws-lambda aws-rds digitalocean-spaces digitalocean-database digitalocean-domains digitalocean-agent digitalocean-inference digitalocean-managed-agents digitalocean-vector-database digitalocean-container-registry cloudflare aws-api-gateway aws-ec2 aws-cloudfront aws-ses aws-sns aws-neptune aws-glue-schema-registry aws-route53 aws-cognito digitalocean-monitoring stripe azure-cosmosdb azure-storage-account azure-eventhubs azure-servicebus azure-postgresql supabase gcp clerk workos resend hetzner-storage-box runpod auth0 redis-cloud aws-secrets-manager aws-acm)
# monk4_modules use what only Monk 4 has, so monkec can't compile them; they
# build with `monk entity build`: templates with the TypeScript sources, which
# Monk 4 compiles itself.
monk4_modules=(aws-eks helm k8s)

is_monk4() {
    local m
    for m in "${monk4_modules[@]}"; do [ "$m" = "$1" ] && return 0; done
    return 1
}

# Modules to build: those named on the command line, or all of them.
if [ "$#" -gt 0 ]; then
    modules=("$@")
else
    modules=("${monkec_modules[@]}" "${monk4_modules[@]}")
fi

# Sanity checks, on a full build only (`./build.sh foo` bypasses them): the
# module lists, the packages under src/ and the top-level MANIFEST's DIRS
# must all name the same packages. Drift here means a package that is never
# built or published, or "missing entity" errors at load time.
if [ "$#" -eq 0 ]; then
    failed=0
    report() { # report <message> <names>
        [ -z "$2" ] && return
        echo "ERROR: $1" >&2
        echo "$2" | sed 's/^/    - /' >&2
        failed=1
    }
    all_modules=$(printf '%s\n' "${monkec_modules[@]}" "${monk4_modules[@]}" | sort)
    report "In both monkec_modules and monk4_modules in build.sh:" \
        "$(echo "$all_modules" | uniq -d)"
    all_modules=$(echo "$all_modules" | sort -u)
    src_modules=$(find src -mindepth 1 -maxdepth 1 -type d ! -name lib -exec basename {} \; | sort)
    manifest_modules=$(grep -oE 'dist/[a-z0-9-]+' MANIFEST | sed 's|dist/||' | sort -u)
    report "Packages under src/ missing from build.sh (add each to monkec_modules or monk4_modules):" \
        "$(comm -23 <(echo "$src_modules") <(echo "$all_modules"))"
    report "In build.sh but with no package under src/:" \
        "$(comm -13 <(echo "$src_modules") <(echo "$all_modules"))"
    report "In MANIFEST but missing from build.sh:" \
        "$(comm -23 <(echo "$manifest_modules") <(echo "$all_modules"))"
    report "In build.sh but missing from MANIFEST DIRS (as 'dist/<name>'):" \
        "$(comm -13 <(echo "$manifest_modules") <(echo "$all_modules"))"
    [ "$failed" -eq 0 ] || exit 1
fi

[ -n "$CHECK_ONLY" ] && { echo "build.sh: module lists, src/ and MANIFEST agree."; exit 0; }

set -x

for module in "${modules[@]}"; do
    echo "Building $module..."
    if is_monk4 "$module"; then
        monk entity build --out ./dist "./src/$module"
    else
        INPUT_DIR="./src/$module/" OUTPUT_DIR="./dist/$module/" ./monkec.sh compile
    fi
done
