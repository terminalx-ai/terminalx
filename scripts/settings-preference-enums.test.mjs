import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import ts from "typescript";
import { expect, it } from "vitest";

const read = (path) => readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), "..", path), "utf8");
const ast = (path) => ts.createSourceFile(path, read(path), ts.ScriptTarget.Latest, true);
const strings = (node) => ts.isUnionTypeNode(node) && node.types.every((type) => ts.isLiteralTypeNode(type) && ts.isStringLiteral(type.literal))
  ? node.types.map((type) => type.literal.text).sort() : null;

it("keeps every migrated preference enum in sync with its TypeScript type", () => {
  const defaults = JSON.parse(read("src/lib/userPreferenceDefaults.json"));
  const expected = {};
  /** Preferences whose types are theme.ts's: read there, below. */
  const themeTypes = [["theme", "ThemeId"], ["mode", "Mode"], ["accent", "AccentId"], ["colourVision", "ColourVisionMode"], ["contrast", "ContrastLevel"]];
  const unread = [];
  const source = ast("src/lib/prefs.ts").statements;
  // A union written in place, or under a name of its own in the same file.
  const union = (type) => ts.isTypeReferenceNode(type)
    ? strings(source.find((node) => ts.isTypeAliasDeclaration(node) && node.name.text === type.typeName.getText())?.type ?? type)
    : strings(type);
  const prefs = source.find((node) => ts.isInterfaceDeclaration(node) && node.name.text === "Prefs");
  expect(prefs).toBeDefined();
  for (const member of prefs.members) {
    if (!ts.isPropertySignature(member) || !member.type || !(member.name.getText() in defaults)) continue;
    const values = union(member.type);
    const key = member.name.getText();
    if (values) expected[key] = values;
    // A choice this cannot read must not pass as if it had been compared.
    else if (typeof defaults[key] === "string" && member.type.kind !== ts.SyntaxKind.StringKeyword && !themeTypes.some(([name]) => name === key)) {
      unread.push(`${key}: ${member.type.getText()}`);
    }
  }
  const theme = ast("src/lib/theme.ts");
  for (const [key, name] of themeTypes) {
    const alias = theme.statements.find((node) => ts.isTypeAliasDeclaration(node) && node.name.text === name);
    expect(alias).toBeDefined();
    expected[key] = strings(alias.type);
    expect(expected[key]).not.toBeNull();
  }
  expect(unread, "types this check cannot follow").toEqual([]);
  const actual = Object.fromEntries([...read("src-tauri/src/store/settings/schema.rs").matchAll(/one_of\("preferences\.([^"]+)", &\[([^\]]+)\]\)/g)]
    .map(([, key, values]) => [key, JSON.parse(`[${values}]`).sort()]));
  expect(actual).toEqual(expected);
});
