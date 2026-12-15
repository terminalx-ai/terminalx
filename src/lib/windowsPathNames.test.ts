import { describe, expect, it } from "vitest";
import { quickChatPlace, sessionProjectName } from "./quickChats";
import { repositoryName } from "./localEnvironment";
import { processLabel } from "./portForwards";
import { wakeReady } from "@/components/bots/BotDutyWake";
import type { DutyWake } from "@/types/botDuties";
import type { SessionEntry } from "@/types/session";

// Windows paths name their folder by its last part, the same as POSIX paths do.
describe("folder names from Windows paths", () => {
  it("a quick chat's folder and a session's project", () => {
    const session = { kind: "project", projectPath: "C:\\Users\\sample\\code\\app\\", cwd: "C:\\Users\\sample\\code\\app\\src" } as Pick<SessionEntry, "kind" | "projectPath" | "cwd">;
    expect(sessionProjectName(session, null)).toBe("app");
    expect(quickChatPlace({ ...session, kind: "quick", projectPath: "C:\\Users\\sample\\chats" })).toBe("src");
    expect(sessionProjectName({ kind: "project", projectPath: "/Users/sample/code/app/" } as Pick<SessionEntry, "kind" | "projectPath">, null)).toBe("app");
  });

  it("a repository's label from its Git common directory", () => {
    expect(repositoryName("C:\\Users\\sample\\code\\app\\.git", [])).toBe("app");
    expect(repositoryName("C:/Users/sample/code/app/.git", [{ name: "App", path: "C:/Users/sample/code/app" }])).toBe("App");
    expect(repositoryName("/Users/sample/code/app/.git", [])).toBe("app");
  });

  it("a listening process's folder", () => {
    expect(processLabel({ name: "node", cwd: "C:\\Users\\sample\\code\\site\\" })).toBe("node · site");
    expect(processLabel({ name: "node", cwd: "/Users/sample/code/site" })).toBe("node · site");
    // A root folder names nothing: no " · /" after the program.
    expect(processLabel({ name: "redis-server", cwd: "/" })).toBe("redis-server");
    expect(processLabel({ name: "redis-server", cwd: "C:\\" })).toBe("redis-server");
  });

  it("a watched file named by a Windows full path is ready", () => {
    const wake = (value: string) => ({ source: { kind: "watch", target: "file", value }, pollIntervalMinutes: 5, maxRunsPerTick: 1 }) as unknown as DutyWake;
    expect(wakeReady(wake("C:\\Users\\sample\\notes.txt"))).toBe(true);
    expect(wakeReady(wake("/Users/sample/notes.txt"))).toBe(true);
    expect(wakeReady(wake("notes.txt"))).toBe(false);
  });
});
