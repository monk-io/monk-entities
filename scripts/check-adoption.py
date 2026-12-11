#!/usr/bin/env python3
"""Checks that entities follow the adoption rule (doc/resilience.md,
"Resources that exist already"):

  - an entity that finds existing resources finds them with ensureOwned,
    never ensureCreated or by setting state.existing itself;
  - its Definition has `adopt?: boolean`;
  - its update() and delete() leave an adopted resource alone (they check
    state.existing, or call leaveAdopted);
  - what it creates carries an owner marker (OWNER_TAG, OWNER_LABEL or an
    ownerOf), or the file says how ownership is told instead, in a comment
    `// ownership: <how>`, e.g. `// ownership: state-only, records have no tags`;
  - its package's offline tests run adoptionContract.

A line may opt out of a rule with a trailing `// adoption: ok <reason>`; a
file whose entity never looks for an existing resource (it makes a new one
each time, or only reads) says so with `// adoption: none, <reason>`.

Packages in scripts/adoption-pending.txt are not converted yet: their
findings are counted but don't fail the check. A pending package with no
findings fails it, so the list only shrinks. Run from the repository root:

  python3 scripts/check-adoption.py [--verbose] [package...]
"""
import os
import re
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SRC = os.path.join(ROOT, "src")
PENDING = os.path.join(ROOT, "scripts", "adoption-pending.txt")
SKIP = {"monkec", "monkec-ts", "lib", "monk-bridge", "monk-endpoints"}
OPT_OUT = re.compile(r"//\s*adoption:\s*ok\b")

GENERIC = r"\s*(?:<(?:[^<>()]|<(?:[^<>()]|<[^<>()]*>)*>)*>)?\s*\("  # up to three levels of type arguments
ADOPTS = re.compile(r"\bensureCreated" + GENERIC + r"|\bensureOwned" + GENERIC +
                    r"|\bstate\.(?:existing|adopted)\s*=|\bexisting\s*:\s*(?:true|adopted|existing)\b")
NONE = re.compile(r"//\s*adoption:\s*none\b")
CREATE = re.compile(r"\b(override\s+)?create\s*\(\s*\)\s*:\s*void\s*\{")


def method_body(text, name):
    """The body of method name (override name(): void { ... }), or None."""
    m = re.search(r"\b(?:override\s+)?" + name + r"\s*\([^)]*\)\s*:\s*void\s*\{", text)
    if not m:
        return None
    depth, i = 1, m.end()
    while i < len(text) and depth:
        c = text[i]
        if c == "{":
            depth += 1
        elif c == "}":
            depth -= 1
        i += 1
    return text[m.end():i - 1]


def lines_matching(text, pattern):
    out = []
    for n, line in enumerate(text.splitlines(), 1):
        if re.search(pattern, line) and not OPT_OUT.search(line):
            out.append(n)
    return out


def check_package(pkg):
    """Findings for one package: a list of 'file:line: message'."""
    d = os.path.join(SRC, pkg)
    files = sorted(f for f in os.listdir(d) if f.endswith(".ts") and not f.endswith(".d.ts"))
    texts = {f: open(os.path.join(d, f), encoding="utf-8").read() for f in files}
    package_text = "\n".join(texts.values())
    findings = []
    adopting = []
    for f, text in texts.items():
        if not CREATE.search(text) or not ADOPTS.search(text) or NONE.search(text):
            continue
        adopting.append(f)
        rel = f"src/{pkg}/{f}"
        for n in lines_matching(text, r"\bensureCreated" + GENERIC):
            findings.append(f"{rel}:{n}: finds an existing resource with ensureCreated, which adopts anything; use ensureOwned")
        for n in lines_matching(text, r"state\.existing\s*=\s*true\b|\bexisting\s*:\s*true\b"):
            findings.append(f"{rel}:{n}: sets state.existing itself; take it from ensureOwned's result")
        if not re.search(r"\badopt\?\s*:\s*boolean", package_text):
            findings.append(f"{rel}: its Definition has no `adopt?: boolean`")
        for verb in ("update", "delete"):
            body = method_body(text, verb)
            if body is not None and not re.search(r"\bexisting\b|\badopted\b|\bleaveAdopted\s*\(", body):
                findings.append(f"{rel}: {verb}() doesn't leave an adopted resource alone (check state.existing or call leaveAdopted)")
        if not re.search(r"\bOWNER_TAG\b|\bOWNER_LABEL\b|\bownerOf\s*:|//\s*ownership:", text + package_text):
            findings.append(f"{rel}: no owner marker (OWNER_TAG, OWNER_LABEL, ownerOf) and no `// ownership: <how>` comment")
    if adopting:
        tests = os.path.join(d, "test")
        test_text = ""
        if os.path.isdir(tests):
            for f in os.listdir(tests):
                if f.endswith(".ts"):
                    test_text += open(os.path.join(tests, f), encoding="utf-8").read()
        if "adoptionContract(" not in test_text:
            findings.append(f"src/{pkg}/test: no adoptionContract test (src/monkec/test/adoption.ts)")
    return findings


HAND_LISTED = set()


def hand_listed():
    """Packages the pending list names under "Listed by hand": kept without findings."""
    out, inside = set(), False
    for line in open(PENDING, encoding="utf-8"):
        if line.startswith("# Listed by hand"):
            inside = True
        elif inside and line.startswith("#   "):
            out.add(line[4:].split(":", 1)[0].strip())
        elif inside and not line.startswith("#"):
            break
    return out


def main(argv):
    verbose = "--verbose" in argv
    named = [a for a in argv if not a.startswith("-")]
    pending = set()
    if os.path.exists(PENDING):
        for line in open(PENDING, encoding="utf-8"):
            line = line.split("#", 1)[0].strip()
            if line:
                pending.add(line)
    packages = named or sorted(p for p in os.listdir(SRC) if os.path.isdir(os.path.join(SRC, p)) and p not in SKIP)
    errors, waiting = [], []
    global HAND_LISTED
    HAND_LISTED = hand_listed()
    for pkg in packages:
        findings = check_package(pkg)
        if pkg in pending:
            if not findings and pkg not in HAND_LISTED:
                errors.append(f"{pkg} follows the adoption rule now: remove it from scripts/adoption-pending.txt")
            else:
                waiting.append((pkg, findings))
        else:
            errors.extend(findings)
    for pkg in sorted(pending - set(os.listdir(SRC))):
        errors.append(f"scripts/adoption-pending.txt names {pkg}, which isn't a package under src/")
    if waiting:
        total = sum(len(f) for _, f in waiting)
        print(f"adoption: {len(waiting)} packages not converted yet ({total} findings); see scripts/adoption-pending.txt", file=sys.stderr)
        if verbose:
            for pkg, findings in waiting:
                for f in findings:
                    print(f"    pending {f}", file=sys.stderr)
    if errors:
        print("ERROR: entities that don't follow the adoption rule (doc/resilience.md, \"Resources that exist already\"):", file=sys.stderr)
        for e in errors:
            print(f"    - {e}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
