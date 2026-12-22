import airtableLogo from "@/assets/connector-brands/airtable.svg";
import atlassianLogo from "@/assets/connector-brands/atlassian.svg";
import clickupLogo from "@/assets/connector-brands/clickup.svg";
import cloudflareLogo from "@/assets/connector-brands/cloudflare.svg";
import context7Logo from "@/assets/connector-brands/context7.svg";
import datadogLogo from "@/assets/connector-brands/datadog.svg";
import gitlabLogo from "@/assets/connector-brands/gitlab.svg";
import googleLogo from "@/assets/connector-brands/google.svg";
import granolaLogo from "@/assets/connector-brands/granola.svg";
import intercomLogo from "@/assets/connector-brands/intercom.svg";
import larkLogo from "@/assets/connector-brands/lark.svg";
import neonLogo from "@/assets/connector-brands/neon.svg";
import netlifyLogo from "@/assets/connector-brands/netlify.svg";
import notionLogo from "@/assets/connector-brands/notion.svg";
import posthogLogo from "@/assets/connector-brands/posthog.svg";
import sentryLogo from "@/assets/connector-brands/sentry.svg";
import slackLogo from "@/assets/connector-brands/slack.svg";
import stripeLogo from "@/assets/connector-brands/stripe.svg";
import supabaseLogo from "@/assets/connector-brands/supabase.svg";
import telegramLogo from "@/assets/connector-brands/telegram.svg";
import todoistLogo from "@/assets/connector-brands/todoist.svg";
import vercelLogo from "@/assets/connector-brands/vercel.svg";
import zapierLogo from "@/assets/connector-brands/zapier.svg";
import { Check, Link2, X } from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { cn } from "@/lib/cn";

/** Connector SVG assets mapped by catalog ID. */
const CONNECTOR_BRAND_ASSETS: Readonly<Record<string, { src: string; bg: string }>> = {
  airtable: { src: airtableLogo, bg: "#FFFFFF" },
  atlassian: { src: atlassianLogo, bg: "#FFFFFF" },
  clickup: { src: clickupLogo, bg: "#FFFFFF" },
  cloudflare: { src: cloudflareLogo, bg: "#FFFFFF" },
  context7: { src: context7Logo, bg: "#007A55" },
  datadog: { src: datadogLogo, bg: "#FFFFFF" },
  gitlab: { src: gitlabLogo, bg: "#FFFFFF" },
  google: { src: googleLogo, bg: "#FFFFFF" },
  granola: { src: granolaLogo, bg: "#B2C248" },
  intercom: { src: intercomLogo, bg: "#111216" },
  feishu: { src: larkLogo, bg: "#FFFFFF" },
  lark: { src: larkLogo, bg: "#FFFFFF" },
  neon: { src: neonLogo, bg: "#000000" },
  netlify: { src: netlifyLogo, bg: "#FFFFFF" },
  notion: { src: notionLogo, bg: "#FFFFFF" },
  posthog: { src: posthogLogo, bg: "#FFFFFF" },
  sentry: { src: sentryLogo, bg: "#362D59" },
  slack: { src: slackLogo, bg: "#FFFFFF" },
  stripe: { src: stripeLogo, bg: "#FFFFFF" },
  supabase: { src: supabaseLogo, bg: "#1C1C1C" },
  telegram: { src: telegramLogo, bg: "#FFFFFF" },
  todoist: { src: todoistLogo, bg: "#FFFFFF" },
  vercel: { src: vercelLogo, bg: "#111216" },
  zapier: { src: zapierLogo, bg: "#FFFFFF" },
};

/**
 * Brand SVG tiles for every app/connector in the "Add apps" catalog,
 * plus optional bottom-right badge (green check when added, spinner while signing in, cross on failure).
 */
export function BotAppLogo({
  id,
  name,
  fallbackGlyph,
  fallbackBg = "#18181B",
  fallbackFg = "#F4F4F5",
  size = "md",
  added = false,
  badge,
  className,
}: {
  id: string;
  name?: string;
  fallbackGlyph?: string;
  fallbackBg?: string;
  fallbackFg?: string;
  size?: "xs" | "sm" | "md" | "lg";
  added?: boolean;
  badge?: "added" | "done" | "failed" | "waiting";
  className?: string;
}) {
  const key = id.toLowerCase();
  const tileSize =
    size === "xs"
      ? "size-5 rounded-md"
      : size === "sm"
        ? "size-7 rounded-lg"
        : size === "lg"
          ? "size-12 rounded-2xl"
          : "size-10 rounded-xl";
  const imgSize =
    size === "xs"
      ? "size-3"
      : size === "sm"
        ? "size-4"
        : size === "lg"
          ? "size-6.5"
          : "size-5.5";

  const asset = CONNECTOR_BRAND_ASSETS[key];
  const tile = asset
    ? {
        bg: asset.bg,
        fg: "#FFFFFF",
        icon: (
          <img
            src={asset.src}
            alt=""
            decoding="async"
            draggable={false}
            className={cn(imgSize, "object-contain")}
          />
        ),
      }
    : renderInlineBrandTile(key, imgSize, fallbackGlyph, fallbackBg, fallbackFg, name);

  const resolvedBadge = badge ?? (added ? "added" : undefined);

  return (
    <span
      aria-hidden
      className={cn("relative inline-flex shrink-0 items-center justify-center", className)}
      data-testid={`bot-app-logo-${key}`}
    >
      <span
        style={{ backgroundColor: tile.bg, color: tile.fg }}
        className={cn(
          "inline-flex items-center justify-center border border-black/15 shadow-xs",
          tileSize,
        )}
      >
        {tile.icon}
      </span>
      {resolvedBadge && (
        <span
          className={cn(
            "absolute inline-flex items-center justify-center rounded-full ring-2 ring-background",
            size === "xs"
              ? "-right-0.5 -bottom-0.5 size-2.5"
              : size === "sm"
                ? "-right-1 -bottom-1 size-3.5"
                : size === "lg"
                  ? "-right-1.5 -bottom-1.5 size-5"
                  : "-right-1 -bottom-1 size-4",
            resolvedBadge === "added" || resolvedBadge === "done"
              ? "bg-[#22C55E] text-white"
              : resolvedBadge === "failed"
                ? "bg-destructive text-white"
                : "bg-card text-foreground",
          )}
          data-testid={`bot-app-added-badge-${key}`}
        >
          {resolvedBadge === "waiting" ? (
            <ProcessingMark tone="current" decorative className={size === "xs" ? "size-2" : size === "lg" ? "size-3" : "size-2.5"} />
          ) : resolvedBadge === "failed" ? (
            <X className={size === "xs" ? "size-2" : size === "lg" ? "size-3" : "size-2.5"} />
          ) : (
            <Check className={size === "xs" ? "size-2" : size === "lg" ? "size-3" : "size-2.5"} />
          )}
        </span>
      )}
    </span>
  );
}

interface BrandTile {
  bg: string;
  fg: string;
  icon: React.ReactNode;
}

function renderInlineBrandTile(
  key: string,
  svgSize: string,
  fallbackGlyph?: string,
  fallbackBg = "#18181B",
  fallbackFg = "#F4F4F5",
  name?: string,
): BrandTile {
  switch (key) {
    case "github":
      return {
        bg: "#FFFFFF",
        fg: "#181717",
        icon: (
          <svg viewBox="0 0 24 24" className={svgSize} fill="currentColor">
            <path
              fillRule="evenodd"
              clipRule="evenodd"
              d="M12 2C6.477 2 2 6.484 2 12.017c0 4.425 2.865 8.18 6.839 9.504.5.092.682-.217.682-.483 0-.237-.008-.868-.013-1.703-2.782.605-3.369-1.343-3.369-1.343-.454-1.158-1.11-1.466-1.11-1.466-.908-.62.069-.608.069-.608 1.003.07 1.53 1.032 1.53 1.032.892 1.53 2.341 1.088 2.91.832.092-.647.35-1.088.636-1.338-2.22-.253-4.555-1.113-4.555-4.951 0-1.093.39-1.988 1.029-2.688-.103-.253-.446-1.272.098-2.65 0 0 .84-.27 2.75 1.026A9.564 9.564 0 0 1 12 6.844a9.59 9.59 0 0 1 2.504.337c1.909-1.296 2.747-1.027 2.747-1.027.546 1.379.202 2.398.1 2.651.64.7 1.028 1.595 1.028 2.688 0 3.848-2.339 4.695-4.566 4.943.359.309.678.92.678 1.855 0 1.338-.012 2.419-.012 2.747 0 .268.18.58.688.482A10.019 10.019 0 0 0 22 12.017C22 6.484 17.522 2 12 2Z"
            />
          </svg>
        ),
      };

    case "linear":
      return {
        bg: "#111216",
        fg: "#FFFFFF",
        icon: (
          <svg viewBox="0 0 24 24" className={svgSize} fill="none">
            <path
              d="M3.1 13.7a9.2 9.2 0 0 0 7.2 7.2L3.1 13.7ZM3 10.4l10.6 10.6c.7-.1 1.4-.4 2-.7L3.7 8.4c-.3.6-.6 1.3-.7 2Zm1.9-4.1 12.8 12.8c.5-.4 1-.9 1.4-1.4L6.3 4.9c-.5.4-1 .9-1.4 1.4ZM8.6 3.5l11.9 11.9c.3-.8.5-1.7.5-2.7A9.2 9.2 0 0 0 11.3 3c-1 0-1.9.2-2.7.5Z"
              fill="#FFFFFF"
            />
          </svg>
        ),
      };

    case "discord":
      return {
        bg: "#5865F2",
        fg: "#FFFFFF",
        icon: (
          <svg viewBox="0 0 24 24" className={svgSize} fill="#FFFFFF">
            <path d="M19.3 6.2a15.3 15.3 0 0 0-3.8-1.2l-.5 1a14 14 0 0 0-6 0l-.5-1a15.3 15.3 0 0 0-3.8 1.2C2.3 9.7 1.7 13.1 2 16.5a15.4 15.4 0 0 0 4.6 2.3l1-1.6a10 10 0 0 1-1.5-.7l.4-.3a10.9 10.9 0 0 0 11 0l.4.3c-.5.3-1 .5-1.5.7l1 1.6a15.4 15.4 0 0 0 4.6-2.3c.4-3.9-.6-7.3-2.7-10.3ZM9 14.4c-.9 0-1.6-.8-1.6-1.8s.7-1.8 1.6-1.8 1.6.8 1.6 1.8-.7 1.8-1.6 1.8Zm6 0c-.9 0-1.6-.8-1.6-1.8s.7-1.8 1.6-1.8 1.6.8 1.6 1.8-.7 1.8-1.6 1.8Z" />
          </svg>
        ),
      };

    case "outlook":
      return {
        bg: "#FFFFFF",
        fg: "#0078D4",
        icon: (
          <svg viewBox="0 0 24 24" className={svgSize} fill="none">
            <rect x="9" y="5" width="11" height="14" rx="2" fill="#28A8EA" />
            <path d="M9 9.5 14.5 13 20 9.5" stroke="#FFFFFF" strokeWidth="1.5" strokeLinecap="round" />
            <rect x="4" y="7.5" width="9" height="9" rx="1.8" fill="#0078D4" />
            <circle cx="8.5" cy="12" r="2.3" stroke="#FFFFFF" strokeWidth="1.6" />
          </svg>
        ),
      };

    case "teams":
      return {
        bg: "#FFFFFF",
        fg: "#6264A7",
        icon: (
          <svg viewBox="0 0 24 24" className={svgSize} fill="none">
            <circle cx="16.5" cy="8.5" r="2.2" fill="#7B83EB" />
            <rect x="13" y="11.5" width="6.5" height="6.5" rx="2" fill="#7B83EB" />
            <rect x="4.5" y="7.5" width="9.5" height="9.5" rx="2" fill="#5059C9" />
            <path d="M7.2 10.5h4.2M9.3 10.5v4.5" stroke="#FFFFFF" strokeWidth="1.7" strokeLinecap="round" />
          </svg>
        ),
      };

    case "hubspot":
      return {
        bg: "#FF4800",
        fg: "#FFFFFF",
        icon: (
          <svg viewBox="0 0 24 24" className={svgSize} fill="none">
            <circle cx="12.5" cy="12.5" r="3.4" stroke="#FFFFFF" strokeWidth="2" />
            <circle cx="12.5" cy="5.5" r="1.5" fill="#FFFFFF" />
            <path d="M12.5 7v2.1" stroke="#FFFFFF" strokeWidth="1.8" />
            <circle cx="18.2" cy="15.8" r="1.7" fill="#FFFFFF" />
            <path d="M15.4 14.2 17 15.1" stroke="#FFFFFF" strokeWidth="1.8" />
            <circle cx="6.8" cy="15.8" r="1.7" fill="#FFFFFF" />
            <path d="M9.6 14.2 8 15.1" stroke="#FFFFFF" strokeWidth="1.8" />
          </svg>
        ),
      };

    case "salesforce":
      return {
        bg: "#FFFFFF",
        fg: "#00A1E0",
        icon: (
          <svg viewBox="0 0 24 24" className={svgSize} fill="none">
            <path
              d="M8.8 17.5h8.2a3.3 3.3 0 0 0 .4-6.6 4.4 4.4 0 0 0-8-1.5 3.6 3.6 0 0 0-5.4 3.2c0 2.7 2.1 4.9 4.8 4.9Z"
              fill="#00A1E0"
            />
          </svg>
        ),
      };

    case "asana":
      return {
        bg: "#FFFFFF",
        fg: "#F06A6A",
        icon: (
          <svg viewBox="0 0 24 24" className={svgSize} fill="none">
            <circle cx="12" cy="8" r="3" fill="#F06A6A" />
            <circle cx="7.6" cy="15.2" r="3" fill="#F06A6A" />
            <circle cx="16.4" cy="15.2" r="3" fill="#F06A6A" />
          </svg>
        ),
      };

    case "zendesk":
      return {
        bg: "#12130E",
        fg: "#FFFFFF",
        icon: (
          <svg viewBox="0 0 24 24" className={svgSize} fill="none">
            <path d="M5.5 7h5.8L5.5 14V7Z" fill="#FFFFFF" />
            <path d="M5.5 17a3 3 0 0 1 5.8 0H5.5Z" fill="#FFFFFF" />
            <path d="M18.5 17h-5.8l5.8-7v7Z" fill="#FFFFFF" />
            <path d="M18.5 7a3 3 0 0 1-5.8 0h5.8Z" fill="#FFFFFF" />
          </svg>
        ),
      };

    case "google-calendar":
      return {
        bg: "#FFFFFF",
        fg: "#4285F4",
        icon: (
          <svg viewBox="0 0 24 24" className={svgSize} fill="none">
            <rect x="4.5" y="5.5" width="15" height="14" rx="2.5" stroke="#4285F4" strokeWidth="1.9" />
            <path d="M4.5 9.8h15" stroke="#EA4335" strokeWidth="1.9" />
            <text x="12" y="16.8" textAnchor="middle" fill="#1A73E8" fontSize="6.5" fontWeight="700" fontFamily="sans-serif">
              31
            </text>
          </svg>
        ),
      };

    case "jira":
      return {
        bg: "#FFFFFF",
        fg: "#0052CC",
        icon: (
          <svg viewBox="0 0 24 24" className={svgSize} fill="none">
            <path d="M12.3 4.5H19v6.7l-3.6-3.6-3.1-3.1Z" fill="#0052CC" />
            <path d="M8.6 8.2h6.7v6.7l-3.6-3.6-3.1-3.1Z" fill="#2684FF" />
            <path d="M4.9 11.9h6.7v6.7L8 15l-3.1-3.1Z" fill="#4C9AFF" />
          </svg>
        ),
      };

    case "confluence":
      return {
        bg: "#FFFFFF",
        fg: "#0052CC",
        icon: (
          <svg viewBox="0 0 24 24" className={svgSize} fill="none">
            <path d="M5.5 15.2c1.8 2.6 5.6 3.7 9.6 2.2l3.4-1.3-1.4-3.3-3.2 1.2c-2.3.8-4.5.3-5.6-1.1l-2.8 2.3Z" fill="#0052CC" />
            <path d="M18.5 8.8c-1.8-2.6-5.6-3.7-9.6-2.2L5.5 7.9l1.4 3.3 3.2-1.2c2.3-.8 4.5-.3 5.6 1.1l2.8-2.3Z" fill="#2684FF" />
          </svg>
        ),
      };

    case "composio":
      return {
        bg: "#000000",
        fg: "#FFFFFF",
        icon: (
          <svg viewBox="0 0 24 24" className={svgSize} fill="none">
            <rect x="4.5" y="4.5" width="6.5" height="6.5" rx="1.5" fill="#FFFFFF" />
            <rect x="13" y="4.5" width="6.5" height="6.5" rx="1.5" fill="#A1A1AA" />
            <rect x="4.5" y="13" width="6.5" height="6.5" rx="1.5" fill="#A1A1AA" />
            <rect x="13" y="13" width="6.5" height="6.5" rx="1.5" fill="#FFFFFF" />
          </svg>
        ),
      };

    case "custom":
      return {
        bg: "#1E1E24",
        fg: "#E4E4E7",
        icon: <Link2 className={svgSize} />,
      };

    default:
      return {
        bg: fallbackBg,
        fg: fallbackFg,
        icon: (
          <span className="font-bold leading-none">
            {fallbackGlyph || (name ? name.slice(0, 2).toUpperCase() : "?")}
          </span>
        ),
      };
  }
}
