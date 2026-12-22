/**
 * Per-bot client preferences shared between NewBotModal and BotDetailSettings.
 * Stored in localStorage keyed by bot id so choices made during creation
 * (linked project, fast mode, etc.) are immediately visible in Bot Settings.
 */
export interface BotLocalPrefs {
  boundProject: string;
  lookAround: boolean;
  lookAroundEvery: string;
  lookAroundFocus: string;
  memoryUpkeepEvery: "daily" | "weekly";
  memoryUpkeepAt: string;
  staleAfter: string;
  muteNotifications: boolean;
  notifyNeedsPermission: boolean;
  notifyTaskComplete: boolean;
  notifyCouldntFinish: boolean;
  mcpServersEnabled: boolean;
  disabledTools: string[];
  customSkills: string[];
  fastMode: boolean;
}

export const DEFAULT_BOT_PREFS: BotLocalPrefs = {
  boundProject: "",
  lookAround: true,
  lookAroundEvery: "4h",
  lookAroundFocus: "",
  memoryUpkeepEvery: "daily",
  memoryUpkeepAt: "03:00",
  staleAfter: "5d",
  muteNotifications: false,
  notifyNeedsPermission: true,
  notifyTaskComplete: true,
  notifyCouldntFinish: true,
  mcpServersEnabled: false,
  disabledTools: [],
  customSkills: [],
  fastMode: false,
};

function botPrefsKey(botId: string): string {
  return `terminalx.bot.prefs.v1:${botId}`;
}

export function readBotPrefs(botId: string): BotLocalPrefs {
  try {
    if (typeof window === "undefined" || !window.localStorage) return DEFAULT_BOT_PREFS;
    const raw = window.localStorage.getItem(botPrefsKey(botId));
    if (!raw) return DEFAULT_BOT_PREFS;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object"
      ? { ...DEFAULT_BOT_PREFS, ...(parsed as Partial<BotLocalPrefs>) }
      : DEFAULT_BOT_PREFS;
  } catch {
    return DEFAULT_BOT_PREFS;
  }
}

export function writeBotPrefs(botId: string, prefs: BotLocalPrefs): void {
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      window.localStorage.setItem(botPrefsKey(botId), JSON.stringify(prefs));
    }
  } catch {
    // Ignore storage failures in restricted environments.
  }
}

export function patchBotPrefs(botId: string, patch: Partial<BotLocalPrefs>): BotLocalPrefs {
  const next: BotLocalPrefs = { ...readBotPrefs(botId), ...patch };
  writeBotPrefs(botId, next);
  return next;
}
