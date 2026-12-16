#!/usr/bin/env python3
"""Rewrite templates (and YAML snippets in Markdown) to Monk 4 forms.

    python3 scripts/monk4-template-syntax.py FILE...          # rewrite in place
    python3 scripts/monk4-template-syntax.py --check FILE...  # list old forms left, change nothing

What it rewrites (see doc/monk4-templates.md):
- `permitted-secrets: {name: true, ...}` blocks become `permissions: secrets: [name, ...]`,
  merged into a `permissions:` block the same template already has.
- `connection-target("x") entity-state get-member("y")` becomes `@x.state.y`.
- `connection-ip("x")`, `connection-port("x")`, `connection-domain-name("x")`
  become `@x.ip`, `@x.port`, `@x.domain`.
- `"http://" connection-ip("x") ":" connection-port("x") concat-all` and
  `"http://" $a ":" $b concat-all` become backtick templates.

Anything else it leaves alone, and --check lists the old forms it finds, for
rewriting by hand. Read the diff afterwards and run `monk check` on the files.
"""
import re
import sys

OLD_FORMS = [
    (r"permitted-secrets", "permitted-secrets: list the names under permissions.secrets"),
    (r"connection-(target|ip|port|domain-name|hostname|addr|public-ip|public-port|public-addr)\(", "connection-*(...): use @name.part"),
    (r"\bget-(entity-state|entity|runnable-state)\b", "get-*: renamed (entity-state, entity, runnable-state)"),
    (r"entity-state get-member\(", "entity-state get-member(...): use .field access"),
    (r"concat-all", "concat-all: a backtick template may read better"),
]


def arrow(s: str) -> str:
    s = re.sub(r'"(https?://)" connection-ip\("([\w-]+)"\) ":" connection-port\("\2"\) concat-all',
               r"`\1${@\2.ip}:${@\2.port}`", s)
    s = re.sub(r'"(https?://)" \$([\w-]+) ":" \$([\w-]+) concat-all', r"`\1${\2}:${\3}`", s)
    s = re.sub(r'connection-target\("([\w-]+)"\) entity-state get-member\("([\w-]+)"\)', r"@\1.state.\2", s)
    s = re.sub(r'connection-ip\("([\w-]+)"\)', r"@\1.ip", s)
    s = re.sub(r'connection-port\("([\w-]+)"\)', r"@\1.port", s)
    s = re.sub(r'connection-domain-name\("([\w-]+)"\)', r"@\1.domain", s)
    return s


def indent(line: str) -> int:
    return len(line) - len(line.lstrip(" "))


def bound(line: str, level: int) -> bool:
    """Whether line ends the mapping a key at this indent level is in."""
    if line.startswith("```"):
        return True
    return bool(line.strip()) and indent(line) < level


def permissions(text: str) -> str:
    lines = text.split("\n")
    i = 0
    while i < len(lines):
        m = re.match(r"^( *)permitted-secrets:\s*$", lines[i])
        if not m:
            i += 1
            continue
        level = len(m.group(1))
        j, names = i + 1, []
        while j < len(lines) and lines[j].strip() and indent(lines[j]) > level:
            mm = re.match(r"^\s*([\w./*-]+):\s*true\s*(#.*)?$", lines[j])
            if not mm:
                raise SystemExit(f"unexpected line under permitted-secrets: {lines[j]!r}")
            names.append(mm.group(1))
            j += 1
        del lines[i:j]
        # The mapping the block was in: up to the lines around it at a lower
        # indent. At indent 0 (a Markdown snippet of one template's fields)
        # the code fence bounds it.
        a = i - 1
        while a >= 0 and not bound(lines[a], level):
            a -= 1
        b = i
        while b < len(lines) and not bound(lines[b], level):
            b += 1
        entry = " " * (level + 2) + "secrets: [" + ", ".join(names) + "]"
        p = next((k for k in range(a + 1, b) if re.match(r"^ {%d}permissions:\s*$" % level, lines[k])), None)
        if p is None:
            lines[i:i] = [" " * level + "permissions:", entry]
            i += 2
            continue
        k = p + 1
        while k < len(lines) and lines[k].strip() and indent(lines[k]) > level:
            if re.match(r"^ {%d}secrets:" % (level + 2), lines[k]):
                raise SystemExit(f"permissions.secrets already present near line {k + 1}; merge by hand")
            k += 1
        lines.insert(k, entry)
        if k < i:
            i += 1
    return "\n".join(lines)


def main(argv: list[str]) -> int:
    check = "--check" in argv
    files = [a for a in argv if a != "--check"]
    if not files:
        print(__doc__)
        return 2
    left = 0
    for f in files:
        text = open(f).read()
        if not check:
            new = permissions(arrow(text))
            if new != text:
                open(f, "w").write(new)
                print(f"rewrote {f}")
            text = new
        for n, line in enumerate(text.split("\n"), 1):
            for pattern, why in OLD_FORMS:
                if re.search(pattern, line):
                    print(f"{f}:{n}: {why}: {line.strip()}")
                    left += 1
    return 1 if check and left else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
