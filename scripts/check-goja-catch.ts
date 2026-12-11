// The Goja that Monk 4.0.3 runs monkec-compiled entities on hands a method's
// catch clause `this` instead of the error when the method's arrow functions
// use `this` but capture none of its parameters (fixed in later Goja). This
// finds such methods and fails; --write fixes them by giving the method
// `const self = this;` and making its arrow functions use self.
// Run by CHECK_ONLY=1 ./build.sh: deno run -A scripts/check-goja-catch.ts [--write] files...
import ts from "npm:typescript@5.9.3";
const write = Deno.args.includes("--write");
const files = Deno.args.filter((a) => a !== "--write");
let total = 0;
for (const file of files) {
  const text = Deno.readTextFileSync(file);
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const edits: { pos: number; end: number; text: string }[] = [];
  const visitMethod = (fn: ts.MethodDeclaration | ts.ConstructorDeclaration | ts.GetAccessorDeclaration | ts.SetAccessorDeclaration) => {
    const body = fn.body; if (!body) return;
    let hasCatch = false;
    const arrows: ts.ArrowFunction[] = [];
    const walk = (n: ts.Node) => {
      if (n !== body && (ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n) || ts.isClassLike(n) || ts.isMethodDeclaration(n))) return;
      if (ts.isCatchClause(n) && n.variableDeclaration) hasCatch = true;
      if (ts.isArrowFunction(n)) arrows.push(n);
      ts.forEachChild(n, walk);
    };
    walk(body);
    if (!hasCatch) return;
    const params = new Set<string>();
    for (const p of fn.parameters) { const collect = (b: ts.BindingName) => { if (ts.isIdentifier(b)) params.add(b.text); else for (const e of b.elements) if (!ts.isOmittedExpression(e)) collect(e.name); }; collect(p.name); }
    const thisIn: ts.Node[] = []; let usesSuper = false; let capturesParam = false;
    for (const a of arrows) {
      const w = (n: ts.Node) => {
        if (ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n) || ts.isClassLike(n)) return;
        if (n.kind === ts.SyntaxKind.ThisKeyword) thisIn.push(n);
        if (n.kind === ts.SyntaxKind.SuperKeyword) usesSuper = true;
        if (ts.isIdentifier(n) && params.has(n.text) && !(ts.isPropertyAccessExpression(n.parent) && n.parent.name === n) && !(ts.isPropertyAssignment(n.parent) && n.parent.name === n)) capturesParam = true;
        ts.forEachChild(n, w);
      };
      w(a.body);
    }
    const uniq = [...new Set(thisIn)];
    if (uniq.length === 0 || capturesParam) return;
    const name = fn.name && ts.isIdentifier(fn.name) ? fn.name.text : "(constructor)";
    const line = sf.getLineAndCharacterOfPosition(fn.getStart()).line + 1;
    total++;
    console.log(`${usesSuper ? "SUPER " : ""}${file}:${line} ${name} (${uniq.length} this in arrows)`);
    if (!write || usesSuper) return;
    if (/\bself\b/.test(body.getText())) { console.log(`  skipped: already uses self`); return; }
    const first = body.statements[0];
    const indent = first ? text.slice(text.lastIndexOf("\n", first.getStart()) + 1, first.getStart()) : "        ";
    const at = first ? first.getStart() : body.getStart() + 1;
    edits.push({ pos: at, end: at, text: `// self, not this, in arrow functions here: on the Goja in Monk 4.0.3 a\n${indent}// method like this one hands its catch this instead of the error.\n${indent}const self = this;\n${indent}` });
    for (const t of uniq) edits.push({ pos: t.getStart(), end: t.getEnd(), text: "self" });
  };
  const visit = (n: ts.Node) => {
    if (ts.isMethodDeclaration(n) || ts.isConstructorDeclaration(n) || ts.isGetAccessorDeclaration(n) || ts.isSetAccessorDeclaration(n)) visitMethod(n);
    ts.forEachChild(n, visit);
  };
  visit(sf);
  if (write && edits.length) {
    edits.sort((a, b) => b.pos - a.pos);
    let out = text;
    for (const e of edits) out = out.slice(0, e.pos) + e.text + out.slice(e.end);
    Deno.writeTextFileSync(file, out);
  }
}
if (total > 0 && !write) {
  console.log(`ERROR: ${total} method(s) whose catch gets this instead of the error on Goja (Monk 4.0.3); fix with: deno run -A scripts/check-goja-catch.ts --write <files>`);
  Deno.exit(1);
}
