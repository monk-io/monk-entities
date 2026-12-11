#!/usr/bin/env python3
"""Every instance of a cloud entity shown in a package's examples, docs and
test stacks grants itself the cloud: Monk 4 gives an entity only the cloud
access its own instance lists in permissions.cloud (a type's permissions are
a ceiling, and defines: copies nothing), so an example without it fails at its
first cloud call when someone copies it.

Run by CHECK_ONLY=1 ./build.sh. Covers the AWS packages for now."""
import glob, re, sys

CLOUDS = {"aws": "aws"}  # package prefix -> provider name in permissions.cloud

def blocks(lines, i, ind):
    """Indices of the lines of the instance whose defines: is line i."""
    k = i - 1
    while k >= 0 and lines[k].strip() and len(lines[k]) - len(lines[k].lstrip()) >= len(ind):
        yield k; k -= 1
    j = i + 1
    while j < len(lines):
        l = lines[j]
        if l.strip() and (len(l) - len(l.lstrip()) < len(ind) or l.lstrip().startswith("```")):
            break
        yield j; j += 1

failures = []
for prefix, provider in CLOUDS.items():
    files = glob.glob(f"src/{prefix}-*/**/*.yaml", recursive=True) + glob.glob(f"src/{prefix}-*/**/*.md", recursive=True) + glob.glob(f"src/{prefix}-*/**/*.mdx", recursive=True)
    for f in sorted(set(files)):
        if "/node_modules/" in f or "/recordings/" in f:
            continue
        lines = open(f).read().split("\n")
        for i, line in enumerate(lines):
            m = re.match(rf"^(\s*)defines:\s*{prefix}-[\w-]+/[\w-]+\s*$", line)
            if not m:
                continue
            ind = m.group(1)
            idx = sorted(blocks(lines, i, ind))
            ok = False
            for n, k in enumerate(idx):
                if re.match(rf"^{ind}permissions:", lines[k]):
                    rest = " ".join(lines[x] for x in idx[n:n + 4])
                    ok = re.search(rf"cloud:\s*\[[^\]]*\b{provider}\b", rest) is not None or re.search(rf"cloud:\s*\n?\s*-\s*{provider}\b", "\n".join(lines[x] for x in idx[n:n + 4])) is not None
            if not ok:
                failures.append(f"{f}:{i + 1}: {line.strip()} has no permissions: {{cloud: [{provider}]}}")

if failures:
    print("ERROR: cloud entity instances without a cloud grant (Monk 4 refuses them; add permissions: {cloud: [aws]}):")
    for x in failures:
        print("    - " + x)
    sys.exit(1)
