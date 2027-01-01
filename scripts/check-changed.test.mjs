import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { checkCommitMessages, createRustModuleResolver, planChecks, ranNothing, rustModule } from "./check-changed.mjs";

const names = (files, options, moduleOf = () => "store::index::") => planChecks(files, options, moduleOf).checks.map(({ name }) => name);

// Put together here, because a path written out in a test counts as a file that it reads (infra/ci-runners/macos-rust.py),
// and these are only names.
const core = (file) => ["src-tauri", "src", file].join("/");
const serve = (file) => ["src-tauri", "serve", file].join("/");

describe("check-changed", () => {
  it("runs nothing for a change to the words of a guide", () => {
    expect(names([["docs", "DESIGN.md"].join("/")])).toEqual([]);
  });

  it("runs the type scale only for a change to what is drawn", () => {
    expect(names(["src/lib/pins.ts"])).toEqual(["Types", "Tests that use the changed files"]);
    expect(names(["src/components/ui/page.tsx"])).toContain("Type scale");
  });

  it("checks both apps for what they share", () => {
    const { checks } = planChecks(["packages/portable/src/tickets.ts"]);
    expect(checks.map(({ name }) => name)).toEqual(["Types", "Tests that use the changed files", "Phone: types", "Phone: tests that use the changed files"]);
    expect(checks.at(-1).command).toContain("../packages/portable/src/tickets.ts");
  });

  it("checks both Rust crates, and a runtime test by its own name", () => {
    expect(names([core("store/index.rs"), serve("tests/headless_pair.rs")])).toEqual(["Rust: tests of the changed modules", "Rust: field names", "Rust: clippy", "Runtime: clippy", "Runtime: headless_pair"]);
  });

  it("gives each Rust test a process of its own, or says that it could not", () => {
    const own = planChecks([core("store/index.rs")], {}, () => "store::index::");
    expect(own.checks[0].command).toEqual(["cargo", "nextest", "run", "--no-fail-fast", "--locked", "--lib", "store::index::"]);
    expect(own.skipped.join()).not.toContain("nextest");
    const shared = planChecks([core("store/index.rs")], { nextest: false }, () => "store::index::");
    expect(shared.checks[0].command).toEqual(["cargo", "test", "--locked", "--lib", "--", "store::index::"]);
    expect(shared.skipped.join()).toContain("cargo-nextest");
  });

  it("runs a test that reads a changed file without importing it", () => {
    const { checks } = planChecks([core("events.rs")], { readers: ["src/types/events.test.ts", "mobile/src/events.test.ts"] }, () => "events::");
    expect(checks.find(({ name }) => name === "Tests that use the changed files").command).toContain("src/types/events.test.ts");
    expect(checks.find(({ name }) => name === "Phone: tests that use the changed files").command).toContain("src/events.test.ts");
  });

  it("says that Rust was left out", () => {
    const { checks, skipped } = planChecks([core("git.rs")], { rust: false });
    expect(checks).toEqual([]);
    expect(skipped.join()).toContain("--no-rust");
  });

  it("leaves out the filter of a module inside another that runs anyway", () => {
    const { checks } = planChecks(["a", "b"].map((name) => core(`${name}.rs`)), {}, (file) => (file.endsWith("a.rs") ? "store::" : "store::index::"));
    expect(checks[0].command.slice(-1)).toEqual(["store::"]);
  });

  it("names a module as Rust does", () => {
    const files = { [core("lib.rs")]: "mod git;\nmod store;", [core("store/mod.rs")]: "pub mod index;", [core("store/index.rs")]: '#[path = "workspace_ports.rs"]\npub mod workspace_ports;\n#[cfg(test)]\n#[path = "index_commit.rs"]\nmod commit;', [core("store/index_commit.rs")]: "", [core("git.rs")]: "" };
    const list = (folder) => Object.keys(files).filter((file) => file.startsWith(`${folder}/`) && !file.slice(folder.length + 1).includes("/")).map((file) => file.slice(folder.length + 1));
    const module = (file) => rustModule(file, (path) => files[path], list);
    expect(module(core("git.rs"))).toBe("git::");
    expect(module(core("store/mod.rs"))).toBe("store::");
    expect(module(core("store/index_commit.rs"))).toBe("store::index::commit::");
    expect(module(core("lib.rs"))).toBeNull();
    expect(module(serve("tests/headless_pair.rs"))).toBeNull();
  });

  it("does not take a filter that matched nothing for a pass", () => {
    expect(ranNothing("running 0 tests\n\ntest result: ok. 0 passed")).toBe(true);
    expect(ranNothing("running 0 tests\nrunning 3 tests")).toBe(false);
  });

  it("memoizes folder listings and file reads across many Rust modules", () => {
    const files = {
      [core("store/mod.rs")]: "pub mod index;\npub mod alpha;\npub mod beta;",
      [core("store/index.rs")]: '#[cfg(test)]\n#[path = "index_commit.rs"]\nmod commit;\n#[path = "index_extra.rs"]\nmod extra;',
      [core("store/index_commit.rs")]: "",
      [core("store/index_extra.rs")]: "",
      [core("store/alpha.rs")]: "",
      [core("store/beta.rs")]: "",
    };
    const listCalls = [];
    const readCalls = [];
    const list = (folder) => {
      listCalls.push(folder);
      return Object.keys(files)
        .filter((file) => file.startsWith(`${folder}/`) && !file.slice(folder.length + 1).includes("/"))
        .map((file) => file.slice(folder.length + 1));
    };
    const read = (path) => {
      readCalls.push(path);
      return files[path];
    };
    const resolve = createRustModuleResolver(read, list);
    expect(resolve(core("store/index_commit.rs"))).toBe("store::index::commit::");
    expect(resolve(core("store/index_extra.rs"))).toBe("store::index::extra::");
    expect(resolve(core("store/alpha.rs"))).toBe("store::alpha::");
    expect(resolve(core("store/beta.rs"))).toBe("store::beta::");
    expect(resolve(core("store/alpha.rs"))).toBe("store::alpha::");
    // The folder is listed once and each sibling file is read at most once.
    expect(listCalls).toEqual([core("store")]);
    expect(readCalls.length).toBe(Object.keys(files).length);
  });

  it("validates multiple commit messages from one batched git log output", () => {
    const valid = "1111111111111111111111111111111111111111\x1fSpeed up selector lookup\n\nUses a single batched git cat-file call.\n\x1e";
    const badPrefix = "\n2222222222222222222222222222222222222222\x1ffix: end with a period.\n\x1e";
    const badTrailer = "\n3333333333333333333333333333333333333333\x1fClean up cache key\n\nCo-Authored-By: Bot <bot@example.invalid>\n\x1e\n";
    expect(checkCommitMessages("")).toEqual([]);
    expect(checkCommitMessages(valid)).toEqual([]);
    const failures = checkCommitMessages(valid + badPrefix + badTrailer);
    expect(failures).toHaveLength(2);
    expect(failures[0]).toContain("222222222: commit-msg:");
    expect(failures[0]).toContain("trailing period");
    expect(failures[0]).toContain("type/scope prefix");
    expect(failures[1]).toContain("333333333: commit-msg:");
    expect(failures[1]).toContain("Forbidden trailer");
  });

  it("uses incremental tsc build info under node_modules/.cache/tsc", () => {
    const { checks } = planChecks(["packages/portable/src/tickets.ts"]);
    const desktopTsc = checks.find(({ name }) => name === "Types").command;
    const phoneTsc = checks.find(({ name }) => name === "Phone: types").command;
    expect(desktopTsc).toContain("--incremental");
    expect(desktopTsc).toContain("node_modules/.cache/tsc/tsconfig.tsbuildinfo");
    expect(phoneTsc).toContain("--incremental");
    expect(phoneTsc).toContain("node_modules/.cache/tsc/tsconfig.tsbuildinfo");
  });

  it("says what it would run for this repository", () => {
    const { status, stdout } = spawnSync(process.execPath, ["scripts/check-changed.mjs", "--list", "--base", "HEAD"], { encoding: "utf8" });
    expect(status).toBe(0);
    expect(stdout).toMatch(/changed files? since/);
  });
});
