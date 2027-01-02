import type { Bot, BotFolder } from "@/types/bots";

/** The key a folder's fold is remembered under, in this window's settings like every fold of the sidebar. */
export const botFolderKey = (folderId: string) => `bot-folder:${folderId}`;

/** The bots as the sidebar lists them, from top to bottom. */
export interface ArrangedBots {
  /** At the top, whatever folder they are in: unpinned, they are back in it. */
  pinned: Bot[];
  /** Every folder, an empty one too, so that it can be filled. */
  folders: { folder: BotFolder; bots: Bot[] }[];
  loose: Bot[];
}

/** The folder `bot` is in. One that is not there (any more) is none: no bot is ever missing from the list for it. */
export function folderOf(bot: Bot, folders: readonly BotFolder[]): BotFolder | null {
  return (bot.folder && folders.find((folder) => folder.id === bot.folder)) || null;
}

export function arrangeBots(bots: readonly Bot[], folders: readonly BotFolder[]): ArrangedBots {
  const rest = bots.filter((bot) => !bot.pinned);
  return {
    pinned: bots.filter((bot) => bot.pinned),
    folders: folders.map((folder) => ({ folder, bots: rest.filter((bot) => bot.folder === folder.id) })),
    loose: rest.filter((bot) => !folderOf(bot, folders)),
  };
}

/** `arrangeBots` as one list. */
export function botsInOrder(bots: readonly Bot[], folders: readonly BotFolder[]): Bot[] {
  const { pinned, folders: filled, loose } = arrangeBots(bots, folders);
  return [...pinned, ...filled.flatMap((entry) => entry.bots), ...loose];
}
