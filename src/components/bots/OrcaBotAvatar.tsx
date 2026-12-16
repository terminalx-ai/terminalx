import { useSyncExternalStore } from "react";
import mascotA1 from "@/assets/bot-mascots/A1.webp";
import mascotB1 from "@/assets/bot-mascots/B1.webp";
import mascotD1 from "@/assets/bot-mascots/D1.webp";
import mascotE1 from "@/assets/bot-mascots/E1.webp";
import mascotF1 from "@/assets/bot-mascots/F1.webp";
import mascotG1 from "@/assets/bot-mascots/G1.webp";
import mascotH1 from "@/assets/bot-mascots/H1.webp";
import mascotH2 from "@/assets/bot-mascots/H2.webp";
import mascotI1 from "@/assets/bot-mascots/I1.webp";
import mascotJ1 from "@/assets/bot-mascots/J1.webp";
import mascotK2 from "@/assets/bot-mascots/K2.webp";
import mascotL2 from "@/assets/bot-mascots/L2.webp";
import mascotM1 from "@/assets/bot-mascots/M1.webp";
import mascotN1 from "@/assets/bot-mascots/N1.webp";
import mascotO1 from "@/assets/bot-mascots/O1.webp";
import mascotP3 from "@/assets/bot-mascots/P3.webp";
import { cn } from "@/lib/cn";

export type OrcaAvatarId =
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

export interface OrcaAvatarSpec {
  id: OrcaAvatarId;
  label: string;
  bg: string;
  src: string;
}

/** Authentic Orca illustrated bot mascot portraits. */
export const ORCA_AVATARS: readonly OrcaAvatarSpec[] = [
  { id: "mochi", label: "Mochi", bg: "#9AC8F5", src: mascotA1 },
  { id: "crab", label: "Crab", bg: "#9AC8F5", src: mascotE1 },
  { id: "octo", label: "Octo", bg: "#A7E6D7", src: mascotB1 },
  { id: "fox", label: "Fox", bg: "#FAD8BC", src: mascotD1 },
  { id: "owl", label: "Owl", bg: "#C7D2FE", src: mascotF1 },
  { id: "cat", label: "Cat", bg: "#FDE68A", src: mascotG1 },
  { id: "bear", label: "Bear", bg: "#BCEAC8", src: mascotH1 },
  { id: "sprout", label: "Sprout", bg: "#BAE6FD", src: mascotI1 },
  { id: "seal", label: "Seal", bg: "#BAE6FD", src: mascotH2 },
  { id: "otter", label: "Otter", bg: "#E9D5FF", src: mascotJ1 },
  { id: "frog", label: "Frog", bg: "#BBF7D0", src: mascotK2 },
  { id: "panda", label: "Panda", bg: "#E2E8F0", src: mascotL2 },
  { id: "bunny", label: "Bunny", bg: "#FBCFE8", src: mascotM1 },
  { id: "duck", label: "Duck", bg: "#FEF08A", src: mascotN1 },
  { id: "koala", label: "Koala", bg: "#DDD6FE", src: mascotO1 },
  { id: "sloth", label: "Sloth", bg: "#FED7AA", src: mascotP3 },
] as const;

const AVATAR_BY_ID: Readonly<Record<OrcaAvatarId, OrcaAvatarSpec>> = Object.fromEntries(
  ORCA_AVATARS.map((spec) => [spec.id, spec]),
) as Record<OrcaAvatarId, OrcaAvatarSpec>;

const ROLE_DEFAULT_AVATAR: Record<string, OrcaAvatarId> = {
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

function readMap(): Record<string, OrcaAvatarId> {
  try {
    if (typeof window === "undefined" || !window.localStorage) return {};
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, OrcaAvatarId>) : {};
  } catch {
    return {};
  }
}

let avatarMap: Record<string, OrcaAvatarId> = readMap();

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function setBotAvatarId(botId: string, avatarId: OrcaAvatarId): void {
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

export function defaultAvatarForRole(roleTemplateId?: string, seed?: string): OrcaAvatarId {
  if (roleTemplateId && ROLE_DEFAULT_AVATAR[roleTemplateId]) {
    return ROLE_DEFAULT_AVATAR[roleTemplateId]!;
  }
  if (seed) {
    let hash = 0;
    for (const ch of seed) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
    return ORCA_AVATARS[hash % ORCA_AVATARS.length]!.id;
  }
  return "mochi";
}

export function useBotAvatarId(botId?: string, roleTemplateId?: string): OrcaAvatarId {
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

export function OrcaBotAvatar({
  avatarId,
  botId,
  roleTemplateId,
  size = "md",
  paused = false,
  className,
}: {
  avatarId?: OrcaAvatarId;
  botId?: string;
  roleTemplateId?: string;
  size?: keyof typeof SIZES;
  paused?: boolean;
  className?: string;
}) {
  const resolved = useBotAvatarId(botId, roleTemplateId);
  const id = avatarId && AVATAR_BY_ID[avatarId] ? avatarId : resolved;
  const spec = AVATAR_BY_ID[id] ?? ORCA_AVATARS[0]!;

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
      data-testid="orca-bot-avatar"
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
