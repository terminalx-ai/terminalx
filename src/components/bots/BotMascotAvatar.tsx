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

export interface BotAvatarColorSwatch {
  hex: string;
  label: string;
}

/** Curated tile background colors for bot mascots. */
export const BOT_AVATAR_COLORS: readonly BotAvatarColorSwatch[] = [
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

export interface BotAvatarChoice {
  avatarId: BotAvatarId;
  /** Optional background tint override for the mascot tile (null uses the mascot's default). */
  bgColor?: string | null;
  /** Optional custom image data URL (uploaded, pasted, or dropped). */
  customImage?: string | null;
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
const APPEARANCE_KEY = "terminalx.bot.avatarAppearance.v1";
const listeners = new Set<() => void>();

interface StoredAppearance {
  bgColor?: string | null;
  customImage?: string | null;
}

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

function readAppearanceMap(): Record<string, StoredAppearance> {
  try {
    if (typeof window === "undefined" || !window.localStorage) return {};
    const raw = window.localStorage.getItem(APPEARANCE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, StoredAppearance>) : {};
  } catch {
    return {};
  }
}

let avatarMap: Record<string, BotAvatarId> = readMap();
let appearanceMap: Record<string, StoredAppearance> = readAppearanceMap();
let storeVersion = 0;

function notify() {
  storeVersion += 1;
  for (const listener of [...listeners]) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function persistMaps() {
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(avatarMap));
      window.localStorage.setItem(APPEARANCE_KEY, JSON.stringify(appearanceMap));
    }
  } catch {
    // Ignore storage errors in restricted environments.
  }
}

export function setBotAvatarId(botId: string, avatarId: BotAvatarId): void {
  avatarMap = { ...avatarMap, [botId]: avatarId };
  if (appearanceMap[botId]?.customImage) {
    appearanceMap = {
      ...appearanceMap,
      [botId]: { ...appearanceMap[botId], customImage: null },
    };
  }
  persistMaps();
  notify();
}

export function setBotAvatarChoice(botId: string, choice: BotAvatarChoice): void {
  avatarMap = { ...avatarMap, [botId]: choice.avatarId };
  const nextAppearance: StoredAppearance = {};
  if (choice.bgColor) nextAppearance.bgColor = choice.bgColor;
  if (choice.customImage) nextAppearance.customImage = choice.customImage;
  if (nextAppearance.bgColor || nextAppearance.customImage) {
    appearanceMap = { ...appearanceMap, [botId]: nextAppearance };
  } else if (botId in appearanceMap) {
    const rest = { ...appearanceMap };
    delete rest[botId];
    appearanceMap = rest;
  }
  persistMaps();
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

export function avatarTintColor(choice: Pick<BotAvatarChoice, "avatarId" | "bgColor">): string {
  if (choice.bgColor) return choice.bgColor;
  return AVATAR_BY_ID[choice.avatarId]?.bg ?? BOT_AVATARS[0]!.bg;
}

export function useBotAvatarId(botId?: string, roleTemplateId?: string): BotAvatarId {
  useSyncExternalStore(subscribe, () => storeVersion, () => storeVersion);
  if (botId && avatarMap[botId] && AVATAR_BY_ID[avatarMap[botId]!]) return avatarMap[botId]!;
  return defaultAvatarForRole(roleTemplateId, botId);
}

export function useBotAvatarChoice(botId?: string, roleTemplateId?: string): BotAvatarChoice {
  useSyncExternalStore(subscribe, () => storeVersion, () => storeVersion);
  const avatarId =
    botId && avatarMap[botId] && AVATAR_BY_ID[avatarMap[botId]!]
      ? avatarMap[botId]!
      : defaultAvatarForRole(roleTemplateId, botId);
  const appearance = botId ? appearanceMap[botId] : undefined;
  return {
    avatarId,
    bgColor: appearance?.bgColor ?? null,
    customImage: appearance?.customImage ?? null,
  };
}

const MAX_AVATAR_UPLOAD_BYTES = 10 * 1024 * 1024;
const AVATAR_OUTPUT_PX = 256;

/** Read an image File and center-crop/resize it to a compact square PNG data URL. */
export async function readAvatarImageFile(file: File): Promise<string> {
  if (!file.type.startsWith("image/")) {
    throw new Error("Please choose an image file (PNG, JPG, WebP, or GIF).");
  }
  if (file.size > MAX_AVATAR_UPLOAD_BYTES) {
    throw new Error("Image is too large. Choose an image under 10 MB.");
  }
  const dataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === "string") resolve(reader.result);
      else reject(new Error("Could not read image."));
    };
    reader.onerror = () => reject(new Error("Could not read image."));
    reader.readAsDataURL(file);
  });

  if (typeof document === "undefined" || typeof Image === "undefined") {
    return dataUrl;
  }

  let canvas: HTMLCanvasElement;
  let ctx: CanvasRenderingContext2D | null = null;
  try {
    canvas = document.createElement("canvas");
    canvas.width = AVATAR_OUTPUT_PX;
    canvas.height = AVATAR_OUTPUT_PX;
    ctx = canvas.getContext("2d");
  } catch {
    ctx = null;
  }
  if (!ctx) {
    return dataUrl;
  }
  const drawCtx = ctx;

  return new Promise<string>((resolve) => {
    const img = new Image();
    img.onload = () => {
      try {
        const side = Math.min(img.naturalWidth || img.width, img.naturalHeight || img.height);
        const sx = Math.max(0, Math.floor(((img.naturalWidth || img.width) - side) / 2));
        const sy = Math.max(0, Math.floor(((img.naturalHeight || img.height) - side) / 2));
        drawCtx.drawImage(img, sx, sy, side, side, 0, 0, AVATAR_OUTPUT_PX, AVATAR_OUTPUT_PX);
        resolve(canvas.toDataURL("image/png"));
      } catch {
        resolve(dataUrl);
      }
    };
    img.onerror = () => resolve(dataUrl);
    img.src = dataUrl;
  });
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
  bgColor,
  customImage,
  size = "md",
  paused = false,
  className,
}: {
  avatarId?: BotAvatarId;
  botId?: string;
  roleTemplateId?: string;
  bgColor?: string | null;
  customImage?: string | null;
  size?: keyof typeof SIZES;
  paused?: boolean;
  className?: string;
}) {
  const stored = useBotAvatarChoice(botId, roleTemplateId);
  const id = avatarId && AVATAR_BY_ID[avatarId] ? avatarId : stored.avatarId;
  const spec = AVATAR_BY_ID[id] ?? BOT_AVATARS[0]!;
  const resolvedCustom = customImage !== undefined ? customImage : stored.customImage;
  const resolvedBg = bgColor !== undefined ? (bgColor || spec.bg) : (stored.bgColor || spec.bg);

  return (
    <span
      aria-hidden
      style={{ backgroundColor: resolvedCustom ? undefined : resolvedBg }}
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
