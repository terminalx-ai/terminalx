# Plugins Marketplace — Full Implementation, Env & Open-Source Audit Report

**Branch audited:** `feat/plugins-marketplace-redesign`  
**Date:** 2026-12-10

---

## 1. Executive Summary & Current State

The current branch delivers a complete **UI shell, brand icon library, chat `/` command palette integration, and local Google OAuth 2.0 loopback flow** with Keychain token persistence. However, **end-to-end plugin execution** (actually giving Claude/Codex live tools, MCP connections, and refreshed OAuth tokens) and **open-source secret management** still require architectural work before production launch.

### What Is Built vs. What Is Still Needed

| Area | Current State on Branch | Production Readiness |
| --- | --- | --- |
| **Marketplace UI & Shelves** | 9 curated shelves (`Google Workspace`, `Build with Google`, `Design`, `Science`, `Productivity`, `Cloud`, `Dev Tools`, `Business`, `More Plugins`) + `Featured` in [`src/lib/pluginCatalog.ts`](../src/lib/pluginCatalog.ts) | UI complete; catalog is hardcoded in TS rather than a versioned registry manifest |
| **Brand Logos** | Official multicolor SVG marks in [`src/components/skills/PluginLogo.tsx`](../src/components/skills/PluginLogo.tsx) across cards, featured tiles, detail header, and prompts | Complete (can expand remaining Lucide fallbacks over time) |
| **In-Page Detail & `⋮` Menu** | Breadcrumb (`Plugins / <slug>`), `✓ Added` / `Disabled` status, `⋮` (**Disable / Enable / Remove**), example prompts, `Overview / Accounts / Skills / Permissions`, context bar, version in [`src/components/skills/SkillsView.tsx`](../src/components/skills/SkillsView.tsx) | UI complete; token counts & versions are static catalog metadata |
| **Chat `/` Slash Commands** | Added & enabled plugins inject `/gdocs`, `/gsheets`, `/gmail`, etc. into [`src/components/chat/slashCommands.ts`](../src/components/chat/slashCommands.ts), [`src/components/chat/Composer.tsx`](../src/components/chat/Composer.tsx), and [`src/components/session/NewSessionView.tsx`](../src/components/session/NewSessionView.tsx) via [`src/lib/marketplacePlugins.ts`](../src/lib/marketplacePlugins.ts) | Picker wiring complete; **does not yet inject `SKILL.md` or executable tools into the agent runtime** |
| **Google OAuth Loopback** | Real PKCE (`S256`) loopback server + Keychain storage (`google_plugin_accounts`, `google_plugin_sign_in`, `google_plugin_set_label`, `google_plugin_sign_out`) in [`src-tauri/src/google_plugin_oauth.rs`](../src-tauri/src/google_plugin_oauth.rs) | Works locally with `.env.local`; **needs token refresh, broker architecture for OSS releases, and Google OAuth app verification** |
| **MCP-Backed Plugins** | Catalog items link to `RECOMMENDED` presets (`Figma`, `Linear`, `Notion`, `Slack`, `Stripe`, `Vercel`, `Sentry`, `Supabase`, etc.) | Clicking `+` currently toggles `localStorage` only; **not yet wired to `mcp.save()` + `mcp.signIn()`** |
| **Non-MCP / CLI Plugins** | Catalog entries exist for Canva, ClickUp, Science, Atlassian, etc. | **No runtime installer or bundled skill/CLI package yet** |

---

## 2. Full Technical Gap Analysis (What Is Needed to Ship)

### 2.1 Agent Runtime Execution (Biggest Functional Gap)
Right now, adding **Google Docs** stores `"google-docs"` in `localStorage`, saves real Google OAuth tokens in the OS Keychain, and registers `/gdocs` in the composer autocomplete. When a user sends `/gdocs summarize this doc`, the agent still needs **three runtime pieces** to actually execute it:

1. **Skill Injection (`SKILL.md`)**: When a plugin is added and enabled, TerminalX needs to materialize or inject its skill instructions into the active agent session (matching how `skills.install` installs skills for Claude Code / Codex). Disabling (`⋮ → Disable`) must exclude that skill from new turns.
2. **Tool / MCP Execution Layer**: An agent cannot call `docs.googleapis.com` directly using a Keychain secret unless TerminalX provides either:
   - A **local stdio MCP server** bundled or spawned by TerminalX (e.g., a lightweight Google Workspace MCP server that reads the refreshed access token from Rust/Keychain on demand — tokens never exposed to the LLM prompt), **or**
   - A **sandboxed CLI shim** (such as `gdocs`, `gsheets`, `gmail` CLIs) whose credentials are injected via an authenticated local proxy so raw refresh tokens are never readable by arbitrary shell commands.
3. **Automatic Access Token Refresh**: [`src-tauri/src/google_plugin_oauth.rs`](../src-tauri/src/google_plugin_oauth.rs) saves `refresh_token` and `expires_at_ms`, but does not yet refresh expired access tokens (`grant_type=refresh_token` against `https://oauth2.googleapis.com/token` ~2 minutes before expiry, matching `REFRESH_SKEW_MS` in [`src-tauri/src/linear_oauth.rs`](../src-tauri/src/linear_oauth.rs#L35)).

### 2.2 Wiring MCP-Backed Plugins Directly to `mcp_servers`
TerminalX **already has** a full, zero-secret MCP OAuth + Keychain engine in [`src-tauri/src/mcp_servers/oauth.rs`](../src-tauri/src/mcp_servers/oauth.rs) (RFC 7591 dynamic client registration + PKCE + loopback listener).
- For every catalog plugin with `item.mcp` (`Figma`, `Linear`, `Notion`, `Slack`, `Stripe`, `Vercel`, `Sentry`, `Supabase`, `Neon`, `PostHog`, `Datadog`, `Context7`, `Playwright`, `Firecrawl`, `GitHub`):
  - Clicking `+` should call `mcp.save(...)` (for Claude Code & Codex) and trigger `mcp.signIn(...)` if `auth === "oauth"`.
  - Clicking `⋮ → Disable` / `Enable` should call `mcp.setOff(key, off)` (already partially hooked when a matching MCP server exists).
  - Clicking `⋮ → Remove` should call `mcp.remove(key)`.
- **Key advantage**: MCP-backed plugins require **zero env vars** and **zero OAuth client secrets** in TerminalX.

### 2.3 Registry Manifest vs. Hardcoded Catalog
Currently, all ~68 plugins live hardcoded in [`src/lib/pluginCatalog.ts`](../src/lib/pluginCatalog.ts). For a maintainable marketplace:
- Define a versioned `catalog.json` schema (`id`, `slug`, `version`, `kind: "mcp" | "skill-git" | "google-workspace"`, `repoUrl` + pinned commit SHA or `mcpUrl`, `scopes`, `permissions`, `commands`, `prompts`).
- Ship a bundled fallback snapshot in the app + optionally fetch signed/ETag-cached catalog updates from a public repo (e.g., `terminalx-plugins` registry repo on GitHub).
- Compute **Context usage** tokens dynamically from the installed `SKILL.md` / tool schema bytes instead of static numbers.

### 2.4 Persistence & Sync
Currently, added/disabled catalog state lives in `window.localStorage` (`terminalx.plugins.marketplaceState`). Moving enabled plugin state to the Rust config directory (beside `mcp_servers` and `agent-logins.json`) ensures:
- Consistent state across windows and restarts,
- Rust-side agent launchers (Claude Code / Codex / ACP) can read enabled plugins directly when starting a session.

### 2.5 Security & Policy Enforcement
- **Never expose OAuth tokens to the frontend or LLM context** — already satisfied by [`src-tauri/src/google_plugin_oauth.rs`](../src-tauri/src/google_plugin_oauth.rs) (`GooglePluginAccountView` strips tokens).
- **Executable file inspection**: Any Git-installed marketplace skill should pass through the existing safety checks in [`src/components/skills/InstallSkillDialog.tsx`](../src/components/skills/InstallSkillDialog.tsx) before enabling.
- **Least-privilege scopes**: Request only the scopes for the plugin being added (currently done via `item.auth.scopes`, merged incrementally via `include_granted_scopes=true`).

---

## 3. Where Environment Variables Belong (Dev vs. CI vs. Release)

> [!CAUTION]
> **Never commit `.env.local` or hardcode `TERMINALX_GOOGLE_OAUTH_CLIENT_SECRET` in the public Git repository or inside an open-source desktop binary.** Anyone can extract secrets from a public repo or compiled binary, exhaust your Google Cloud quota, or trigger Google OAuth suspension.

### Placement Matrix

| Environment | Where to Place Env Vars | Notes |
| --- | --- | --- |
| **Local Development** | `.env.local` in repository root | Already gitignored via `*.local` in [`.gitignore`](../.gitignore#L13). Automatically loaded by [`src-tauri/src/google_plugin_oauth.rs`](../src-tauri/src/google_plugin_oauth.rs). |
| **Repository Template (committed)** | `.env.example` (repo root) | Commit **placeholder values only** (`TERMINALX_GOOGLE_OAUTH_CLIENT_ID=...`) with setup instructions for contributors. |
| **CI / Automated Tests** | GitHub Actions **Repository Secrets** (only if running live OAuth integration tests) | Unit tests in `google_plugin_oauth.rs` use `MemoryStore` and need **no** secrets at all. |
| **Official Packaged Releases (`.dmg`, `.msi`, `.AppImage`)** | **Server-side only** on `terminalx-server` (Secret Manager / Fly / Railway / Cloud Run env) | Desktop binary talks to `terminalx-server` OAuth broker — **zero Google Client Secret in the desktop app**. |
| **Self-Hosted / OSS Users Building From Source** | User's own `.env.local`, OS env vars, or an optional **"Custom OAuth Client"** UI field saved in Keychain | Each self-hoster uses their own free Google Cloud Desktop OAuth Client ID. |

---

## 4. Managing OAuth & Plugins in an Open-Source Project

Open-source desktop apps solve this cleanly using a **3-tier hybrid model**:

```mermaid
flowchart TD
    User["User clicks + on a Plugin"] --> Kind{"Plugin Integration Type"}
    Kind -->|"MCP Server (Figma, Stripe, Linear, Sentry...)"| MCP["Direct MCP OAuth (RFC 7591 + PKCE)"]
    MCP --> Zero["Zero secrets needed in TerminalX"]
    Kind -->|"Google Workspace — Official Build"| Broker["terminalx-server OAuth Broker"]
    Broker --> DeepLink["terminalx://auth/google/callback"]
    Broker --> ServerSecret["Client Secret stays on server only"]
    Kind -->|"Google Workspace — OSS / Self-Built"| BYO["Local Loopback PKCE (google_plugin_oauth.rs)"]
    BYO --> LocalEnv["User provides own Client ID in .env.local or Settings"]
```

### Tier 1 — Prefer Official Hosted MCP Servers (Zero Secrets)
For the vast majority of the Marketplace (`Figma`, `Linear`, `Notion`, `Slack`, `Stripe`, `Vercel`, `Sentry`, `Supabase`, `Neon`, `PostHog`, `Datadog`, `Cloudflare`, `Atlassian`, `GitHub`, `Context7`), connect via TerminalX's existing [`src-tauri/src/mcp_servers/oauth.rs`](../src-tauri/src/mcp_servers/oauth.rs).
- No secrets in the repo.
- No server broker required.
- Works identically for official builds and open-source forks.

### Tier 2 — Official Releases Use a Server OAuth Broker for Google Workspace
Mirror TerminalX's existing Linear integration in [`src-tauri/src/linear_oauth.rs`](../src-tauri/src/linear_oauth.rs):
- Add four endpoints to `terminalx-server`:
  - `POST /v1/desktop/integrations/google/oauth/start`
  - `POST /v1/desktop/integrations/google/oauth/exchange`
  - `POST /v1/desktop/integrations/google/oauth/refresh`
  - `POST /v1/desktop/integrations/google/oauth/revoke`
- Desktop app registers `terminalx://auth/google/callback` (same deep-link mechanism already wired in [`src-tauri/src/lib.rs`](../src-tauri/src/lib.rs#L677)).
- `GOOGLE_OAUTH_CLIENT_SECRET` never leaves `terminalx-server`.

### Tier 3 — Open-Source Contributors Use BYO Loopback OAuth (Already Built)
Keep [`src-tauri/src/google_plugin_oauth.rs`](../src-tauri/src/google_plugin_oauth.rs) as the **BYO (Bring Your Own Credentials)** path for anyone building TerminalX from source without `terminalx-server`:
- Document setup in `CONTRIBUTING.md` + `.env.example`.
- Optionally expose a collapsible **"Use your own Google OAuth Client ID"** form in the `Accounts` tab when `TERMINALX_GOOGLE_OAUTH_CLIENT_ID` is unset, saving the user's Client ID in Keychain/config so non-developers can also self-configure.

### Google OAuth Verification & CASA Compliance (Critical Before Public Launch)
> [!IMPORTANT]
> Google classifies `gmail.modify`, `gmail.compose`, and full `drive` as **Restricted Scopes**, and `documents`, `spreadsheets`, `presentations`, `calendar` as **Sensitive Scopes**.

Before non-test users can sign into an official TerminalX Google OAuth app without seeing Google's **"This app isn't verified"** block screen:
1. **Unverified / Testing mode (today)**: Works immediately for up to **100 manually added Test Users** in Google Cloud Console (great for development and private beta).
2. **Sensitive scopes (`docs`, `sheets`, `slides`, `calendar`)**: Requires Google OAuth brand & scope verification (homepage, privacy policy, YouTube demo video showing scope usage; typically 1–2 weeks, free).
3. **Restricted scopes (`gmail.*`, full `drive`)**: Requires an annual **CASA Tier 2 security assessment** (typically $500–$2,000/yr via a Google-approved lab) — consider switching `drive` to the **non-restricted** `drive.file` scope (per-file access) where possible, and staging Gmail as an optional/verified tier or BYO-only plugin until CASA is complete.

### Open-Source Plugin Catalog Governance
- Move the catalog out of `src/lib/pluginCatalog.ts` into a dedicated `catalog/` JSON schema (or separate `terminalx-plugins` repo) with:
  - **JSON Schema validation in CI** (unique slugs, valid icons, allowed auth types, no raw secrets).
  - **Pinned versions / commit SHAs** for any Git-based skill repository (never blindly track `main` without hash/tag pinning).
  - **Clear trust tiers**: `Official` (maintained by TerminalX / vendor), `Verified Partner` (official vendor MCP endpoint), `Community` (explicit warning before install).

---

## 5. Recommended Phased Rollout Plan

| Phase | Scope | Deliverable |
| --- | --- | --- |
| **Phase 0 (Housekeeping)** | Add `.env.example`, verify `.env.local` stays untracked, wire MCP-backed Marketplace cards (`+`, `Disable`, `Remove`) directly to `mcp.save` / `mcp.setOff` / `mcp.remove` | 15+ real MCP plugins work end-to-end immediately with zero secrets |
| **Phase 1 (Google Workspace Runtime)** | Add token refresh in [`src-tauri/src/google_plugin_oauth.rs`](../src-tauri/src/google_plugin_oauth.rs), build a local Google Workspace MCP bridge (Docs/Sheets/Slides/Drive/Calendar/Gmail tools using Keychain tokens), and inject `SKILL.md` for `/gdocs` etc. | Typing `/gdocs` in chat actually reads & edits real Google Docs |
| **Phase 2 (OSS Self-Host UX)** | Add "Custom Google OAuth Client ID" UI fallback in `Accounts` tab + move enabled plugin state from `localStorage` to Rust app config | Anyone cloning the open-source repo can enable Google Workspace cleanly |
| **Phase 3 (Production Scale)** | Add Google OAuth broker endpoints to `terminalx-server`, migrate catalog to signed JSON manifest, complete Google OAuth verification (start with Sensitive scopes + `drive.file`) | One-click Google sign-in for all official TerminalX users |
