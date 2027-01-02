import { expect, it } from "vitest";
import type { Bot } from "@/types/bots";
import { arrangeBots, botsInOrder, folderOf } from "./botFolders";

const bot = (id: string, extra: Partial<Bot> = {}) => ({ id, name: id, ...extra }) as Bot;
const folders = [{ id: "f1", name: "Release" }, { id: "f2", name: "Empty" }];

it("lists the pinned bots first, then every folder with its bots, then the rest", () => {
  const bots = [bot("loose"), bot("in", { folder: "f1" }), bot("top", { pinned: true, folder: "f1" }), bot("in2", { folder: "f1" })];
  const arranged = arrangeBots(bots, folders);
  expect(arranged.pinned.map((b) => b.id)).toEqual(["top"]);
  expect(arranged.folders.map((entry) => [entry.folder.name, entry.bots.map((b) => b.id)])).toEqual([["Release", ["in", "in2"]], ["Empty", []]]);
  expect(botsInOrder(bots, folders).map((b) => b.id)).toEqual(["top", "in", "in2", "loose"]);
});

it("never loses a bot whose folder is not there", () => {
  const bots = [bot("a", { folder: "gone" }), bot("b")];
  expect(folderOf(bots[0], folders)).toBeNull();
  expect(botsInOrder(bots, folders).map((b) => b.id)).toEqual(["a", "b"]);
});
