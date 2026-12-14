import type { ComponentType } from "react";

/**
 * Brand SVG marks for the 5 remaining Marketplace shelves:
 * Productivity & Project Management, Cloud Hosting & Deployment,
 * Developer Tools, Business, and More Plugins.
 */

function tileBadge(
  id: string,
  bg: string,
  text: string,
  fg = "#FFFFFF",
  fontSize = "9.5",
): ComponentType<{ className?: string }> {
  return ({ className }) => (
    <svg viewBox="0 0 24 24" aria-hidden className={className} data-plugin-logo={id}>
      <rect x="2.2" y="2.2" width="19.6" height="19.6" rx="5.2" fill={bg} />
      <text
        x="12"
        y="15.2"
        textAnchor="middle"
        fill={fg}
        fontSize={fontSize}
        fontWeight="700"
        fontFamily="system-ui, -apple-system, sans-serif"
      >
        {text}
      </text>
    </svg>
  );
}

export const REMAINING_BRAND_LOGOS: Record<string, ComponentType<{ className?: string }>> = {
  // ── Productivity & Project Management ──
  "any-do": ({ className }) => (
    <svg viewBox="0 0 24 24" aria-hidden className={className} data-plugin-logo="any-do">
      <rect x="2.2" y="2.2" width="19.6" height="19.6" rx="5.2" fill="#0088FF" />
      <path d="M7.4 13.4l3 3L16.8 9" fill="none" stroke="#FFFFFF" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  ),
  docusign: ({ className }) => (
    <svg viewBox="0 0 24 24" aria-hidden className={className} data-plugin-logo="docusign">
      <rect x="2.5" y="10.5" width="9.5" height="9.5" rx="1.6" fill="#4C00FF" />
      <path d="M11 4h4.2a5.5 5.5 0 0 1 0 11H11V4z" fill="#FF5252" />
      <rect x="8.5" y="10.5" width="5" height="4.5" fill="#1E1B4B" />
    </svg>
  ),
  granola: ({ className }) => (
    <svg viewBox="0 0 24 24" aria-hidden className={className} data-plugin-logo="granola">
      <rect x="2.2" y="2.2" width="19.6" height="19.6" rx="5.2" fill="#B6CE5B" />
      <path
        d="M12 12.2a1.6 1.6 0 1 1 1.6-1.6c0 2-1.8 3.4-3.7 3.4-2.5 0-4.3-2.1-4.3-4.6 0-3.2 2.6-5.4 6-5.4 3.8 0 6.4 2.7 6.4 6.5 0 3.7-2.8 6.8-6.6 6.8"
        fill="none"
        stroke="#1C2410"
        strokeWidth="1.9"
        strokeLinecap="round"
      />
    </svg>
  ),
  "monday-com": ({ className }) => (
    <svg viewBox="0 0 24 24" aria-hidden className={className} data-plugin-logo="monday-com">
      <rect x="2.2" y="2.2" width="19.6" height="19.6" rx="5.2" fill="#18181B" />
      <path d="M7.2 15.8L10.4 8.6" stroke="#FF3D57" strokeWidth="3" strokeLinecap="round" />
      <path d="M12.2 15.8L15.4 8.6" stroke="#FFCB00" strokeWidth="3" strokeLinecap="round" />
      <circle cx="17.5" cy="15.3" r="1.8" fill="#00CA72" />
    </svg>
  ),
  pandadoc: tileBadge("pandadoc", "#248567", "pd", "#FFFFFF", "10"),
  trello: ({ className }) => (
    <svg viewBox="0 0 24 24" aria-hidden className={className} data-plugin-logo="trello">
      <rect x="2.2" y="2.2" width="19.6" height="19.6" rx="5" fill="#0052CC" />
      <rect x="6" y="5.8" width="5" height="11.4" rx="1.2" fill="#FFFFFF" />
      <rect x="13" y="5.8" width="5" height="7.4" rx="1.2" fill="#FFFFFF" />
    </svg>
  ),

  // ── Cloud Hosting & Deployment ──
  netlify: ({ className }) => (
    <svg viewBox="0 0 24 24" aria-hidden className={className} data-plugin-logo="netlify">
      <rect x="2.2" y="2.2" width="19.6" height="19.6" rx="5.2" fill="#181C22" />
      <path d="M12 5.2v4.3M12 14.5v4.3M5.2 12h4.3M14.5 12h4.3" stroke="#00C7B7" strokeWidth="2.1" strokeLinecap="round" />
      <path d="M8.4 8.4l3.6 3.6 3.6-3.6M8.4 15.6L12 12l3.6 3.6" fill="none" stroke="#FFFFFF" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  ),
  railway: ({ className }) => (
    <svg viewBox="0 0 24 24" aria-hidden className={className} data-plugin-logo="railway">
      <rect x="2.2" y="2.2" width="19.6" height="19.6" rx="5.2" fill="#13111C" />
      <circle cx="12" cy="12" r="6.8" fill="#FFFFFF" />
      <path d="M7.2 12.2h8.8M7.8 14.8h8.4M9.2 9.4h4.8c1.6 0 2.5 1 2.5 2.4" fill="none" stroke="#13111C" strokeWidth="1.7" strokeLinecap="round" />
    </svg>
  ),
  spacefast: tileBadge("spacefast", "#22E55A", "S", "#05190A", "13"),
  wix: tileBadge("wix", "#0F0F12", "WIX", "#FFFFFF", "7.4"),
  wordpress: ({ className }) => (
    <svg viewBox="0 0 24 24" aria-hidden className={className} data-plugin-logo="wordpress">
      <circle cx="12" cy="12" r="9.6" fill="#3858E9" />
      <circle cx="12" cy="12" r="7.5" fill="none" stroke="#FFFFFF" strokeWidth="1.2" opacity="0.85" />
      <path d="M6.8 8.8l2.7 7.6 2.5-6.8 2.5 6.8 2.4-7.2" fill="none" stroke="#FFFFFF" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  ),

  // ── Developer Tools ──
  "arize-ax": ({ className }) => (
    <svg viewBox="0 0 24 24" aria-hidden className={className} data-plugin-logo="arize-ax">
      <rect x="2.2" y="2.2" width="19.6" height="19.6" rx="5.2" fill="#16102A" />
      <path d="M6 15.2l2.6-6.2 2.6 6.2M7 13.4h3.2" fill="none" stroke="#EC4899" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M13.5 9.2l4.4 6M17.9 9.2l-4.4 6" stroke="#A855F7" strokeWidth="1.7" strokeLinecap="round" />
    </svg>
  ),
  auth0: ({ className }) => (
    <svg viewBox="0 0 24 24" aria-hidden className={className} data-plugin-logo="auth0">
      <rect x="2.2" y="2.2" width="19.6" height="19.6" rx="5.2" fill="#FFFFFF" />
      <path d="M12 5l6 2.4-1.5 6.8L12 18.8l-4.5-4.6L6 7.4 12 5z" fill="#111827" />
      <path d="M12 8.2l1.2 2.6 2.6.9-2.6.9L12 15.2l-1.2-2.6-2.6-.9 2.6-.9L12 8.2z" fill="#FFFFFF" />
    </svg>
  ),
  base44: ({ className }) => (
    <svg viewBox="0 0 24 24" aria-hidden className={className} data-plugin-logo="base44">
      <circle cx="12" cy="12" r="9.4" fill="#FF6B2B" />
      <rect x="2.4" y="13.2" width="19.2" height="2.2" fill="#141416" />
    </svg>
  ),
  "better-stack": ({ className }) => (
    <svg viewBox="0 0 24 24" aria-hidden className={className} data-plugin-logo="better-stack">
      <rect x="2.2" y="2.2" width="19.6" height="19.6" rx="5.2" fill="#FFFFFF" />
      <path d="M6.4 15.8V9.2l3.8 6.6V8.6l3.8 7.2v-5.2l3.6 5.2" fill="none" stroke="#111827" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  ),
  browserbase: tileBadge("browserbase", "#F93A23", "B", "#FFFFFF", "12.5"),
  clerk: ({ className }) => (
    <svg viewBox="0 0 24 24" aria-hidden className={className} data-plugin-logo="clerk">
      <path d="M16.8 7.4a6.8 6.8 0 1 0 0 9.2" fill="none" stroke="#6C47FF" strokeWidth="4.4" strokeLinecap="round" />
      <circle cx="12.4" cy="12" r="2.6" fill="#A5B4FC" />
    </svg>
  ),
  coderabbit: ({ className }) => (
    <svg viewBox="0 0 24 24" aria-hidden className={className} data-plugin-logo="coderabbit">
      <circle cx="12" cy="12" r="9.6" fill="#FF570A" />
      <path d="M9.5 6.8c.4 1.6 1 3 1.4 4.2M14.5 6.8c-.4 1.6-1 3-1.4 4.2" stroke="#FFFFFF" strokeWidth="2" strokeLinecap="round" />
      <circle cx="12" cy="13.8" r="3.4" fill="#FFFFFF" />
    </svg>
  ),
  "crowdstrike-falcon": ({ className }) => (
    <svg viewBox="0 0 24 24" aria-hidden className={className} data-plugin-logo="crowdstrike-falcon">
      <path d="M4.2 6.8l9.8 4.4 5.8 6-6.6-1.8-4.4 2.4-2-4.8-2.6-6.2z" fill="#E01E37" />
    </svg>
  ),
  datadog: ({ className }) => (
    <svg viewBox="0 0 24 24" aria-hidden className={className} data-plugin-logo="datadog">
      <rect x="2.2" y="2.2" width="19.6" height="19.6" rx="5.2" fill="#632CA6" />
      <path d="M7.5 16.4V9.6l2-2.2 2.5 1.4 2.5-1.4 2 2.2v6.8l-4.5 1.8-4.5-1.8z" fill="#FFFFFF" />
      <circle cx="10.4" cy="12" r="1" fill="#632CA6" />
      <circle cx="13.8" cy="12" r="1" fill="#632CA6" />
    </svg>
  ),
  dynatrace: ({ className }) => (
    <svg viewBox="0 0 24 24" aria-hidden className={className} data-plugin-logo="dynatrace">
      <path d="M4.5 7.5L13 4.5l6.5 3.5v8.5L11 19.5 4.5 16V7.5z" fill="#1496FF" />
      <path d="M13 4.5l6.5 3.5-8.5 3.5-6.5-4L13 4.5z" fill="#6F2DA8" />
      <path d="M11 11.5l8.5-3.5v8.5L11 19.5v-8z" fill="#73BE28" />
    </svg>
  ),
  "endor-labs-agent-kit": tileBadge("endor-labs-agent-kit", "#111827", "E", "#34D399", "12.5"),
  "exabeam-agentic-soc": ({ className }) => (
    <svg viewBox="0 0 24 24" aria-hidden className={className} data-plugin-logo="exabeam-agentic-soc">
      <path d="M5.5 17.5L11 6.5M10.5 17.5L15 9M15.2 17.5l3.3-6" stroke="#22C55E" strokeWidth="2.5" strokeLinecap="round" />
    </svg>
  ),
  expo: ({ className }) => (
    <svg viewBox="0 0 24 24" aria-hidden className={className} data-plugin-logo="expo">
      <rect x="2.2" y="2.2" width="19.6" height="19.6" rx="5.2" fill="#111116" />
      <path d="M6.8 16.6l4.6-8.4c.3-.5.9-.5 1.2 0l4.6 8.4" fill="none" stroke="#FFFFFF" strokeWidth="2.3" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  ),
  "grafana-cloud": ({ className }) => (
    <svg viewBox="0 0 24 24" aria-hidden className={className} data-plugin-logo="grafana-cloud">
      <circle cx="12" cy="12" r="7.5" fill="none" stroke="#F46800" strokeWidth="2.6" strokeDasharray="34 10" />
      <circle cx="12" cy="12" r="3.2" fill="#FBBF24" />
    </svg>
  ),
  harness: ({ className }) => (
    <svg viewBox="0 0 24 24" aria-hidden className={className} data-plugin-logo="harness">
      <rect x="5" y="5" width="14" height="14" rx="3.8" transform="rotate(45 12 12)" fill="#00ADE4" />
      <circle cx="12" cy="12" r="2.8" fill="#0B192C" />
    </svg>
  ),
  "incident-io": ({ className }) => (
    <svg viewBox="0 0 24 24" aria-hidden className={className} data-plugin-logo="incident-io">
      <rect x="2.2" y="2.2" width="19.6" height="19.6" rx="5.2" fill="#F25533" />
      <path d="M12.2 6.2c2.8 2.4 4.2 5 4.2 7.4a4.4 4.4 0 1 1-8.8 0c0-1.6.7-3.1 1.8-4.4.4 1.1 1.2 1.8 2 1.8.2-1.8.4-3.3.8-4.8z" fill="#FFFFFF" />
    </svg>
  ),
  keenable: ({ className }) => (
    <svg viewBox="0 0 24 24" aria-hidden className={className} data-plugin-logo="keenable">
      <circle cx="8.6" cy="12" r="4.6" fill="#2563EB" />
      <circle cx="15.8" cy="12" r="4.6" fill="#3B82F6" />
      <circle cx="9.6" cy="12" r="1.6" fill="#0F172A" />
      <circle cx="16.8" cy="12" r="1.6" fill="#0F172A" />
    </svg>
  ),
  "keenable-select": ({ className }) => (
    <svg viewBox="0 0 24 24" aria-hidden className={className} data-plugin-logo="keenable-select">
      <circle cx="8.6" cy="12" r="4.6" fill="#1D4ED8" />
      <circle cx="15.8" cy="12" r="4.6" fill="#60A5FA" />
      <circle cx="9.6" cy="12" r="1.6" fill="#FFFFFF" />
      <circle cx="16.8" cy="12" r="1.6" fill="#FFFFFF" />
    </svg>
  ),
  "leapwork-play": ({ className }) => (
    <svg viewBox="0 0 24 24" aria-hidden className={className} data-plugin-logo="leapwork-play">
      <rect x="2.2" y="2.2" width="19.6" height="19.6" rx="5.2" fill="#0F2027" />
      <circle cx="12.8" cy="12.2" r="5" fill="none" stroke="#E2E8F0" strokeWidth="2.4" />
      <circle cx="7.4" cy="9.2" r="1.7" fill="#38BDF8" />
    </svg>
  ),
  "mongodb-atlas": ({ className }) => (
    <svg viewBox="0 0 24 24" aria-hidden className={className} data-plugin-logo="mongodb-atlas">
      <path d="M12 3.4c3.4 3.6 5.2 6.8 5.2 10.2 0 3.3-2 5.4-5.2 6.8-3.2-1.4-5.2-3.5-5.2-6.8 0-3.4 1.8-6.6 5.2-10.2z" fill="#00ED64" />
      <path d="M12 6.2v13.8" stroke="#00684A" strokeWidth="1.4" strokeLinecap="round" />
    </svg>
  ),
  neo4j: tileBadge("neo4j", "#FFFFFF", "neo4j", "#0F172A", "6.2"),
  parallel: ({ className }) => (
    <svg viewBox="0 0 24 24" aria-hidden className={className} data-plugin-logo="parallel">
      <rect x="2.2" y="2.2" width="19.6" height="19.6" rx="5.2" fill="#18181B" />
      <circle cx="12" cy="12" r="6.4" fill="none" stroke="#E4E4E7" strokeWidth="1.5" />
      <path d="M6.2 9.8h11.6M5.8 12h12.4M6.2 14.2h11.6" stroke="#A1A1AA" strokeWidth="1.3" />
    </svg>
  ),
  pingone: tileBadge("pingone", "#B3282D", "Ping", "#FFFFFF", "7.4"),
  postman: ({ className }) => (
    <svg viewBox="0 0 24 24" aria-hidden className={className} data-plugin-logo="postman">
      <circle cx="12" cy="12" r="9.6" fill="#FF6C37" />
      <path d="M8.5 15.5l7.2-7.2M11.6 8.3h4.1v4.1" fill="none" stroke="#FFFFFF" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  ),
  qodo: ({ className }) => (
    <svg viewBox="0 0 24 24" aria-hidden className={className} data-plugin-logo="qodo">
      <circle cx="12" cy="12" r="7.2" fill="#7952F5" />
      <circle cx="10.4" cy="10.8" r="2.2" fill="#FFFFFF" />
      <path d="M15.4 15.4l3.2 2.4" stroke="#A78BFA" strokeWidth="2.4" strokeLinecap="round" />
    </svg>
  ),
  "scandit-sdk": tileBadge("scandit-sdk", "#1E222B", "SC", "#94A3B8", "8.6"),
  "sentinelone-purple-ai": ({ className }) => (
    <svg viewBox="0 0 24 24" aria-hidden className={className} data-plugin-logo="sentinelone-purple-ai">
      <path d="M12 3.4l7.4 4.3v8.6L12 20.6l-7.4-4.3V7.7L12 3.4z" fill="#6D28D9" />
      <path d="M8.4 9.5l3.6-2 3.6 2-3.6 2.2 3.6 2.2-3.6 2.1-3.6-2.1" fill="none" stroke="#E9D5FF" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  ),
  sentry: ({ className }) => (
    <svg viewBox="0 0 24 24" aria-hidden className={className} data-plugin-logo="sentry">
      <rect x="2.2" y="2.2" width="19.6" height="19.6" rx="5.2" fill="#4E2A8E" />
      <path d="M12 6.2l5.8 10.2h-2.4c0-3.2-1.8-5.8-4.5-7l1.1-3.2zM6.2 16.4h3.2c0-1.5.7-2.8 1.8-3.5L9.8 10.4 6.2 16.4z" fill="#FFFFFF" />
    </svg>
  ),
  sonarqube: tileBadge("sonarqube", "#5B778F", "S", "#FFFFFF", "12"),
  tavily: ({ className }) => (
    <svg viewBox="0 0 24 24" aria-hidden className={className} data-plugin-logo="tavily">
      <rect x="2.2" y="2.2" width="19.6" height="19.6" rx="5.2" fill="#1E3A8A" />
      <path d="M7.5 8.5h9M12 8.5v8.2" stroke="#60A5FA" strokeWidth="2.4" strokeLinecap="round" />
      <circle cx="16.4" cy="15.4" r="1.8" fill="#F59E0B" />
    </svg>
  ),
  "testmu-ai": tileBadge("testmu-ai", "#0284C7", "Tμ", "#FFFFFF", "10"),
  github: ({ className }) => (
    <svg viewBox="0 0 24 24" aria-hidden className={className} data-plugin-logo="github">
      <circle cx="12" cy="12" r="9.6" fill="#181717" />
      <path
        d="M9.5 17.6c-2.6.8-2.6-1.3-3.6-1.6m7.2 3.2v-2.4c0-.7-.2-1.2-.6-1.6 2-.2 4.1-1 4.1-4.5 0-1-.4-1.8-1-2.4.1-.2.4-1.2-.1-2.4 0 0-.8-.2-2.5 1a8.6 8.6 0 0 0-4.6 0C6.7 5.7 5.9 5.9 5.9 5.9c-.5 1.2-.2 2.2-.1 2.4-.6.6-1 1.4-1 2.4 0 3.5 2.1 4.3 4.1 4.5-.4.4-.6.9-.6 1.6v2.4"
        fill="none"
        stroke="#FFFFFF"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  ),
  neon: ({ className }) => (
    <svg viewBox="0 0 24 24" aria-hidden className={className} data-plugin-logo="neon">
      <rect x="2.2" y="2.2" width="19.6" height="19.6" rx="5.2" fill="#0B1F17" />
      <path d="M7.4 16.5V7.5l6.8 6.4V7.5h2.4v9h-2.2l-4.6-4.4v4.4H7.4z" fill="#00E599" />
    </svg>
  ),
  playwright: ({ className }) => (
    <svg viewBox="0 0 24 24" aria-hidden className={className} data-plugin-logo="playwright">
      <rect x="2.2" y="2.2" width="19.6" height="19.6" rx="5.2" fill="#1A2E1D" />
      <path d="M6.4 8.2c2.2-.6 4.4-.2 5.4.8v4.8c0 2.1-1.3 3.4-3.1 3.6-1.6-.4-2.5-1.9-2.5-4.1l.2-5.1z" fill="#E2574C" />
      <path d="M17.6 7.4c-2.4-.7-4.8-.2-5.8.9v5.2c0 2.3 1.4 3.7 3.4 3.9 1.7-.5 2.6-2.1 2.6-4.5l-.2-5.5z" fill="#2EAD33" />
    </svg>
  ),

  // ── Business ──
  bigin: ({ className }) => (
    <svg viewBox="0 0 24 24" aria-hidden className={className} data-plugin-logo="bigin">
      <path d="M5.4 6.2h13.2l-5 6.4v5.2l-3.2-1.8v-3.4l-5-6.4z" fill="none" stroke="#1FAE5A" strokeWidth="2.1" strokeLinejoin="round" />
    </svg>
  ),
  intercom: ({ className }) => (
    <svg viewBox="0 0 24 24" aria-hidden className={className} data-plugin-logo="intercom">
      <rect x="2.2" y="2.2" width="19.6" height="19.6" rx="5.2" fill="#18181B" />
      <path d="M7.5 8.5v5M10.5 7.5v6M13.5 7.5v6M16.5 8.5v5" stroke="#FFFFFF" strokeWidth="1.7" strokeLinecap="round" />
      <path d="M7.5 15.6c2.6 1.8 6.4 1.8 9 0" fill="none" stroke="#FFFFFF" strokeWidth="1.7" strokeLinecap="round" />
    </svg>
  ),
  "levels-fyi": ({ className }) => (
    <svg viewBox="0 0 24 24" aria-hidden className={className} data-plugin-logo="levels-fyi">
      <rect x="2.2" y="2.2" width="19.6" height="19.6" rx="5.2" fill="#52606D" />
      <path d="M6.8 16.5h10.4V7.5h-3.4v3h-3.5v3H6.8v3z" fill="#FFFFFF" />
    </svg>
  ),
  semrush: ({ className }) => (
    <svg viewBox="0 0 24 24" aria-hidden className={className} data-plugin-logo="semrush">
      <rect x="2.2" y="2.2" width="19.6" height="19.6" rx="5.2" fill="#1F1630" />
      <path d="M6.5 13.5c2.2-3.4 6.2-5 10.6-3.8-1.6 1.4-2.1 2.8-1.4 4.2-3.4 1.2-6.8.8-9.2-.4z" fill="#A855F7" />
      <circle cx="15.2" cy="11.6" r="1.4" fill="#FF642D" />
    </svg>
  ),
  "wispr-flow": ({ className }) => (
    <svg viewBox="0 0 24 24" aria-hidden className={className} data-plugin-logo="wispr-flow">
      <rect x="2.2" y="2.2" width="19.6" height="19.6" rx="5.2" fill="#18181B" />
      <path d="M6.5 10.2v3.6M9.2 8.2v7.6M12 6.8v10.4M14.8 9v6M17.5 10.6v2.8" stroke="#FFFFFF" strokeWidth="1.8" strokeLinecap="round" />
    </svg>
  ),
  zapier: tileBadge("zapier", "#FF4F00", "zap", "#FFFFFF", "8.6"),
  "zoho-books": ({ className }) => (
    <svg viewBox="0 0 24 24" aria-hidden className={className} data-plugin-logo="zoho-books">
      <rect x="4" y="4.5" width="16" height="15" rx="2.8" fill="none" stroke="#3B82F6" strokeWidth="2" />
      <path d="M9.5 4.5v15M12.5 9.5h4.5M12.5 13.5h3.5" stroke="#3B82F6" strokeWidth="1.8" strokeLinecap="round" />
    </svg>
  ),
  "zoho-crm": ({ className }) => (
    <svg viewBox="0 0 24 24" aria-hidden className={className} data-plugin-logo="zoho-crm">
      <circle cx="9.2" cy="12" r="4.2" fill="none" stroke="#0EA5E9" strokeWidth="2.1" />
      <circle cx="14.8" cy="12" r="4.2" fill="none" stroke="#38BDF8" strokeWidth="2.1" />
    </svg>
  ),
  "zoho-desk": ({ className }) => (
    <svg viewBox="0 0 24 24" aria-hidden className={className} data-plugin-logo="zoho-desk">
      <path d="M5.5 6.8h13v8.4h-7.2l-3.8 2.8v-2.8h-2V6.8z" fill="none" stroke="#22C55E" strokeWidth="2" strokeLinejoin="round" />
      <path d="M9.2 10.8h5.6" stroke="#22C55E" strokeWidth="1.8" strokeLinecap="round" />
    </svg>
  ),
  "zoho-projects": ({ className }) => (
    <svg viewBox="0 0 24 24" aria-hidden className={className} data-plugin-logo="zoho-projects">
      <path d="M5.2 12.2l4.4 4.4 9.2-9.2" fill="none" stroke="#EF4444" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M8.8 11.4l2.4 2.4 5.4-5.4" fill="none" stroke="#22C55E" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  ),

  // ── More Plugins ──
  "cad-and-simulation": ({ className }) => (
    <svg viewBox="0 0 24 24" aria-hidden className={className} data-plugin-logo="cad-and-simulation">
      <path d="M12 3.2L19.6 7.6v8.8L12 20.8l-7.6-4.4V7.6L12 3.2z" fill="#0EA5E9" />
      <path d="M12 3.2L19.6 7.6 12 12 4.4 7.6 12 3.2z" fill="#7DD3FC" />
      <path d="M12 12l7.6-4.4v8.8L12 20.8V12z" fill="#2563EB" />
      <circle cx="12" cy="12" r="2.1" fill="#FFFFFF" />
    </svg>
  ),
  harvey: tileBadge("harvey", "#18181B", "H", "#FFFFFF", "13"),
  n8n: ({ className }) => (
    <svg viewBox="0 0 24 24" aria-hidden className={className} data-plugin-logo="n8n">
      <rect x="2.2" y="2.2" width="19.6" height="19.6" rx="5.2" fill="#18181B" />
      <path d="M6.8 12h10.4M10.5 12l3-3.2M10.5 12l3 3.2" stroke="#EA4B71" strokeWidth="1.9" strokeLinecap="round" />
      <circle cx="6.8" cy="12" r="1.6" fill="#EA4B71" />
      <circle cx="14.2" cy="8.8" r="1.6" fill="#EA4B71" />
      <circle cx="14.2" cy="15.2" r="1.6" fill="#EA4B71" />
      <circle cx="17.4" cy="12" r="1.6" fill="#EA4B71" />
    </svg>
  ),
  "adspirer-marketing-analytics": tileBadge("adspirer-marketing-analytics", "#141416", "AD", "#FFFFFF", "9.5"),
  aiven: ({ className }) => (
    <svg viewBox="0 0 24 24" aria-hidden className={className} data-plugin-logo="aiven">
      <rect x="2.2" y="2.2" width="19.6" height="19.6" rx="5.2" fill="#18181B" />
      <ellipse cx="12" cy="12.8" rx="5.2" ry="3.8" fill="#FFFFFF" />
      <path d="M7 9.8l-2-2.2M17 9.8l2-2.2M6.5 14.2l-2 1.8M17.5 14.2l2 1.8" stroke="#FFFFFF" strokeWidth="1.6" strokeLinecap="round" />
      <circle cx="10.2" cy="12.4" r="1" fill="#18181B" />
      <circle cx="13.8" cy="12.4" r="1" fill="#18181B" />
    </svg>
  ),
  bird: tileBadge("bird", "#141416", "B", "#FFFFFF", "11.5"),
  boardwise: tileBadge("boardwise", "#FFFFFF", "BW", "#111827", "9"),
  cobrief: tileBadge("cobrief", "#9CA3AF", "C", "#FFFFFF", "12"),
  "cortex-appsec": tileBadge("cortex-appsec", "#FFFFFF", "CA", "#16A34A", "9"),
  courtlistener: tileBadge("courtlistener", "#A83232", "CL", "#FFFFFF", "9"),
  courtroom5: tileBadge("courtroom5", "#FFFFFF", "C5", "#DC2626", "9.5"),
  "descrybe-legal-engine": tileBadge("descrybe-legal-engine", "#E11D48", "D", "#FFFFFF", "12.5"),
  "directcase-legal-search": tileBadge("directcase-legal-search", "#1E3A8A", "DC", "#38BDF8", "9"),
  firecrawl: ({ className }) => (
    <svg viewBox="0 0 24 24" aria-hidden className={className} data-plugin-logo="firecrawl">
      <rect x="2.2" y="2.2" width="19.6" height="19.6" rx="5.2" fill="#FFFFFF" />
      <path d="M12.2 5.4c2.8 2.6 4.4 5.2 4.4 7.8a4.6 4.6 0 1 1-9.2 0c0-1.7.8-3.4 2-4.6.4 1.1 1.1 1.8 1.9 1.8.2-1.8.5-3.4.9-5z" fill="#FF6B35" />
    </svg>
  ),
  "coreweave-forge-agent-lens": tileBadge("coreweave-forge-agent-lens", "#FFFFFF", "CW", "#2563EB", "9"),
  ideals: tileBadge("ideals", "#10B981", "Id", "#FFFFFF", "10"),
  lawve: tileBadge("lawve", "#DC2626", "Lv", "#FFFFFF", "10"),
  "legal-data-hunter": tileBadge("legal-data-hunter", "#0284C7", "LD", "#FFFFFF", "9"),
  legalquants: tileBadge("legalquants", "#4F46E5", "LQ", "#FFFFFF", "9"),
  "midpage-legal-research": tileBadge("midpage-legal-research", "#2563EB", "MP", "#FFFFFF", "9"),
  "orca-security": tileBadge("orca-security", "#0891B2", "OS", "#FFFFFF", "9"),
};
