// @vitest-environment node
/**
 * Mechanically enforces the Rust ↔ TypeScript normalized AgentEvent contract
 * between `src-tauri/src/events.rs` and `packages/portable/src/events.ts`.
 *
 * Replaces prose reminders in CONTRIBUTING.md / docs/PLAN.md that the two
 * definitions must be kept in step by hand.
 */
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => readFileSync(resolve(root, rel), "utf8");

function toSnakeCase(pascal) {
  return pascal.replace(/(?<!^)(?=[A-Z])/g, "_").toLowerCase();
}

function toCamelCase(snake) {
  return snake.replace(/_([a-z0-9])/g, (_, ch) => ch.toUpperCase());
}

function extractRustBlock(source, headerRegex) {
  const match = headerRegex.exec(source);
  if (!match) throw new Error(`Could not find ${headerRegex}`);
  const start = match.index + match[0].length;
  let depth = 1;
  let i = start;
  while (i < source.length && depth > 0) {
    if (source[i] === "{") depth++;
    else if (source[i] === "}") depth--;
    i++;
  }
  return source.slice(start, i - 1);
}

function extractRustTopLevelVariants(block) {
  const variants = [];
  let depth = 0;
  for (const rawLine of block.split("\n")) {
    const line = rawLine.replace(/\/\/.*/, "");
    if (depth === 0) {
      const m = /^\s*([A-Z][A-Za-z0-9_]*)\s*(?:\{|,|\()/.exec(line);
      if (m) variants.push(m[1]);
    }
    for (const ch of line) {
      if (ch === "{") depth++;
      else if (ch === "}") depth--;
    }
  }
  return variants;
}

function extractRustStructFields(block) {
  const fields = [];
  for (const rawLine of block.split("\n")) {
    const line = rawLine.replace(/\/\/.*/, "").trim();
    const m = /^pub\s+([a-z][a-z0-9_]*)\s*:/.exec(line);
    if (m) fields.push(m[1]);
  }
  return fields;
}

function extractTsDiscriminatedUnionTags(sourceFile, typeAliasName, discriminantKey) {
  const decl = sourceFile.statements.find(
    (s) => ts.isTypeAliasDeclaration(s) && s.name.text === typeAliasName,
  );
  if (!decl || !ts.isUnionTypeNode(decl.type)) {
    throw new Error(`Type union ${typeAliasName} not found`);
  }
  const tags = [];
  const collectFromNode = (node) => {
    if (ts.isParenthesizedTypeNode(node)) {
      collectFromNode(node.type);
    } else if (ts.isIntersectionTypeNode(node)) {
      for (const part of node.types) collectFromNode(part);
    } else if (ts.isTypeLiteralNode(node)) {
      for (const prop of node.members) {
        if (
          ts.isPropertySignature(prop) &&
          prop.name.getText(sourceFile) === discriminantKey &&
          prop.type &&
          ts.isLiteralTypeNode(prop.type) &&
          ts.isStringLiteral(prop.type.literal)
        ) {
          tags.push(prop.type.literal.text);
        }
      }
    }
  };
  for (const member of decl.type.types) {
    collectFromNode(member);
  }
  return tags;
}

function extractTsInterfaceFields(sourceFile, interfaceName) {
  const decl = sourceFile.statements.find(
    (s) => ts.isInterfaceDeclaration(s) && s.name.text === interfaceName,
  );
  if (!decl) throw new Error(`Interface ${interfaceName} not found`);
  return decl.members
    .filter((m) => ts.isPropertySignature(m))
    .map((m) => m.name.getText(sourceFile));
}

function extractTsStringUnion(sourceFile, typeAliasName) {
  const decl = sourceFile.statements.find(
    (s) => ts.isTypeAliasDeclaration(s) && s.name.text === typeAliasName,
  );
  if (!decl || !ts.isUnionTypeNode(decl.type)) {
    throw new Error(`String union ${typeAliasName} not found`);
  }
  return decl.type.types
    .filter((t) => ts.isLiteralTypeNode(t) && ts.isStringLiteral(t.literal))
    .map((t) => t.literal.text);
}

describe("AgentEvent Rust ↔ TypeScript contract", () => {
  const rustSource = read("src-tauri/src/events.rs");
  const tsSource = read("packages/portable/src/events.ts");
  const tsAst = ts.createSourceFile("events.ts", tsSource, ts.ScriptTarget.Latest, true);

  it("keeps AgentEvent top-level fields in 1:1 sync (snake_case ↔ camelCase)", () => {
    const rustBlock = extractRustBlock(rustSource, /pub struct AgentEvent\s*\{/);
    const rustFields = extractRustStructFields(rustBlock).map(toCamelCase).sort();
    const tsFields = extractTsInterfaceFields(tsAst, "AgentEvent").sort();
    expect(tsFields).toEqual(rustFields);
  });

  it("keeps the running text of an answer in 1:1 sync", () => {
    for (const name of ["LiveText", "LiveBlock"]) {
      const rustFields = extractRustStructFields(extractRustBlock(rustSource, new RegExp(`pub struct ${name}\\s*\\{`))).map(toCamelCase).sort();
      expect(extractTsInterfaceFields(tsAst, name).sort(), `${name} mismatch`).toEqual(rustFields);
    }
  });

  it("keeps every wire-facing Payload variant in 1:1 sync between Rust and TypeScript", () => {
    // Internal-only Rust signals that are consumed by SessionManager and never serialized to the window/log.
    const RUST_INTERNAL_ONLY = new Set(["provider_settings"]);

    const rustBlock = extractRustBlock(rustSource, /pub enum Payload\s*\{/);
    const rustTags = extractRustTopLevelVariants(rustBlock)
      .map(toSnakeCase)
      .filter((t) => !RUST_INTERNAL_ONLY.has(t))
      .sort();
    const tsTags = extractTsDiscriminatedUnionTags(tsAst, "Payload", "type").sort();

    expect(tsTags).toEqual(rustTags);
  });

  it("keeps every Delta variant in 1:1 sync between Rust and TypeScript", () => {
    const rustBlock = extractRustBlock(rustSource, /pub enum Delta\s*\{/);
    const rustTags = extractRustTopLevelVariants(rustBlock).map(toSnakeCase).sort();
    const tsTags = extractTsDiscriminatedUnionTags(tsAst, "Delta", "delta").sort();
    expect(tsTags).toEqual(rustTags);
  });

  it("keeps shared snake_case event enums in 1:1 sync between Rust and TypeScript", () => {
    for (const enumName of ["ToolType", "TurnStatus", "EditKind", "PermissionOptionKind"]) {
      const rustBlock = extractRustBlock(rustSource, new RegExp(`pub enum ${enumName}\\s*\\{`));
      const rustVariants = extractRustTopLevelVariants(rustBlock).map(toSnakeCase).sort();
      const tsVariants = extractTsStringUnion(tsAst, enumName).sort();
      expect(tsVariants, `${enumName} mismatch`).toEqual(rustVariants);
    }
  });
});
