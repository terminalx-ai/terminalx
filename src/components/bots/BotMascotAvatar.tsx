import { useSyncExternalStore } from "react";
import mascotMochi from "@/assets/bot-mascots/mochi.webp";
import mascotCrab from "@/assets/bot-mascots/crab.webp";
import mascotOcto from "@/assets/bot-mascots/octo.webp";
import mascotFox from "@/assets/bot-mascots/fox.webp";
import mascotOwl from "@/assets/bot-mascots/owl.webp";
import mascotCat from "@/assets/bot-mascots/cat.webp";
import mascotBear from "@/assets/bot-mascots/bear.webp";
import mascotSprout from "@/assets/bot-mascots/sprout.webp";
import mascotSeal from "@/assets/bot-mascots/seal.webp";
import mascotOtter from "@/assets/bot-mascots/otter.webp";
import mascotFrog from "@/assets/bot-mascots/frog.webp";
import mascotPanda from "@/assets/bot-mascots/panda.webp";
import mascotBunny from "@/assets/bot-mascots/bunny.webp";
import mascotDuck from "@/assets/bot-mascots/duck.webp";
import mascotKoala from "@/assets/bot-mascots/koala.webp";
import mascotSloth from "@/assets/bot-mascots/sloth.webp";
import { cn } from "@/lib/cn";

export type BotAvatarId =
  | "mochi"
  | "crab"
  | "octo"
  | "fox"
  | "owl"
  | "cat"
  | "bear"
  | "sprout"
  | "seal"
  | "otter"
  | "frog"
  | "panda"
  | "bunny"
  | "duck"
  | "koala"
  | "sloth";

export interface BotAvatarSpec {
  id: BotAvatarId;
  label: string;
  bg: string;
  src: string;
}

/** Illustrated TerminalX bot mascot portraits. */
export const BOT_AVATARS: readonly BotAvatarSpec[] = [
  { id: "mochi", label: "Mochi", bg: "#9DC9F3", src: mascotMochi },
  { id: "crab", label: "Crab", bg: "#9EC9F3", src: mascotCrab },
  { id: "octo", label: "Octo", bg: "#A5E1D4", src: mascotOcto },
  { id: "fox", label: "Fox", bg: "#F9D6BA", src: mascotFox },
  { id: "owl", label: "Owl", bg: "#C5D2FC", src: mascotOwl },
  { id: "cat", label: "Cat", bg: "#FDE589", src: mascotCat },
  { id: "bear", label: "Bear", bg: "#BAE8C6", src: mascotBear },
  { id: "sprout", label: "Sprout", bg: "#BCE5F9", src: mascotSprout },
  { id: "seal", label: "Seal", bg: "#BAE4FA", src: mascotSeal },
  { id: "otter", label: "Otter", bg: "#E7D5FC", src: mascotOtter },
  { id: "frog", label: "Frog", bg: "#BBF5CF", src: mascotFrog },
  { id: "panda", label: "Panda", bg: "#DFE7EF", src: mascotPanda },
  { id: "bunny", label: "Bunny", bg: "#FACEE3", src: mascotBunny },
  { id: "duck", label: "Duck", bg: "#FDED8E", src: mascotDuck },
  { id: "koala", label: "Koala", bg: "#DDD7FD", src: mascotKoala },
  { id: "sloth", label: "Sloth", bg: "#FED5A7", src: mascotSloth },
] as const;

const AVATAR_BY_ID: Readonly<Record<BotAvatarId, BotAvatarSpec>> = Object.fromEntries(
  BOT_AVATARS.map((spec) => [spec.id, spec]),
) as Record<BotAvatarId, BotAvatarSpec>;

const ROLE_DEFAULT_AVATAR: Record<string, BotAvatarId> = {
  cto: "crab",
  "chief-of-staff": "mochi",
  "ux-designer": "fox",
  "qa-engineer": "owl",
  "release-manager": "octo",
  "docs-writer": "bear",
  "security-auditor": "cat",
  watcher: "sprout",
};

const STORAGE_KEY = "terminalx.bot.avatars.v1";
const listeners = new Set<() => void>();

function readMap(): Record<string, BotAvatarId> {
  try {
    if (typeof window === "undefined" || !window.localStorage) return {};
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, BotAvatarId>) : {};
  } catch {
    return {};
  }
}

let avatarMap: Record<string, BotAvatarId> = readMap();

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function setBotAvatarId(botId: string, avatarId: BotAvatarId): void {
  avatarMap = { ...avatarMap, [botId]: avatarId };
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(avatarMap));
    }
  } catch {
    // Ignore storage errors in restricted environments.
  }
  for (const listener of [...listeners]) listener();
}

export function defaultAvatarForRole(roleTemplateId?: string, seed?: string): BotAvatarId {
  if (roleTemplateId && ROLE_DEFAULT_AVATAR[roleTemplateId]) {
    return ROLE_DEFAULT_AVATAR[roleTemplateId]!;
  }
  if (seed) {
    let hash = 0;
    for (const ch of seed) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
    return BOT_AVATARS[hash % BOT_AVATARS.length]!.id;
  }
  return "mochi";
}

export function useBotAvatarId(botId?: string, roleTemplateId?: string): BotAvatarId {
  const map = useSyncExternalStore(subscribe, () => avatarMap, () => avatarMap);
  if (botId && map[botId] && AVATAR_BY_ID[map[botId]!]) return map[botId]!;
  return defaultAvatarForRole(roleTemplateId, botId);
}

const SIZES = {
  xs: "size-5 rounded-md",
  sm: "size-7 rounded-lg",
  md: "size-10 rounded-xl",
  lg: "size-12 rounded-2xl",
  xl: "size-[72px] rounded-2xl",
} as const;

export function BotMascotAvatar({
  avatarId,
  botId,
  roleTemplateId,
  size = "md",
  paused = false,
  className,
}: {
  avatarId?: BotAvatarId;
  botId?: string;
  roleTemplateId?: string;
  size?: keyof typeof SIZES;
  paused?: boolean;
  className?: string;
}) {
  const resolved = useBotAvatarId(botId, roleTemplateId);
  const id = avatarId && AVATAR_BY_ID[avatarId] ? avatarId : resolved;
  const spec = AVATAR_BY_ID[id] ?? BOT_AVATARS[0]!;

  return (
    <span
      aria-hidden
      style={{ backgroundColor: spec.bg }}
      className={cn(
        "relative inline-flex shrink-0 items-center justify-center overflow-hidden shadow-xs ring-1 ring-inset ring-black/10",
        SIZES[size],
        paused && "opacity-55 grayscale",
        className,
      )}
      data-testid="bot-mascot-avatar"
      data-avatar={id}
    >
      <img
        src={spec.src}
        alt=""
        decoding="async"
        draggable={false}
        className="size-full object-cover"
      />
      {paused && (
        <span
          className="absolute -bottom-0.5 -right-0.5 size-2.5 rounded-full bg-warning ring-2 ring-background"
          data-testid="bot-avatar-paused"
        />
      )}
    </span>
  );
}
