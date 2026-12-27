// Makes the published declaration files self-contained.
//
// The SDK's public types come from @muxpay/shared, a private workspace package that is never published and
// is written with Zod (`z.infer<typeof schema>`). Left alone, every dist/**/*.d.ts would say
// `import type { Customer } from "@muxpay/shared"`, which nobody who installs @muxpay/sdk can resolve, and
// publishing @muxpay/shared would pull Zod into every consumer. ADR-0009 wants no dependency at all.
//
// So after tsc this script:
//   1. reads which names the dist declaration files take from "@muxpay/shared";
//   2. writes them (and the types they refer to) as plain TypeScript, expanded by the compiler, to
//      dist/esm/shared-types.d.ts and dist/cjs/shared-types.d.ts;
//   3. points the declaration files at that file instead;
//   4. checks that the generated file compiles on its own and that every type is mutually assignable with
//      the original (so the expansion cannot drift from the schemas); it fails the build otherwise.
//
// Usage: node scripts/inline-shared-types.mjs   (after `tsc`, from packages/sdk, `npm run build` does it)
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const sdkRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const sharedEntry = path.resolve(sdkRoot, "../shared/dist/index.d.ts");
const SPECIFIER = "@muxpay/shared";
const OUTPUTS = ["dist/esm", "dist/cjs"];

const compilerOptions = {
  target: ts.ScriptTarget.ES2023,
  lib: ["lib.es2023.d.ts"],
  module: ts.ModuleKind.NodeNext,
  moduleResolution: ts.ModuleResolutionKind.NodeNext,
  strict: true,
  exactOptionalPropertyTypes: true,
  noUncheckedIndexedAccess: true,
  skipLibCheck: true,
  noEmit: true,
  types: [],
};

function declarationFiles(dir) {
  const found = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) found.push(...declarationFiles(full));
    else if (entry.name.endsWith(".d.ts")) found.push(full);
  }
  return found;
}

/** The names a declaration file takes from "@muxpay/shared" in `import type` and `export type ... from`. */
function importedNames(file) {
  const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.ES2023, true);
  const names = [];
  for (const statement of source.statements) {
    const isImport = ts.isImportDeclaration(statement);
    const isExport = ts.isExportDeclaration(statement);
    if (!isImport && !isExport) continue;
    if (!statement.moduleSpecifier || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    if (statement.moduleSpecifier.text !== SPECIFIER) continue;
    const bindings = isImport ? statement.importClause?.namedBindings : statement.exportClause;
    if (!bindings || !(ts.isNamedImports(bindings) || ts.isNamedExports(bindings))) {
      throw new Error(`${file}: only named imports and exports from ${SPECIFIER} are supported`);
    }
    for (const element of bindings.elements) names.push((element.propertyName ?? element.name).text);
  }
  return names;
}

function sharedTypes() {
  const program = ts.createProgram([sharedEntry], compilerOptions);
  const checker = program.getTypeChecker();
  const entry = program.getSourceFile(sharedEntry);
  if (!entry) throw new Error(`cannot read ${sharedEntry}; build @muxpay/shared first`);
  const moduleSymbol = checker.getSymbolAtLocation(entry);
  const types = new Map();
  for (const exported of checker.getExportsOfModule(moduleSymbol)) {
    const symbol = exported.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(exported) : exported;
    const declaration = (symbol.declarations ?? []).find((d) => ts.isTypeAliasDeclaration(d) || ts.isInterfaceDeclaration(d));
    if (declaration) types.set(exported.name, { symbol, declaration });
  }
  return { checker, types };
}

/** One `export type`/`export interface` with no reference to Zod. */
function render({ checker, types }, name) {
  const { symbol, declaration } = types.get(name);
  const typeParameters = declaration.typeParameters?.map((p) => p.getText()).join(", ");
  const generics = typeParameters ? `<${typeParameters}>` : "";
  const docs = ts
    .getJSDocCommentsAndTags(declaration)
    .filter(ts.isJSDoc)
    .map((d) => d.getText())
    .join("\n");
  let body;
  if (ts.isInterfaceDeclaration(declaration)) {
    return `${docs ? `${docs}\n` : ""}${declaration.getText().replace(/^(export\s+)?/, "export ")}`;
  }
  const text = declaration.type.getText();
  if (!/\bz\.|typeof |from "zod"/.test(text)) {
    body = text;
  } else {
    const flags =
      ts.TypeFormatFlags.NoTruncation |
      ts.TypeFormatFlags.InTypeAlias |
      ts.TypeFormatFlags.UseAliasDefinedOutsideCurrentScope |
      ts.TypeFormatFlags.MultilineObjectLiterals |
      ts.NodeBuilderFlags.IgnoreErrors;
    const node = checker.typeToTypeNode(checker.getDeclaredTypeOfSymbol(symbol), declaration, flags);
    if (!node) throw new Error(`cannot expand the type ${name}`);
    body = ts.createPrinter({ removeComments: true }).printNode(ts.EmitHint.Unspecified, node, declaration.getSourceFile());
  }
  return `${docs ? `${docs}\n` : ""}export type ${name}${generics} = ${body};`;
}

function build() {
  const used = new Set();
  const files = OUTPUTS.flatMap((dir) => declarationFiles(path.join(sdkRoot, dir)));
  for (const file of files) for (const name of importedNames(file)) used.add(name);
  if (used.size === 0) return { rewritten: 0, names: 0 };

  const shared = sharedTypes();
  const missing = [...used].filter((name) => !shared.types.has(name));
  if (missing.length > 0) throw new Error(`not a type exported by ${SPECIFIER}: ${missing.join(", ")}`);

  // Add every exported type the rendered text mentions, until nothing new appears.
  const rendered = new Map();
  const queue = [...used].sort();
  while (queue.length > 0) {
    const name = queue.shift();
    if (rendered.has(name)) continue;
    const text = render(shared, name);
    rendered.set(name, text);
    for (const other of shared.types.keys()) {
      if (!rendered.has(other) && !queue.includes(other) && new RegExp(`\\b${other}\\b`).test(text.replace(/\/\*[\s\S]*?\*\//g, ""))) {
        queue.push(other);
      }
    }
  }

  const header = [
    `// Generated by scripts/inline-shared-types.mjs from ${SPECIFIER}. Do not edit.`,
    "// The types of the SDK as plain TypeScript, so the package needs neither Zod nor an unpublished package.",
    "",
  ].join("\n");
  // Zod spells "any JSON value" as z.core.util.JSONType; it is the one Zod name the expansion leaves behind.
  const json = "export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };";
  let body = [...rendered.keys()]
    .sort()
    .map((n) => rendered.get(n))
    .join("\n\n");
  if (body.includes("z.core.util.JSONType")) body = `${body.replaceAll("z.core.util.JSONType", "JsonValue")}\n\n${json}`;
  const output = `${header}${body}\n`;

  verify(output, shared, [...rendered.keys()].sort());

  for (const dir of OUTPUTS) writeFileSync(path.join(sdkRoot, dir, "shared-types.d.ts"), output);

  let rewritten = 0;
  for (const file of files) {
    const before = readFileSync(file, "utf8");
    const dir = file.startsWith(path.join(sdkRoot, "dist/cjs")) ? "dist/cjs" : "dist/esm";
    let relative = path
      .relative(path.dirname(file), path.join(sdkRoot, dir, "shared-types"))
      .split(path.sep)
      .join("/");
    if (!relative.startsWith(".")) relative = `./${relative}`;
    const after = before.replaceAll(`from "${SPECIFIER}"`, `from "${relative}.js"`);
    if (after !== before) {
      writeFileSync(file, after);
      rewritten += 1;
    }
  }
  return { rewritten, names: rendered.size };
}

/** The generated file compiles alone, and each type is mutually assignable with the original. */
function verify(output, shared, names) {
  const dir = mkdtempSync(path.join(tmpdir(), "muxpay-types-"));
  try {
    const generated = path.join(dir, "generated.ts");
    const check = path.join(dir, "check.ts");
    writeFileSync(generated, output);
    const lines = [
      `import type * as S from ${JSON.stringify(sharedEntry.replace(/\.d\.ts$/, ".js"))};`,
      `import type * as G from "./generated.js";`,
      "type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;",
    ];
    for (const name of names) {
      const parameters = shared.types
        .get(name)
        .declaration.typeParameters?.map(() => "string")
        .join(", ");
      const applied = parameters ? `${name}<${parameters}>` : name;
      lines.push(`export const ${name}: Same<S.${applied}, G.${applied}> = true;`);
    }
    writeFileSync(check, `${lines.join("\n")}\n`);
    const program = ts.createProgram([check, generated], { ...compilerOptions, skipLibCheck: false });
    const problems = ts
      .getPreEmitDiagnostics(program)
      .filter((d) => d.category === ts.DiagnosticCategory.Error && d.file !== undefined && d.file.fileName.startsWith(dir));
    if (problems.length > 0) {
      const shown = problems.slice(0, 8).map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n").split("\n")[0]);
      throw new Error(`the generated types do not match ${SPECIFIER}:\n  ${shown.join("\n  ")}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const { rewritten, names } = build();
console.log(`inline-shared-types: ${names} types written, ${rewritten} declaration files pointed at them`);
