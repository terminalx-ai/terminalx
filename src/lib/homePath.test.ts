import { describe, expect, it } from "vitest";
import { homeLike, homeShort } from "./homePath";

describe("homeShort", () => {
  it("writes a folder under a Windows home as it is written everywhere else", () => {
    expect(homeShort("C:\\Users\\Mia\\code\\shop-web", "C:\\Users\\Mia")).toBe("~/code/shop-web");
    expect(homeShort("C:/Users/Mia/code/shop-web", "C:\\Users\\Mia")).toBe("~/code/shop-web");
    expect(homeShort("c:\\users\\mia\\code", "C:\\Users\\Mia")).toBe("~/code");
    expect(homeShort("C:\\Users\\Mia\\code", "C:\\Users\\Mia\\")).toBe("~/code");
    expect(homeShort("C:\\Users\\Mia Berger", "C:\\Users\\Mia Berger")).toBe("~");
  });

  it("leaves what is not in the home folder whole", () => {
    expect(homeShort("C:\\Users\\Mia2\\code", "C:\\Users\\Mia")).toBe("C:\\Users\\Mia2\\code");
    expect(homeShort("D:\\work\\shop-web", "C:\\Users\\Mia")).toBe("D:\\work\\shop-web");
    expect(homeShort("/Users/mia2/code", "/Users/mia")).toBe("/Users/mia2/code");
    expect(homeShort("/srv/shop-web", null)).toBe("/srv/shop-web");
  });

  it("keeps the POSIX paths as they were, capitals and backslashes included", () => {
    expect(homeShort("/Users/mia/code/shop-web", "/Users/mia")).toBe("~/code/shop-web");
    expect(homeShort("/Users/mia", "/Users/mia/")).toBe("~");
    expect(homeShort("/home/Mia/code", "/home/mia")).toBe("/home/Mia/code");
    expect(homeShort("/home/mia/a\\b", "/home/mia")).toBe("~/a\\b");
  });
});

it("tells the home folder of another computer by its usual place", () => {
  expect(homeLike("/Users/mia/code")).toBe("~/code");
  expect(homeLike("/home/mia/code")).toBe("~/code");
  expect(homeLike("C:\\Users\\Mia Berger\\code\\shop-web")).toBe("~/code/shop-web");
  expect(homeLike("D:\\work")).toBe("D:\\work");
  expect(homeLike("/srv/shop-web")).toBe("/srv/shop-web");
});
