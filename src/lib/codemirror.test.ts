// @vitest-environment node
import { describe, expect, it } from "vitest";
import { ensureSyntaxTree } from "@codemirror/language";
import { EditorState, type Extension } from "@codemirror/state";
import { classHighlighter, highlightTree } from "@lezer/highlight";
import { languageFor, loadLanguageFor } from "./codemirror";

describe("P-10 lazy CodeMirror language packs", () => {
  it("loads extensions dynamically on demand and caches them for synchronous lookup", async () => {
    const unknown = await loadLanguageFor("notes.unknownext");
    expect(unknown).toEqual([]);
    expect(languageFor("notes.unknownext")).toEqual([]);

    const ts = await loadLanguageFor("src/app.ts");
    expect(ts).toBeTruthy();
    expect(Array.isArray(ts)).toBe(false);
    // Once loaded, synchronous languageFor returns the cached extension immediately.
    expect(languageFor("other.ts")).toBe(ts);

    const [tsx, rust, py, json, md, css, html] = await Promise.all([
      loadLanguageFor("App.tsx"),
      loadLanguageFor("lib.rs"),
      loadLanguageFor("script.py"),
      loadLanguageFor("config.json"),
      loadLanguageFor("README.md"),
      loadLanguageFor("theme.css"),
      loadLanguageFor("index.html"),
    ]);
    for (const ext of [tsx, rust, py, json, md, css, html]) {
      expect(ext).toBeTruthy();
      expect(Array.isArray(ext)).toBe(false);
    }
  });

  // Each language: the files that should open in it, a sample, and a highlight class the sample must produce.
  const languages: { paths: string[]; sample: string; token: string }[] = [
    { paths: ["main.go"], sample: 'package main\nfunc main() { println("hi") }\n', token: "tok-keyword" },
    { paths: ["Main.java"], sample: "public class Main { int x = 1; }\n", token: "tok-keyword" },
    {
      paths: ["main.c", "util.h", "app.cc", "app.cpp", "app.cxx", "app.hh", "app.hpp", "app.hxx"],
      sample: "#include <stdio.h>\nint main(void) { return 0; }\n",
      token: "tok-keyword",
    },
    { paths: ["ci.yml", "config.yaml"], sample: 'name: "build"\n', token: "tok-string" },
    { paths: ["pyproject.toml", "Cargo.lock"], sample: '[package]\nname = "app"\n', token: "tok-string" },
    {
      paths: ["run.sh", "setup.bash", "env.zsh", ".bashrc", ".bash_profile", ".bash_aliases", ".profile", ".zshrc", ".zprofile", ".zshenv"],
      sample: 'if [ -f x ]; then echo "yes"; fi\n',
      token: "tok-keyword",
    },
    { paths: ["schema.sql"], sample: "SELECT id FROM users WHERE id = 1;\n", token: "tok-keyword" },
    { paths: ["app.rb", "tasks.rake", "lib.gemspec", "Gemfile", "Rakefile"], sample: 'def hi\n  puts "hi"\nend\n', token: "tok-keyword" },
    { paths: ["index.php"], sample: '<?php\nfunction hi() { echo "hi"; }\n', token: "tok-keyword" },
    { paths: ["App.swift"], sample: 'func hi() -> String { return "hi" }\n', token: "tok-keyword" },
    { paths: ["Main.kt", "build.gradle.kts"], sample: 'fun main() { val s = "hi" }\n', token: "tok-keyword" },
    { paths: ["build.ps1", "Tools.psm1", "Tools.psd1"], sample: 'function Get-Hi { Write-Output "hi" }\n', token: "tok-keyword" },
    { paths: ["Program.cs"], sample: 'class Program { static void Main() { var s = "hi"; } }\n', token: "tok-keyword" },
    { paths: ["Dockerfile", "dockerfile", "web.dockerfile"], sample: "FROM node:22\nRUN npm ci\n", token: "tok-keyword" },
    { paths: ["settings.ini", ".env", ".env.local", "app.properties"], sample: "# local only\nPORT=8080\n", token: "tok-comment" },
  ];

  it("maps each added language's extensions and file names to one grammar that highlights its code", async () => {
    const loaded = new Set<Extension>();
    for (const { paths, sample, token } of languages) {
      const [first, ...rest] = await Promise.all(paths.map((p) => loadLanguageFor(`src/${p}`)));
      expect(Array.isArray(first)).toBe(false);
      for (const ext of rest) expect(ext).toBe(first);
      expect(loaded.has(first)).toBe(false);
      loaded.add(first);

      const state = EditorState.create({ doc: sample, extensions: first });
      const tree = ensureSyntaxTree(state, state.doc.length, 5000);
      expect(tree).not.toBeNull();
      const classes = new Set<string>();
      highlightTree(tree!, classHighlighter, (_from, _to, cls) => cls.split(" ").forEach((c) => classes.add(c)));
      expect(classes, paths[0]).toContain(token);
    }
  });

  it("matches extensions and file names case-insensitively and leaves other names alone", async () => {
    expect(await loadLanguageFor("MAIN.GO")).toBe(await loadLanguageFor("main.go"));
    expect(await loadLanguageFor("gemfile")).toBe(await loadLanguageFor("app.rb"));
    expect(await loadLanguageFor("Gemfile.lock")).toEqual([]);
    expect(await loadLanguageFor("Procfile")).toEqual([]);
    expect(await loadLanguageFor("environment.txt")).toEqual([]);
  });
});
