import { describe, expect, it } from "vitest";
import { basename, dirName, fileName, isAbsolute, shortPath, trimTrailingSeparators } from "./paths";

describe("basename", () => {
  it("names the last part of POSIX, Windows and UNC paths", () => {
    expect(basename("/Users/sample/code/app")).toBe("app");
    expect(basename("C:\\Users\\sample\\code\\app")).toBe("app");
    expect(basename("C:/Users/sample/code/app")).toBe("app");
    expect(basename("\\\\server\\share\\app")).toBe("app");
    expect(basename("C:\\Users\\sample/code\\mixed.txt")).toBe("mixed.txt");
  });

  it("ignores trailing separators and keeps a bare name or root", () => {
    expect(basename("/Users/sample/app/")).toBe("app");
    expect(basename("C:\\Users\\sample\\app\\\\")).toBe("app");
    expect(basename("notes.md")).toBe("notes.md");
    expect(basename("/")).toBe("/");
    expect(basename("C:\\")).toBe("C:\\");
    expect(basename("")).toBe("");
  });

  it("is what fileName answers too", () => {
    expect(fileName("C:\\Users\\sample\\shot.png")).toBe("shot.png");
    expect(fileName("src/lib/paths.ts")).toBe("paths.ts");
  });
});

describe("dirName", () => {
  it("drops the last part on either separator", () => {
    expect(dirName("src/lib/paths.ts")).toBe("src/lib");
    expect(dirName("C:\\Users\\sample\\shot.png")).toBe("C:\\Users\\sample");
    expect(dirName("notes.md")).toBe("");
  });
});

describe("isAbsolute", () => {
  it("accepts POSIX, drive and UNC paths", () => {
    expect(isAbsolute("/x")).toBe(true);
    expect(isAbsolute("C:\\x")).toBe(true);
    expect(isAbsolute("c:/x")).toBe(true);
    expect(isAbsolute("\\\\server\\share")).toBe(true);
  });

  it("rejects relative and drive-relative paths", () => {
    expect(isAbsolute("src/x")).toBe(false);
    expect(isAbsolute("C:x")).toBe(false);
    expect(isAbsolute("")).toBe(false);
    expect(isAbsolute(undefined)).toBe(false);
  });
});

describe("trimTrailingSeparators", () => {
  it("strips both separators but keeps a root", () => {
    expect(trimTrailingSeparators("/Users/sample/app//")).toBe("/Users/sample/app");
    expect(trimTrailingSeparators("C:\\Users\\sample\\app\\")).toBe("C:\\Users\\sample\\app");
    expect(trimTrailingSeparators("/")).toBe("/");
    expect(trimTrailingSeparators("C:\\")).toBe("C:\\");
  });
});

describe("shortPath", () => {
  it("folds a Windows home to ~ and drops a Windows cwd", () => {
    expect(shortPath("C:\\Users\\sample\\code\\app")).toBe("~\\code\\app");
    expect(shortPath("C:\\Users\\sample\\code\\app\\src\\a.ts", "C:\\Users\\sample\\code\\app")).toBe("src\\a.ts");
    expect(shortPath("/Users/sample/code/app")).toBe("~/code/app");
  });
});
