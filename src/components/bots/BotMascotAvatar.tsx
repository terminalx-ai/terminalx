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

export interface BotAvatarSwatch {
  hex: string;
  label: string;
}

/** Curated tile background swatches for mascot avatars. */
export const BOT_AVATAR_SWATCHES: readonly BotAvatarSwatch[] = [
  { hex: "#b3dbf4", label: "Sky" },
  { hex: "#ffffff", label: "White" },
  { hex: "#c9b8e8", label: "Lavender" },
  { hex: "#f4c4cf", label: "Pink" },
  { hex: "#f8cfa8", label: "Peach" },
  { hex: "#f6e3a1", label: "Butter" },
  { hex: "#c5dfb5", label: "Sage" },
  { hex: "#b5e3d8", label: "Mint" },
  { hex: "#8fa3b8", label: "Slate" },
  { hex: "#3a3f4b", label: "Graphite" },
  { hex: "#1f2126", label: "Ink" },
] as const;

export const DEFAULT_BOT_AVATAR_COLOR = "#b3dbf4";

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

export interface BotAvatarConfig {
  avatarId: BotAvatarId;
  /** Optional custom tile background hex color for mascot portraits. */
  color?: string | null;
  /** Optional uploaded/pasted custom square image data URL. */
  customImage?: string | null;
}

const LEGACY_STORAGE_KEY = "terminalx.bot.avatars.v1";
const CONFIG_STORAGE_KEY = "terminalx.bot.avatarConfig.v1";
const listeners = new Set<() => void>();

function isValidAvatarId(value: unknown): value is BotAvatarId {
  return typeof value === "string" && value in AVATAR_BY_ID;
}

function readLegacyMap(): Record<string, BotAvatarId> {
  try {
    if (typeof window === "undefined" || !window.localStorage) return {};
    const raw = window.localStorage.getItem(LEGACY_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, BotAvatarId>) : {};
  } catch {
    return {};
  }
}

function readConfigMap(): Record<string, BotAvatarConfig> {
  const legacy = readLegacyMap();
  const merged: Record<string, BotAvatarConfig> = {};
  for (const [id, avatarId] of Object.entries(legacy)) {
    if (isValidAvatarId(avatarId)) {
      merged[id] = { avatarId };
    }
  }
  try {
    if (typeof window === "undefined" || !window.localStorage) return merged;
    const raw = window.localStorage.getItem(CONFIG_STORAGE_KEY);
    if (!raw) return merged;
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object") {
      for (const [id, entry] of Object.entries(parsed as Record<string, unknown>)) {
        if (!entry || typeof entry !== "object") continue;
        const record = entry as Partial<BotAvatarConfig>;
        const avatarId = isValidAvatarId(record.avatarId) ? record.avatarId : merged[id]?.avatarId ?? "mochi";
        merged[id] = {
          avatarId,
          color: typeof record.color === "string" && record.color.trim() ? record.color.trim() : null,
          customImage: typeof record.customImage === "string" && record.customImage.startsWith("data:image/") ? record.customImage : null,
        };
      }
    }
  } catch {
    // Ignore malformed config storage.
  }
  return merged;
}

let configMap: Record<string, BotAvatarConfig> = readConfigMap();

function persistConfigMap(): void {
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      window.localStorage.setItem(CONFIG_STORAGE_KEY, JSON.stringify(configMap));
      const legacy: Record<string, BotAvatarId> = {};
      for (const [id, entry] of Object.entries(configMap)) {
        legacy[id] = entry.avatarId;
      }
      window.localStorage.setItem(LEGACY_STORAGE_KEY, JSON.stringify(legacy));
    }
  } catch {
    // Ignore storage quota / security errors.
  }
}

function notify(): void {
  for (const listener of [...listeners]) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function setBotAvatarId(botId: string, avatarId: BotAvatarId): void {
  const prev = configMap[botId];
  configMap = {
    ...configMap,
    [botId]: {
      avatarId,
      color: prev?.color ?? null,
      customImage: null,
    },
  };
  persistConfigMap();
  notify();
}

export function setBotAvatarConfig(botId: string, config: BotAvatarConfig): void {
  configMap = {
    ...configMap,
    [botId]: {
      avatarId: isValidAvatarId(config.avatarId) ? config.avatarId : "mochi",
      color: config.color && config.color.trim() ? config.color.trim() : null,
      customImage: config.customImage && config.customImage.startsWith("data:image/") ? config.customImage : null,
    },
  };
  persistConfigMap();
  notify();
}

export function resetBotAvatarsForTests(): void {
  configMap = readConfigMap();
  notify();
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

export function avatarSpecForId(avatarId: BotAvatarId): BotAvatarSpec {
  return AVATAR_BY_ID[avatarId] ?? BOT_AVATARS[0]!;
}

export function resolveBotAvatarBg(avatarId: BotAvatarId, color?: string | null): string {
  if (color && color.trim()) return color.trim();
  return avatarSpecForId(avatarId).bg;
}

export function useBotAvatarConfig(botId?: string, roleTemplateId?: string): BotAvatarConfig {
  const map = useSyncExternalStore(subscribe, () => configMap, () => configMap);
  if (botId && map[botId]) return map[botId]!;
  return { avatarId: defaultAvatarForRole(roleTemplateId, botId), color: null, customImage: null };
}

export function useBotAvatarId(botId?: string, roleTemplateId?: string): BotAvatarId {
  return useBotAvatarConfig(botId, roleTemplateId).avatarId;
}

const SIZES = {
  xs: "size-5 rounded-md",
  sm: "size-7 rounded-lg",
  md: "size-10 rounded-xl",
  lg: "size-12 rounded-2xl",
  xl: "size-[72px] rounded-2xl",
  "2xl": "size-28 rounded-xl",
} as const;

export function BotMascotAvatar({
  avatarId,
  color,
  customImage,
  botId,
  roleTemplateId,
  size = "md",
  paused = false,
  className,
}: {
  avatarId?: BotAvatarId;
  color?: string | null;
  customImage?: string | null;
  botId?: string;
  roleTemplateId?: string;
  size?: keyof typeof SIZES;
  paused?: boolean;
  className?: string;
}) {
  const stored = useBotAvatarConfig(botId, roleTemplateId);
  const id = avatarId && AVATAR_BY_ID[avatarId] ? avatarId : stored.avatarId;
  const spec = AVATAR_BY_ID[id] ?? BOT_AVATARS[0]!;
  const resolvedCustom = customImage !== undefined ? customImage : (avatarId ? null : stored.customImage);
  const resolvedColor = color !== undefined ? color : (avatarId ? null : stored.color);
  const bg = resolvedCustom ? "transparent" : resolveBotAvatarBg(id, resolvedColor);

  return (
    <span
      aria-hidden
      style={{ backgroundColor: bg }}
      className={cn(
        "relative inline-flex shrink-0 items-center justify-center overflow-hidden shadow-xs ring-1 ring-inset ring-black/10",
        SIZES[size],
        paused && "opacity-55 grayscale",
        className,
      )}
      data-testid="bot-mascot-avatar"
      data-avatar={resolvedCustom ? "custom" : id}
    >
      <img
        src={resolvedCustom || spec.src}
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
