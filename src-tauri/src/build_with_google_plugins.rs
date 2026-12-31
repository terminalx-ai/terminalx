//! Local runtime sync for **Build with Google** Marketplace plugins.
//!
//! When the user adds, enables, disables, or removes a Build with Google plugin in
//! TerminalX, this module synchronizes:
//! - Managed `SKILL.md` files into `~/.claude/skills/<slug>/SKILL.md` and
//!   `~/.codex/skills/<slug>/SKILL.md` (marked with [`MANAGED_SKILL_MARKER`] so
//!   user-authored skills are never overwritten or deleted).
//! - HTTP and stdio MCP server entries in `~/.claude.json` and
//!   `~/.codex/config.toml` (only inserting/removing entries matching our managed
//!   specs so custom user MCP servers with the same name are preserved).
//!
//! `$CLAUDE_CONFIG_DIR` and `$CODEX_HOME` move these files, as they move the CLIs.

#![cfg_attr(not(feature = "desktop"), allow(dead_code))]

use anyhow::Result;
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::path::Path;

use crate::agent_configs::{claude_json_to_edit, codex_servers_to_edit, edit_codex_servers, kept_own_server, write_back, Homes, Managed};

#[cfg(feature = "desktop")]
type CmdResult<T> = std::result::Result<T, String>;

const MANAGED_SKILL_MARKER: &str = "<!-- managed-by: terminalx-build-with-google -->";

struct BuildWithGoogleSkillSpec {
    plugin_name: &'static str,
    slug: &'static str,
    title: &'static str,
    description: &'static str,
    guidance: &'static str,
    mcp_server: Option<&'static str>,
    tools: &'static [&'static str],
}

enum McpTransport {
    Http {
        url: &'static str,
    },
    Stdio {
        command: &'static str,
        args: &'static [&'static str],
    },
}

struct BuildWithGoogleMcpSpec {
    plugin_name: &'static str,
    server_name: &'static str,
    transport: McpTransport,
}

const BUILD_WITH_GOOGLE_SKILLS: &[BuildWithGoogleSkillSpec] = &[
    // ── Gemini API (5 skills) ────────────────────────────────────────────────
    BuildWithGoogleSkillSpec {
        plugin_name: "gemini-api",
        slug: "gemini-api-dev",
        title: "Gemini API Development",
        description: "Write code calling the Gemini API (Interactions API, Decisions API, multimodal, TTS, music, image/video, structured output, function calling) using the official google-genai and @google/genai SDKs.",
        guidance: "Use the current official `google-genai` (Python) or `@google/genai` (JavaScript/TypeScript) SDK with the Interactions API (`client.interactions.create`) and calibrated Decisions API (`gemini-decision-1`). Always verify current model identifiers and parameters against `gemini-api-docs` before writing code, and never generate legacy `google-generativeai` SDK usage.",
        mcp_server: Some("gemini-api-docs"),
        tools: &["gemini_search_docs", "gemini_get_doc"],
    },
    BuildWithGoogleSkillSpec {
        plugin_name: "gemini-api",
        slug: "gemini-live-api-dev",
        title: "Gemini Live API Development",
        description: "Build real-time bidirectional voice and video streaming apps with the Gemini Live API over WebSockets.",
        guidance: "Use the Gemini Live API via `google-genai` or `@google/genai` for low-latency bidirectional audio/video streaming, voice activity detection (VAD), extended thinking, non-blocking asynchronous tool calls, ephemeral tokens, live transcription, and translation. Verify live session configuration with `gemini-api-docs`.",
        mcp_server: Some("gemini-api-docs"),
        tools: &["gemini_search_docs", "gemini_get_doc"],
    },
    BuildWithGoogleSkillSpec {
        plugin_name: "gemini-api",
        slug: "gemini-omni-flash-api",
        title: "Gemini Omni Flash Video API",
        description: "Generate and edit videos with Gemini Omni Flash (text-to-video, image/video-referenced generation, transitions, extensions).",
        guidance: "Use Gemini Omni Flash via the official `google-genai` SDK for text-to-video, first-and-last-frame transitions, reference-guided generation, and video extensions. Pre-process long or high-resolution source videos with `ffmpeg` when needed and consult `gemini-api-docs` for current model parameters.",
        mcp_server: Some("gemini-api-docs"),
        tools: &["gemini_search_docs", "gemini_get_doc"],
    },
    BuildWithGoogleSkillSpec {
        plugin_name: "gemini-api",
        slug: "genie-4-live-world",
        title: "Genie 4 Live Interactive Worlds",
        description: "Build real-time interactive 3D/video world generation and simulation apps with Genie 4 (`models/genie-4`) over `interactions.connect()`.",
        guidance: "Use `models/genie-4` over the Live Interactions API (`interactions.connect()` via WebRTC or WebSocket) with ephemeral auth tokens (`interactions.auth_tokens` / `interactions.authTokens`), `world_setup`, keyboard `user_action` controls, and mid-session prompt steering. Confirm exact schema details via `gemini-api-docs`.",
        mcp_server: Some("gemini-api-docs"),
        tools: &["gemini_search_docs", "gemini_get_doc"],
    },
    BuildWithGoogleSkillSpec {
        plugin_name: "gemini-api",
        slug: "gemini-api-cli",
        title: "Gemini API CLI",
        description: "Call the Gemini API from the shell with `gemini-api` for media generation, local file and YouTube analysis, transcription, and Deep Research.",
        guidance: "Use the `gemini-api` CLI (requiring `GEMINI_API_KEY`) for shell-driven media generation (images, TTS, music, video), local file and YouTube analysis, SRT/text transcription, and Deep Research workflows. Check `gemini-api --help` and `gemini-api-docs` for current flags.",
        mcp_server: Some("gemini-api-docs"),
        tools: &["gemini_search_docs", "gemini_get_doc"],
    },
    // ── Chrome DevTools (7 skills) ───────────────────────────────────────────
    BuildWithGoogleSkillSpec {
        plugin_name: "chrome-devtools",
        slug: "a11y-debugging",
        title: "Accessibility (a11y) Debugging",
        description: "Uses Chrome DevTools MCP for accessibility (a11y) debugging and auditing based on web.dev guidelines.",
        guidance: "Inspect live pages in Chrome DevTools to verify semantic landmarks, heading hierarchy, ARIA attributes, keyboard focus visibility, and WCAG AA contrast ratios.",
        mcp_server: None,
        tools: &[],
    },
    BuildWithGoogleSkillSpec {
        plugin_name: "chrome-devtools",
        slug: "chrome-devtools",
        title: "Chrome DevTools Automation & Debugging",
        description: "Uses Chrome DevTools via MCP for efficient debugging, troubleshooting and browser automation.",
        guidance: "Use Chrome DevTools and Puppeteer workflows to navigate live pages, inspect accessibility trees, trace performance, examine network requests, and capture console errors.",
        mcp_server: None,
        tools: &[],
    },
    BuildWithGoogleSkillSpec {
        plugin_name: "chrome-devtools",
        slug: "cookie-debugging",
        title: "Cookie & Session Auth Debugging",
        description: "Uses Chrome DevTools MCP for inspecting, debugging, and testing cookies, session state, authentication, and consent.",
        guidance: "Inspect request/response headers and console warnings in Chrome DevTools to diagnose cookie scoping (`SameSite`, `Secure`, `HttpOnly`, `Partitioned`), CORS credentials, and session expiration.",
        mcp_server: None,
        tools: &[],
    },
    BuildWithGoogleSkillSpec {
        plugin_name: "chrome-devtools",
        slug: "debug-optimize-lcp",
        title: "Debug & Optimize Largest Contentful Paint (LCP)",
        description: "Guides debugging and optimizing Largest Contentful Paint (LCP) using Chrome DevTools MCP tools.",
        guidance: "Record a Chrome DevTools performance trace and inspect asset waterfalls to break down TTFB, resource load delay, load duration, and render delay for the LCP element.",
        mcp_server: None,
        tools: &[],
    },
    BuildWithGoogleSkillSpec {
        plugin_name: "chrome-devtools",
        slug: "inspect-in-devtools",
        title: "Inspect in Chrome DevTools",
        description: "Connect to the Chrome DevTools UI for interactive debugging, UI/UX review, Q&A, and visual inspection.",
        guidance: "Open and connect live pages in the Chrome DevTools UI for interactive DOM, CSS, layout, and visual inspection workflows.",
        mcp_server: None,
        tools: &[],
    },
    BuildWithGoogleSkillSpec {
        plugin_name: "chrome-devtools",
        slug: "memory-leak-debugging",
        title: "JavaScript Memory Leak Debugging",
        description: "Diagnoses and resolves memory leaks in JavaScript/Node.js applications.",
        guidance: "Capture and diff V8 heap snapshots in Chrome DevTools to isolate detached DOM trees, leaked event listeners, timers, and closure caches.",
        mcp_server: None,
        tools: &[],
    },
    BuildWithGoogleSkillSpec {
        plugin_name: "chrome-devtools",
        slug: "troubleshooting",
        title: "Chrome DevTools Troubleshooting",
        description: "Uses Chrome DevTools MCP and documentation to troubleshoot connection and target issues.",
        guidance: "Diagnose Chrome DevTools remote debugging port bindings, browser profile locks, target attachment failures, and browser launch flags.",
        mcp_server: None,
        tools: &[],
    },
    // ── Android CLI (3 skills) ───────────────────────────────────────────────
    BuildWithGoogleSkillSpec {
        plugin_name: "android-cli",
        slug: "android-cli",
        title: "Android CLI",
        description: "Provides instructions for installing and using the `android` CLI for project scaffolding, emulator management, builds, layout inspection, and docs search.",
        guidance: "Use the official `android` CLI (`android create`, `android run`, `android layout`, `android screen`, `android emulator`, `android sdk`, `android docs`, `android info`, `android init`, `android skills`, `android update`).",
        mcp_server: None,
        tools: &[],
    },
    BuildWithGoogleSkillSpec {
        plugin_name: "android-cli",
        slug: "android-device-hub",
        title: "Android Device Hub",
        description: "Instructions for working with the Android Device Hub sidecar to list, start, stop, create, and remove AVDs and mirror connected devices.",
        guidance: "Use `android emulator` and `android sidecar run` to manage Android Virtual Devices and control connected emulators or physical devices.",
        mcp_server: None,
        tools: &[],
    },
    BuildWithGoogleSkillSpec {
        plugin_name: "android-cli",
        slug: "compose-preview",
        title: "Android Compose Preview",
        description: "Instructions for the Android Compose Preview sidecar, which renders Jetpack Compose @Preview functions with `android preview`.",
        guidance: "Render and visually verify Jetpack Compose `@Preview` composables using `android preview`.",
        mcp_server: None,
        tools: &[],
    },
    // ── Firebase (13 skills) ─────────────────────────────────────────────────
    BuildWithGoogleSkillSpec {
        plugin_name: "firebase",
        slug: "extension-to-functions-codebase",
        title: "Extension to Cloud Functions Codebase",
        description: "Skill for converting an installed Firebase Extension (or extension source) into a standalone Cloud Functions codebase.",
        guidance: "Convert a Firebase Extension into an editable, maintainable Cloud Functions codebase while preserving trigger bindings and environment parameters.",
        mcp_server: None,
        tools: &[],
    },
    BuildWithGoogleSkillSpec {
        plugin_name: "firebase",
        slug: "firebase-ai-logic-basics",
        title: "Firebase AI Logic Basics",
        description: "Official skill for integrating Firebase AI Logic (Gemini API) into web and mobile applications.",
        guidance: "Integrate Firebase AI Logic SDKs with App Check protection, streaming generation, multimodal inputs, and structured outputs.",
        mcp_server: None,
        tools: &[],
    },
    BuildWithGoogleSkillSpec {
        plugin_name: "firebase",
        slug: "firebase-app-hosting-basics",
        title: "Firebase App Hosting Basics",
        description: "Deploys and manages full-stack web applications (Next.js, Angular) with Server-Side Rendering on Firebase App Hosting.",
        guidance: "Configure `apphosting.yaml`, environment secrets, and GitHub rollouts for SSR web apps on Firebase App Hosting.",
        mcp_server: None,
        tools: &[],
    },
    BuildWithGoogleSkillSpec {
        plugin_name: "firebase",
        slug: "firebase-auth-basics",
        title: "Firebase Authentication Basics",
        description: "Guide for setting up and using Firebase Authentication with Google sign-in, email/password, and session verification.",
        guidance: "Configure Firebase Auth providers, client SDK sign-in flows, and server-side ID token verification.",
        mcp_server: None,
        tools: &[],
    },
    BuildWithGoogleSkillSpec {
        plugin_name: "firebase",
        slug: "firebase-basics",
        title: "Firebase CLI Basics",
        description: "Provides foundational Firebase CLI setup, installation, version checks (`firebase-tools@latest --version`), and project initialization.",
        guidance: "Verify `firebase-tools` installation, active project aliases in `.firebaserc`, `firebase.json` layout, and Emulator Suite configuration.",
        mcp_server: None,
        tools: &[],
    },
    BuildWithGoogleSkillSpec {
        plugin_name: "firebase",
        slug: "firebase-crashlytics",
        title: "Firebase Crashlytics",
        description: "Comprehensive guide for Firebase Crashlytics provisioning, dSYM/mapping uploads, and crash diagnostics.",
        guidance: "Set up Crashlytics SDKs, symbol uploads, custom keys, and non-fatal error logging across iOS, Android, and Flutter.",
        mcp_server: None,
        tools: &[],
    },
    BuildWithGoogleSkillSpec {
        plugin_name: "firebase",
        slug: "firebase-data-connect",
        title: "Firebase Data Connect",
        description: "Builds and deploys Firebase SQL Connect (Firebase Data Connect) backends with PostgreSQL schemas and typed GraphQL connectors.",
        guidance: "Author Data Connect schemas, queries, mutations, and `@auth` directives backed by Cloud SQL PostgreSQL.",
        mcp_server: None,
        tools: &[],
    },
    BuildWithGoogleSkillSpec {
        plugin_name: "firebase",
        slug: "firebase-firestore",
        title: "Firebase Cloud Firestore",
        description: "Sets up, manages, queries, and configures Cloud Firestore databases, composite indexes, and offline persistence.",
        guidance: "Design Firestore collections, composite indexes (`firestore.indexes.json`), batched writes/transactions, and typed converters.",
        mcp_server: None,
        tools: &[],
    },
    BuildWithGoogleSkillSpec {
        plugin_name: "firebase",
        slug: "firebase-hosting-basics",
        title: "Firebase Hosting Basics",
        description: "Deploys and configures classic Firebase Hosting for static websites and single-page apps (SPAs).",
        guidance: "Configure `firebase.json` hosting rewrites, cache headers, preview channels, and clean SPA routing.",
        mcp_server: None,
        tools: &[],
    },
    BuildWithGoogleSkillSpec {
        plugin_name: "firebase",
        slug: "firebase-remote-config-basics",
        title: "Firebase Remote Config Basics",
        description: "Manages Firebase Remote Config templates, feature flags, targeting conditions, and client SDK fetch intervals.",
        guidance: "Define typed Remote Config defaults, staged rollouts, and safe fetch-and-activate lifecycles.",
        mcp_server: None,
        tools: &[],
    },
    BuildWithGoogleSkillSpec {
        plugin_name: "firebase",
        slug: "firebase-security-rules-auditor",
        title: "Firebase Security Rules Auditor",
        description: "Audits Firebase (Firestore, Cloud Storage) security rules for vulnerabilities, data exposure, and privilege escalation.",
        guidance: "Audit every `match` block for unauthenticated access, missing ownership checks, unchecked field writes, and missing schema validation.",
        mcp_server: None,
        tools: &[],
    },
    BuildWithGoogleSkillSpec {
        plugin_name: "firebase",
        slug: "firestore-rules-creation",
        title: "Firestore Security Rules Creation",
        description: "Designs, authors, refactors, and hardens production-grade Cloud Firestore Security Rules (`firestore.rules`).",
        guidance: "Write least-privilege `firestore.rules` with helper functions, field-level validation, and Emulator unit tests.",
        mcp_server: None,
        tools: &[],
    },
    BuildWithGoogleSkillSpec {
        plugin_name: "firebase",
        slug: "xcode-project-setup",
        title: "Xcode Project Setup for Firebase",
        description: "Safely modifies Xcode projects (`.pbxproj`) to add Swift Packages and link Firebase files.",
        guidance: "Add Firebase Swift Package Manager dependencies and `GoogleService-Info.plist` safely without corrupting `.pbxproj` structure.",
        mcp_server: None,
        tools: &[],
    },
    // ── Robotics (19 official skills) ────────────────────────────────────────
    BuildWithGoogleSkillSpec {
        plugin_name: "robotics",
        slug: "blender-creation",
        title: "Blender MuJoCo Asset Creation",
        description: "Creates physically calibrated, articulated, PBR-textured 3D MuJoCo assets (MJCF model.xml, .mjz, mjSpec) using headless Blender and convex collision synthesis.",
        guidance: "Create articulated, PBR-textured MuJoCo assets in headless Blender with convex collision synthesis, physical mass-inertia calibration, 10-scenario auditing, and MuJoCo Studio preview.",
        mcp_server: None,
        tools: &[],
    },
    BuildWithGoogleSkillSpec {
        plugin_name: "robotics",
        slug: "fr3-duo-control",
        title: "Franka Research 3 Duo Control",
        description: "Brings up, homes, and controls a dual-arm Franka Research 3 (FR3 Duo) cell with Robotiq 2F-85 grippers, ZED Mini, and RealSense D405 cameras via pylibfranka or MuJoCo sim.",
        guidance: "Operate and program dual-arm FR3 Duo hardware or canonical MuJoCo MjSpec simulations under strict physical safety and joint-limit checks.",
        mcp_server: None,
        tools: &[],
    },
    BuildWithGoogleSkillSpec {
        plugin_name: "robotics",
        slug: "i2rt-yam-bringup",
        title: "I2RT YAM Arm Bring-up",
        description: "Installs the I2RT YAM SDK, configures Linux socketcan or macOS gs_usb CAN bringup for I2RT YAM arms, and runs a safe wave smoke test.",
        guidance: "Verify i2rt SDK installation, CAN bus connectivity, joint limits, and low-speed wave smoke test before running manipulation tasks on I2RT YAM hardware.",
        mcp_server: None,
        tools: &[],
    },
    BuildWithGoogleSkillSpec {
        plugin_name: "robotics",
        slug: "i2rt-yam-ik",
        title: "I2RT YAM Inverse Kinematics",
        description: "Solves 6-DOF inverse kinematics for the I2RT YAM and YAM Pro robot arm using Mink + DAQP on combined YAM + gripper MJCF.",
        guidance: "Solve 6-DOF IK using combined arm-and-gripper MJCF (never bare arm XML without grasp_site) with Mink + DAQP and verify wrist camera extrinsics.",
        mcp_server: None,
        tools: &[],
    },
    BuildWithGoogleSkillSpec {
        plugin_name: "robotics",
        slug: "iteration",
        title: "Staged Robotics Iteration",
        description: "Staged execution and video-based debugging workflow for physical or MuJoCo simulated robots with rollout review and post-settle verification.",
        guidance: "Split manipulation tasks into testable stages, inspect rollout videos after each stage, and verify physical completion after object release and settle.",
        mcp_server: None,
        tools: &[],
    },
    BuildWithGoogleSkillSpec {
        plugin_name: "robotics",
        slug: "motion-planning",
        title: "Collision-Free Motion Planning",
        description: "Plans collision-free 6-DoF grasped-object paths, coupled robot arm+object joint trajectories, and Cartesian contact strokes for manipulation arms.",
        guidance: "Plan collision-free joint trajectories around tabletop obstacles, containers, doors, and apertures with clearance diagnostics and camera overlay verification.",
        mcp_server: None,
        tools: &[],
    },
    BuildWithGoogleSkillSpec {
        plugin_name: "robotics",
        slug: "mujoco-accelerated",
        title: "MuJoCo Accelerated (MJX & MJWarp)",
        description: "MuJoCo GPU and TPU batch simulation with MJX (`mujoco.mjx` in JAX) and MJWarp (`mujoco_warp` in Warp).",
        guidance: "Accelerate batched MuJoCo physics rollouts on GPU/TPU with MJX or MJWarp and verify numerical parity against CPU MuJoCo.",
        mcp_server: None,
        tools: &[],
    },
    BuildWithGoogleSkillSpec {
        plugin_name: "robotics",
        slug: "mujoco-audit",
        title: "MuJoCo Asset Physics Audit",
        description: "Audits, validates, and remediates MuJoCo 3D assets (MJCF model.xml, .mjz, mjSpec) with static/PBR/mesh hygiene checks and the 10-scenario physical test suite.",
        guidance: "Run static mesh/PBR hygiene checks and the 10-scenario physical stability suite to catch bad inertias, penetration, joint instability, or contact defects.",
        mcp_server: None,
        tools: &[],
    },
    BuildWithGoogleSkillSpec {
        plugin_name: "robotics",
        slug: "mujoco-gui",
        title: "MuJoCo Studio & Viewer GUI",
        description: "Dear ImGui and ImPlot user interface design for MuJoCo Studio and MuJoCo viewer plugins (C++ ux/ components).",
        guidance: "Design clean Dear ImGui / ImPlot inspector panels, telemetry plots, and viewer controls for MuJoCo Studio plugins.",
        mcp_server: None,
        tools: &[],
    },
    BuildWithGoogleSkillSpec {
        plugin_name: "robotics",
        slug: "mujoco-parity",
        title: "MuJoCo Cross-Engine Physics Parity",
        description: "Cross-engine physics parity comparison between MuJoCo (CPU, float64) and accelerated backends (MJWarp, MJX).",
        guidance: "Compare state trajectories, contact forces, and solver residuals between CPU float64 MuJoCo and GPU/TPU MJWarp or MJX.",
        mcp_server: None,
        tools: &[],
    },
    BuildWithGoogleSkillSpec {
        plugin_name: "robotics",
        slug: "mujoco-playground",
        title: "MuJoCo Playground Sim-to-Real",
        description: "Runs and zero-shot transfers robot controllers across MuJoCo Playground sim and physical SO-101 or I2RT YAM DeviceLayers via PlaygroundSim2Real.",
        guidance: "Compose MuJoCo Playground simulation scenes and zero-shot DeviceLayer controllers combining perception, IK, motion planning, and visual servoing.",
        mcp_server: None,
        tools: &[],
    },
    BuildWithGoogleSkillSpec {
        plugin_name: "robotics",
        slug: "mujoco-playground-rl",
        title: "MuJoCo Playground RL Training",
        description: "Authors, audits, trains, monitors in TensorBoard, and deploys GPU-accelerated locomotion, dexterous, and vision RL tasks on MuJoCo Playground and Menagerie robots.",
        guidance: "Build GPU-accelerated RL environments with visual domain randomization, monitor RSL-RL TensorBoard metrics, and validate trained checkpoints in simulation before deployment.",
        mcp_server: None,
        tools: &[],
    },
    BuildWithGoogleSkillSpec {
        plugin_name: "robotics",
        slug: "mujoco-python",
        title: "MuJoCo Python Bindings",
        description: "MuJoCo Python (`import mujoco`) simulation lifecycle (`MjSpec`, `MjModel`, `MjData`) and stepping (`mj_step`, `mj_forward`).",
        guidance: "Use modern `mujoco` Python bindings cleanly for model compilation, deterministic stepping, sensors, actuators, and state resets.",
        mcp_server: None,
        tools: &[],
    },
    BuildWithGoogleSkillSpec {
        plugin_name: "robotics",
        slug: "mujoco-rendering",
        title: "MuJoCo Offscreen Rendering",
        description: "MuJoCo offscreen image rendering using `mujoco.Renderer` in Python and the MuJoCo C/C++ rendering API.",
        guidance: "Configure `mujoco.Renderer` camera views, RGB/depth/segmentation buffers, and headless EGL/OSMesa backends.",
        mcp_server: None,
        tools: &[],
    },
    BuildWithGoogleSkillSpec {
        plugin_name: "robotics",
        slug: "mujoco-showcase-shot",
        title: "MuJoCo Showcase Turntable Render",
        description: "Renders a studio-lit 360-degree turntable showcase video (.mp4) and keyframe sheet for a MuJoCo asset using MuJoCo's Filament PBR renderer.",
        guidance: "Render a 360-degree studio-lit turntable video sweeping articulated joints and pulsing collision geoms with HUD diagnostics for visual inspection.",
        mcp_server: None,
        tools: &[],
    },
    BuildWithGoogleSkillSpec {
        plugin_name: "robotics",
        slug: "mujoco-spec-editing",
        title: "MuJoCo MjSpec Procedural Editing",
        description: "MuJoCo procedural model authoring, editing, and tuning with MjSpec (`mujoco.MjSpec` in Python and C++).",
        guidance: "Compose, attach, and modify MJCF scenes programmatically via `mujoco.MjSpec` before compiling to `MjModel`.",
        mcp_server: None,
        tools: &[],
    },
    BuildWithGoogleSkillSpec {
        plugin_name: "robotics",
        slug: "mujoco-studio",
        title: "MuJoCo Studio Viewers & Plugins",
        description: "Builds and launches interactive MuJoCo Studio viewers and plugins in Python and C++, covering decoupled simulation loops.",
        guidance: "Structure decoupled MuJoCo Studio simulation and viewer plugins for responsive interactive debugging.",
        mcp_server: None,
        tools: &[],
    },
    BuildWithGoogleSkillSpec {
        plugin_name: "robotics",
        slug: "mujoco-studio-sidecar",
        title: "MuJoCo Studio Web Sidecar",
        description: "Runs the MuJoCo Studio Web sidecar (studiod daemon) to stream a live, hot-reloading 3D MuJoCo simulation and inspect captured SimHistory frames.",
        guidance: "Launch studiod, scaffold a Studio workspace (scene.xml, sim_plugin.py, viewer_plugin.py), check /_studio/status, and inspect SimHistory frames during iteration.",
        mcp_server: None,
        tools: &[],
    },
    BuildWithGoogleSkillSpec {
        plugin_name: "robotics",
        slug: "pick-and-place",
        title: "Robotic Pick-and-Place",
        description: "Cross-embodiment robotic pick-and-place guide and gripper/wrist helpers for grasping, moving, rotating, stacking, binning, or placing objects.",
        guidance: "Author reliable cross-embodiment pick, lift, transport, and place primitives with pre-grasp approach clearance, grasp verification, and safe retreat.",
        mcp_server: None,
        tools: &[],
    },
    BuildWithGoogleSkillSpec {
        plugin_name: "robotics",
        slug: "rgb-object-localization",
        title: "RGB-Only 3D Object Localization",
        description: "Localizes metric 3D object coordinates and principal orientation axes of manipulation targets from RGB-only workspace cameras.",
        guidance: "Estimate metric 3D target coordinates and principal grasp axes from RGB-only cameras via spatial reasoning, table-plane projection, or two-view stereo triangulation.",
        mcp_server: None,
        tools: &[],
    },
    BuildWithGoogleSkillSpec {
        plugin_name: "robotics",
        slug: "share-example",
        title: "Share Robotics Example",
        description: "Packages a real-robot or simulation demo (compact transcript, final files, videos under 10 MB) into a scrubbed bundle for GitHub Discussions.",
        guidance: "Scrub sensitive paths or credentials, compress demo videos under 10 MB, and package reproducible files for GitHub Discussions Show and Tell.",
        mcp_server: None,
        tools: &[],
    },
    BuildWithGoogleSkillSpec {
        plugin_name: "robotics",
        slug: "sim2real-gauntlet",
        title: "Sim-to-Real Gauntlet Verification",
        description: "Verifies a robot manipulation controller in MuJoCo simulation (robosim_gauntlet) across perturbation tiers T0–T4 with .mcap logging and paired CRN.",
        guidance: "Evaluate controllers across perturbation tiers T0–T4 with physical safety grading, .mcap trajectory logs, and paired Common Random Numbers before hardware runs.",
        mcp_server: None,
        tools: &[],
    },
    BuildWithGoogleSkillSpec {
        plugin_name: "robotics",
        slug: "sim2real-iteration",
        title: "Sim-to-Real Controller Iteration",
        description: "Guides disciplined MuJoCo sim-to-real controller iteration using robosim_gauntlet, preflight scene/goal audits, deterministic episode forking, and critic reviews.",
        guidance: "Iterate on manipulation controllers by auditing goal predicates, forking failed episodes deterministically, comparing paired CRN metrics, and resolving contact/safety defects.",
        mcp_server: None,
        tools: &[],
    },
    BuildWithGoogleSkillSpec {
        plugin_name: "robotics",
        slug: "so101-bringup",
        title: "SO-101 6-DOF Arm Bring-up",
        description: "Guides physical SO-101 6-DOF robot arm bring-up: LeRobot environment check, STS3215 joint calibration, camera discovery, and Hello World wave smoke test.",
        guidance: "Follow staged SO-101 bring-up: verify LeRobot/Feetech SDK, discover serial port and calibrate STS3215 joint ranges, verify cameras, and run a low-speed wave smoke test.",
        mcp_server: None,
        tools: &[],
    },
    BuildWithGoogleSkillSpec {
        plugin_name: "robotics",
        slug: "visual-servoing",
        title: "Eye-in-Hand Visual Servoing",
        description: "Aligns an eye-in-hand physical or simulated robot arm end-effector and grasp orientation to sub-millimeter precision using robot IBVS.",
        guidance: "Run closed-loop eye-in-hand IBVS (analytical hover-plane ray alignment or feature-matching IBVS) with conservative step clamping before descending to grasp.",
        mcp_server: None,
        tools: &[],
    },
    BuildWithGoogleSkillSpec {
        plugin_name: "robotics",
        slug: "workspace-calibration",
        title: "Robot Workspace Calibration",
        description: "Lazy cross-session robot workspace calibration (.robot_calibration.json) with surface-height probing, wrist hand-eye checks, local Jacobians, and camera staleness checks.",
        guidance: "Load or refresh .robot_calibration.json with surface-height probing, hand-eye extrinsics checks, and camera staleness guards prior to manipulation.",
        mcp_server: None,
        tools: &[],
    },
    // ── Google Antigravity SDK ───────────────────────────────────────────────
    BuildWithGoogleSkillSpec {
        plugin_name: "google-antigravity-sdk",
        slug: "google-antigravity-sdk",
        title: "Google Antigravity Python SDK",
        description: "Design, implement, and debug autonomous AI agents and multi-agent systems using the Google Antigravity Python SDK.",
        guidance: "Use idiomatic Google Antigravity Python SDK patterns for agent creation, typed tool declarations, structured output schemas, streaming event callbacks, subagent orchestration, and deterministic unit tests.",
        mcp_server: None,
        tools: &[],
    },
    // ── Google Developer Knowledge ───────────────────────────────────────────
    BuildWithGoogleSkillSpec {
        plugin_name: "google-developer-knowledge",
        slug: "retrieving-developer-knowledge",
        title: "Google Developer Knowledge",
        description: "Structured workflows and domain filter guidance for querying official Google developer documentation across Cloud, Gemini, Android, Firebase, Flutter, and Web.",
        guidance: "Use the `knowledge` MCP server (`answer_query`, `search_documents`, `get_documents`) scoped to the right Google product domains to retrieve authoritative documentation.",
        mcp_server: Some("knowledge"),
        tools: &["answer_query", "search_documents", "get_documents"],
    },
    // ── Modern Web Guidance (2 skills) ───────────────────────────────────────
    BuildWithGoogleSkillSpec {
        plugin_name: "modern-web-guidance",
        slug: "chrome-extensions",
        title: "Chrome Extensions (Manifest V3)",
        description: "Build and publish Chrome Extensions using Manifest V3 best practices.",
        guidance: "Use Manifest V3 service workers, declarativeNetRequest, least-privilege permissions, and Chrome Web Store guidelines when building extensions.",
        mcp_server: None,
        tools: &[],
    },
    BuildWithGoogleSkillSpec {
        plugin_name: "modern-web-guidance",
        slug: "modern-web-guidance",
        title: "Modern Web Guidance",
        description: "Search tool for modern web development best practices using the offline modern-web-guidance CLI.",
        guidance: "Run `npx modern-web-guidance@latest search \"<query>\"` and `retrieve <guide-id>` to apply authoritative Baseline web platform patterns, gotchas, and fallbacks.",
        mcp_server: None,
        tools: &[],
    },
    // ── Google Maps Platform ─────────────────────────────────────────────────
    BuildWithGoogleSkillSpec {
        plugin_name: "google-maps-platform",
        slug: "google-maps-platform",
        title: "Google Maps Platform",
        description: "A collection of skills for architecting and implementing production-ready code using Google Maps Platform APIs.",
        guidance: "Follow modern Google Maps Platform APIs: prefer Places API (New) with session tokens, Routes API over legacy Directions/Distance Matrix, `AdvancedMarkerElement` over deprecated `google.maps.Marker`, and enforce restricted API keys.",
        mcp_server: None,
        tools: &[],
    },
    // ── Dart & Flutter (key Dart/Flutter skills + dart-mcp-server) ───────────
    BuildWithGoogleSkillSpec {
        plugin_name: "dart-flutter",
        slug: "dart-run-static-analysis",
        title: "Dart Static Analysis",
        description: "Execute `dart analyze` to identify warnings and errors, and use `dart fix --apply` to remediate issues.",
        guidance: "Run `analyze_files` via `dart-mcp-server` or `dart analyze` and `dart fix --apply` before completing Dart/Flutter edits.",
        mcp_server: Some("dart-mcp-server"),
        tools: &["analyze_files", "hot_reload", "get_widget_tree", "run_tests"],
    },
    BuildWithGoogleSkillSpec {
        plugin_name: "dart-flutter",
        slug: "flutter-build-responsive-layout",
        title: "Flutter Responsive Layouts",
        description: "Use `LayoutBuilder`, `MediaQuery`, or `Expanded`/`Flexible` to build layouts adapting across mobile, tablet, and desktop.",
        guidance: "Use `LayoutBuilder`, adaptive navigation scaffolds, and `dart-mcp-server` widget tree inspection to verify responsive Flutter UIs.",
        mcp_server: Some("dart-mcp-server"),
        tools: &["analyze_files", "hot_reload", "get_widget_tree", "run_tests"],
    },
    BuildWithGoogleSkillSpec {
        plugin_name: "dart-flutter",
        slug: "flutter-add-widget-test",
        title: "Flutter Widget Tests",
        description: "Implement component-level tests using `WidgetTester` to verify UI rendering and user interactions.",
        guidance: "Write focused `testWidgets` suites using `WidgetTester` and execute them via `run_tests` on `dart-mcp-server`.",
        mcp_server: Some("dart-mcp-server"),
        tools: &["analyze_files", "hot_reload", "get_widget_tree", "run_tests"],
    },
    BuildWithGoogleSkillSpec {
        plugin_name: "dart-flutter",
        slug: "flutter-fix-layout-issues",
        title: "Flutter Layout Debugging",
        description: "Fixes Flutter layout errors (overflows, unbounded constraints) using Dart and Flutter MCP tools.",
        guidance: "Inspect live widget bounds via `get_widget_tree`, resolve `RenderFlex` overflows and unbounded constraints, and verify with `hot_reload`.",
        mcp_server: Some("dart-mcp-server"),
        tools: &["analyze_files", "hot_reload", "get_widget_tree", "run_tests"],
    },
    // ── Data Agent Kit (core data skills + GCP Data MCPs) ────────────────────
    BuildWithGoogleSkillSpec {
        plugin_name: "data-agent-kit",
        slug: "dak-setup",
        title: "Data Agent Kit Setup",
        description: "Configures Google Cloud Data Agent Kit by verifying `gcloud` and Application Default Credentials.",
        guidance: "Verify `gcloud auth login` and `gcloud auth application-default login` before running Google Cloud data engineering tools.",
        mcp_server: Some("dak-bigquery"),
        tools: &["bigquery_execute_sql"],
    },
    BuildWithGoogleSkillSpec {
        plugin_name: "data-agent-kit",
        slug: "gcp-data-pipelines",
        title: "Google Cloud Data Pipelines",
        description: "Primary entry point for building, managing, and orchestrating BigQuery, Dataform, dbt, Spark, and Dataflow pipelines on Google Cloud.",
        guidance: "Design least-privilege, cost-efficient Google Cloud data pipelines across BigQuery, dbt/Dataform, Spark, Airflow, and Dataflow.",
        mcp_server: Some("dak-bigquery"),
        tools: &["bigquery_execute_sql"],
    },
    BuildWithGoogleSkillSpec {
        plugin_name: "data-agent-kit",
        slug: "bigquery-optimization",
        title: "BigQuery Optimization",
        description: "Optimizes BigQuery schemas, partitioning, clustering, editions, and SQL query costs.",
        guidance: "Inspect query plans and bytes scanned, enforce partitioning/clustering filters, and prevent accidental full-table scans.",
        mcp_server: Some("dak-bigquery"),
        tools: &["bigquery_execute_sql"],
    },
    // ── Google Cloud Developer (5 skills) ────────────────────────────────────
    BuildWithGoogleSkillSpec {
        plugin_name: "google-cloud-developer",
        slug: "gcloud",
        title: "Google Cloud CLI Guardrails",
        description: "Safety-critical validation, best practices, and execution guardrails for `gcloud` CLI commands.",
        guidance: "Validate `gcloud` commands, project/region targeting, and least-privilege IAM roles before executing any mutating cloud command.",
        mcp_server: Some("developer-knowledge"),
        tools: &["answer_query", "search_documents", "get_documents"],
    },
    BuildWithGoogleSkillSpec {
        plugin_name: "google-cloud-developer",
        slug: "google-cloud-recipe-auth",
        title: "Google Cloud Auth & ADC",
        description: "Authentication workflows, credential selection, and service identity best practices on Google Cloud.",
        guidance: "Prefer Application Default Credentials (ADC) and service account impersonation over long-lived JSON key files.",
        mcp_server: Some("developer-knowledge"),
        tools: &["answer_query", "search_documents", "get_documents"],
    },
    BuildWithGoogleSkillSpec {
        plugin_name: "google-cloud-developer",
        slug: "google-cloud-recipe-onboarding",
        title: "Google Cloud Project Onboarding",
        description: "First-project onboarding, account setup, and billing configuration on Google Cloud.",
        guidance: "Guide safe initial project creation, billing linking, API enablement, and budget alerts using `gcloud`.",
        mcp_server: Some("developer-knowledge"),
        tools: &["answer_query", "search_documents", "get_documents"],
    },
    BuildWithGoogleSkillSpec {
        plugin_name: "google-cloud-developer",
        slug: "finding-google-skills",
        title: "Finding Google Agent Skills",
        description: "Discovery and on-demand installation of specialized skills from the Google Agent Skills repository.",
        guidance: "Discover product-specific Google Cloud skills (`gke-*`, `agent-platform-*`, `google-cloud-waf-*`) when deeper domain guidance is needed.",
        mcp_server: Some("developer-knowledge"),
        tools: &["answer_query", "search_documents", "get_documents"],
    },
    // ── Google Home Developer ────────────────────────────────────────────────
    BuildWithGoogleSkillSpec {
        plugin_name: "google-home-developer",
        slug: "google-home",
        title: "Google Home Developer",
        description: "Search official Google Home, Matter, and OpenThread docs and inspect Cloud-to-cloud integration diagnostics.",
        guidance: "Use `google-home-developer` MCP (`search_home_docs` and `query_home_diagnostics`) to verify Matter device traits, OpenThread commissioning requirements, and Cloud-to-cloud smart home fulfillment diagnostics.",
        mcp_server: Some("google-home-developer"),
        tools: &["search_home_docs", "query_home_diagnostics"],
    },
    // ── Elephant-Goldfish Model (4 skills) ───────────────────────────────────
    BuildWithGoogleSkillSpec {
        plugin_name: "elephant-goldfish-model",
        slug: "egm-brainstorm",
        title: "EGM Brainstorm",
        description: "Explore a feature idea with full repository context while fresh reviewers challenge assumptions and save `concepts_brief.md`.",
        guidance: "Gather repository context and requirements, challenge assumptions with fresh-eyes reviewers, and write the agreed direction to `concepts_brief.md`.",
        mcp_server: None,
        tools: &[],
    },
    BuildWithGoogleSkillSpec {
        plugin_name: "elephant-goldfish-model",
        slug: "egm-draft",
        title: "EGM Draft Specification",
        description: "Turn `concepts_brief.md` into `design_draft.md`, pausing after each section for architectural feedback.",
        guidance: "Draft a clear, structured software specification in `design_draft.md` grounded in `concepts_brief.md` and workspace constraints, pausing for feedback section by section.",
        mcp_server: None,
        tools: &[],
    },
    BuildWithGoogleSkillSpec {
        plugin_name: "elephant-goldfish-model",
        slug: "egm-review",
        title: "EGM Fresh-Eyes Review",
        description: "Review a draft specification with Goldfish reviewers that have no prior conversation context.",
        guidance: "Examine the target specification and referenced source files without earlier conversation context to surface unstated assumptions, jargon, edge cases, and blind spots.",
        mcp_server: None,
        tools: &[],
    },
    BuildWithGoogleSkillSpec {
        plugin_name: "elephant-goldfish-model",
        slug: "egm-review-loop",
        title: "EGM Review Loop",
        description: "Run configurable multi-reviewer passes and document standards on non-spec documents.",
        guidance: "Iterate on arbitrary documents with selected reviewer roles and explicit quality standards until critical issues are resolved.",
        mcp_server: None,
        tools: &[],
    },
];

const BUILD_WITH_GOOGLE_MCPS: &[BuildWithGoogleMcpSpec] = &[
    BuildWithGoogleMcpSpec {
        plugin_name: "gemini-api",
        server_name: "gemini-api-docs",
        transport: McpTransport::Http {
            url: "https://gemini-api-docs-mcp.dev",
        },
    },
    BuildWithGoogleMcpSpec {
        plugin_name: "google-developer-knowledge",
        server_name: "knowledge",
        transport: McpTransport::Http {
            url: "https://developerknowledge.googleapis.com/mcp",
        },
    },
    BuildWithGoogleMcpSpec {
        plugin_name: "dart-flutter",
        server_name: "dart-mcp-server",
        transport: McpTransport::Stdio {
            command: "dart",
            args: &["mcp-server"],
        },
    },
    BuildWithGoogleMcpSpec {
        plugin_name: "data-agent-kit",
        server_name: "dak-bigquery",
        transport: McpTransport::Http {
            url: "https://bigquery.googleapis.com/mcp",
        },
    },
    BuildWithGoogleMcpSpec {
        plugin_name: "google-cloud-developer",
        server_name: "developer-knowledge",
        transport: McpTransport::Http {
            url: "https://developerknowledge.googleapis.com/mcp",
        },
    },
    BuildWithGoogleMcpSpec {
        plugin_name: "google-health-developer",
        server_name: "HealthDevelopers",
        transport: McpTransport::Http {
            url: "https://healthdevelopers.googleapis.com/mcp",
        },
    },
    BuildWithGoogleMcpSpec {
        plugin_name: "google-home-developer",
        server_name: "google-home-developer",
        transport: McpTransport::Http {
            url: "https://home-developer.googleapis.com/mcp",
        },
    },
];

fn render_skill_markdown(spec: &BuildWithGoogleSkillSpec) -> String {
    let mut body = format!(
        "---\nname: {}\ndescription: {}\n---\n{}\n\n# {}\n\n{}\n",
        spec.slug, spec.description, MANAGED_SKILL_MARKER, spec.title, spec.guidance
    );
    if let Some(mcp_server) = spec.mcp_server {
        if !spec.tools.is_empty() {
            let tool_list = spec
                .tools
                .iter()
                .map(|tool| format!("- `{tool}`"))
                .collect::<Vec<_>>()
                .join("\n");
            body.push_str(&format!(
                "\n## Available MCP Tools (`{mcp_server}`)\n\n{tool_list}\n"
            ));
        }
    }
    body
}

fn is_managed_skill_file(path: &Path) -> bool {
    std::fs::read_to_string(path)
        .map(|text| text.contains(MANAGED_SKILL_MARKER))
        .unwrap_or(false)
}

fn sync_skill_root(skills_root: &Path, enabled: &HashSet<&str>) -> Result<()> {
    for spec in BUILD_WITH_GOOGLE_SKILLS {
        let dir = skills_root.join(spec.slug);
        let file = dir.join("SKILL.md");
        if enabled.contains(spec.plugin_name) {
            if file.exists() && !is_managed_skill_file(&file) {
                // Never overwrite a user's own unmanaged skill.
                continue;
            }
            std::fs::create_dir_all(&dir)?;
            let desired = render_skill_markdown(spec);
            if std::fs::read_to_string(&file).ok().as_deref() != Some(desired.as_str()) {
                std::fs::write(&file, desired)?;
            }
        } else if file.exists() && is_managed_skill_file(&file) {
            let _ = std::fs::remove_file(&file);
            let _ = std::fs::remove_dir(&dir);
        }
    }
    Ok(())
}

fn claude_entry_for(spec: &BuildWithGoogleMcpSpec) -> Value {
    match spec.transport {
        McpTransport::Http { url } => json!({
            "type": "http",
            "url": url,
        }),
        McpTransport::Stdio { command, args } => json!({
            "type": "stdio",
            "command": command,
            "args": args,
        }),
    }
}

fn matches_claude_managed_entry(existing: &Value, spec: &BuildWithGoogleMcpSpec) -> bool {
    match spec.transport {
        McpTransport::Http { url } => existing.get("url").and_then(Value::as_str) == Some(url),
        McpTransport::Stdio { command, args } => {
            let cmd_ok = existing.get("command").and_then(Value::as_str) == Some(command);
            let args_ok = existing
                .get("args")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.len() == args.len()
                        && arr
                            .iter()
                            .zip(args.iter())
                            .all(|(v, expected)| v.as_str() == Some(*expected))
                })
                .unwrap_or(false);
            cmd_ok && args_ok
        }
    }
}

fn sync_claude_mcp_entries(homes: &Homes, enabled: &HashSet<&str>) -> Result<Vec<String>> {
    let any_enabled = BUILD_WITH_GOOGLE_MCPS
        .iter()
        .any(|spec| enabled.contains(spec.plugin_name));

    let mut root: Map<String, Value> = match claude_json_to_edit(homes)? {
        Some(root) => root,
        None if !any_enabled => return Ok(Vec::new()),
        None => Map::new(),
    };

    let servers_val = root
        .entry("mcpServers".to_string())
        .or_insert_with(|| Value::Object(Map::new()));
    let Some(servers) = servers_val.as_object_mut() else {
        return Ok(Vec::new());
    };

    let mut kept = Vec::new();
    let mut changed = false;
    for spec in BUILD_WITH_GOOGLE_MCPS {
        let desired = claude_entry_for(spec);
        if enabled.contains(spec.plugin_name) {
            match servers.get(spec.server_name) {
                Some(existing) if !matches_claude_managed_entry(existing, spec) => {
                    // Never clobber a custom user-defined MCP server with the same name.
                    kept.push(kept_own_server(homes, &homes.claude_json, spec.server_name, "Claude Code"));
                    continue;
                }
                Some(existing) if existing == &desired => continue,
                _ => {
                    servers.insert(spec.server_name.to_string(), desired);
                    changed = true;
                }
            }
        } else if let Some(existing) = servers.get(spec.server_name) {
            if matches_claude_managed_entry(existing, spec) {
                servers.remove(spec.server_name);
                changed = true;
            }
        }
    }

    if changed {
        write_back(homes, &homes.claude_json, &serde_json::to_vec_pretty(&Value::Object(root))?)?;
    }
    Ok(kept)
}

fn codex_server_for(spec: &BuildWithGoogleMcpSpec) -> Managed {
    match spec.transport {
        McpTransport::Http { url } => Managed::Url { url: url.to_string(), bearer: None, headers: BTreeMap::new() },
        McpTransport::Stdio { command, args } => Managed::Command { command: command.to_string(), args: args.iter().map(|arg| arg.to_string()).collect(), env: BTreeMap::new(), passed: Vec::new() },
    }
}

fn matches_codex_managed_entry(existing: &toml::Value, spec: &BuildWithGoogleMcpSpec) -> bool {
    let Some(table) = existing.as_table() else {
        return false;
    };
    match spec.transport {
        McpTransport::Http { url } => table.get("url").and_then(toml::Value::as_str) == Some(url),
        McpTransport::Stdio { command, args } => {
            let cmd_ok = table.get("command").and_then(toml::Value::as_str) == Some(command);
            let args_ok = table
                .get("args")
                .and_then(toml::Value::as_array)
                .map(|arr| {
                    arr.len() == args.len()
                        && arr
                            .iter()
                            .zip(args.iter())
                            .all(|(v, expected)| v.as_str() == Some(*expected))
                })
                .unwrap_or(false);
            cmd_ok && args_ok
        }
    }
}

fn sync_codex_mcp_entries(homes: &Homes, enabled: &HashSet<&str>) -> Result<Vec<String>> {
    let servers = codex_servers_to_edit(homes)?;
    let mut kept = Vec::new();
    let mut add = Vec::new();
    let mut remove = BTreeSet::new();
    for spec in BUILD_WITH_GOOGLE_MCPS {
        let ours = servers.get(spec.server_name).map(|existing| matches_codex_managed_entry(existing, spec));
        match (enabled.contains(spec.plugin_name), ours) {
            (true, None) => add.push((spec.server_name.to_string(), codex_server_for(spec))),
            // Never clobber a custom user-defined MCP server with the same name.
            (true, Some(false)) => kept.push(kept_own_server(homes, &homes.codex_toml(), spec.server_name, "Codex")),
            (false, Some(true)) => {
                remove.insert(spec.server_name.to_string());
            }
            // Ours and there: whatever the person set on it stays.
            (true, Some(true)) | (false, _) => {}
        }
    }
    edit_codex_servers(homes, &add, &remove)?;
    Ok(kept)
}

/// Synchronize managed Build with Google `SKILL.md` files and HTTP/stdio MCP entries
/// for both Claude Code and Codex, in the folders `homes` names.
/// Returns what the person should know: a server of their own that was kept in place of the plugin's.
pub fn sync_runtime_in(homes: &Homes, enabled_plugins: &[String]) -> Result<Vec<String>> {
    let enabled: HashSet<&str> = enabled_plugins.iter().map(String::as_str).collect();
    // Both files are read before anything is written: one with a mistake in it stops here, with nothing half done.
    claude_json_to_edit(homes)?;
    codex_servers_to_edit(homes)?;
    sync_skill_root(&homes.claude_dir.join("skills"), &enabled)?;
    sync_skill_root(&homes.codex_dir.join("skills"), &enabled)?;
    let mut kept = sync_claude_mcp_entries(homes, &enabled)?;
    kept.extend(sync_codex_mcp_entries(homes, &enabled)?);
    Ok(kept)
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn build_with_google_sync_runtime(enabled_plugins: Vec<String>) -> CmdResult<Vec<String>> {
    tauri::async_runtime::spawn_blocking(move || -> Result<Vec<String>> {
        sync_runtime_in(&Homes::current()?, &enabled_plugins)
    })
    .await
    .map_err(|error| error.to_string())?
    .map_err(|error| error.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn syncs_build_with_google_skills_and_http_stdio_mcp_entries() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path();

        // Enable gemini-api (HTTP MCP + 5 skills), chrome-devtools (5 skills, no MCP),
        // dart-flutter (stdio MCP + 1 skill), robotics (2 skills), and google-home-developer (HTTP MCP + 1 skill).
        sync_runtime_in(
            &Homes::in_home(home),
            &[
                "gemini-api".into(),
                "chrome-devtools".into(),
                "dart-flutter".into(),
                "robotics".into(),
                "google-home-developer".into(),
            ],
        )
        .unwrap();

        // Verify all 31 skills were written for both Claude and Codex (5 gemini + 5 chrome + 1 flutter + 19 robotics + 1 home).
        for slug in [
            "gemini-api-dev",
            "gemini-live-api-dev",
            "gemini-omni-flash-api",
            "genie-4-live-world",
            "gemini-api-cli",
            "chrome-devtools",
            "a11y-debugging",
            "debug-optimize-lcp",
            "cookie-debugging",
            "memory-leak-debugging",
            "dart-run-static-analysis",
            "flutter-build-responsive-layout",
            "blender-creation",
            "motion-planning",
            "mujoco-playground",
            "rgb-object-localization",
            "sim2real-gauntlet",
            "so101-bringup",
            "visual-servoing",
            "google-home",
        ] {
            let claude_skill = home.join(".claude").join("skills").join(slug).join("SKILL.md");
            let codex_skill = home.join(".codex").join("skills").join(slug).join("SKILL.md");
            assert!(claude_skill.is_file(), "missing Claude skill {slug}");
            assert!(codex_skill.is_file(), "missing Codex skill {slug}");
            assert!(
                std::fs::read_to_string(&claude_skill)
                    .unwrap()
                    .contains(MANAGED_SKILL_MARKER),
                "missing managed marker in {slug}"
            );
        }

        // Verify Claude JSON contains HTTP (gemini-api-docs, google-home-developer) and stdio (dart) MCP entries,
        // and does NOT register chrome-devtools as MCP (skills-only).
        let claude_json: Value =
            serde_json::from_str(&std::fs::read_to_string(home.join(".claude.json")).unwrap())
                .unwrap();
        assert_eq!(
            claude_json["mcpServers"]["gemini-api-docs"],
            json!({ "type": "http", "url": "https://gemini-api-docs-mcp.dev" })
        );
        assert_eq!(
            claude_json["mcpServers"]["google-home-developer"],
            json!({ "type": "http", "url": "https://home-developer.googleapis.com/mcp" })
        );
        assert_eq!(
            claude_json["mcpServers"]["dart-mcp-server"],
            json!({ "type": "stdio", "command": "dart", "args": ["mcp-server"] })
        );
        assert!(claude_json["mcpServers"].get("chrome-devtools").is_none());
        assert!(claude_json["mcpServers"].get("firebase").is_none());

        // Verify Codex TOML contains HTTP and stdio MCP entries.
        let codex_toml: toml::Table = std::fs::read_to_string(home.join(".codex").join("config.toml"))
            .unwrap()
            .parse()
            .unwrap();
        assert_eq!(
            codex_toml["mcp_servers"]["gemini-api-docs"]["url"].as_str(),
            Some("https://gemini-api-docs-mcp.dev")
        );
        assert_eq!(
            codex_toml["mcp_servers"]["google-home-developer"]["url"].as_str(),
            Some("https://home-developer.googleapis.com/mcp")
        );
        assert_eq!(
            codex_toml["mcp_servers"]["dart-mcp-server"]["args"][0].as_str(),
            Some("mcp-server")
        );

        // Disabling all removes managed skills and managed MCP entries cleanly.
        sync_runtime_in(&Homes::in_home(home), &[]).unwrap();
        assert!(!home.join(".claude/skills/gemini-api-dev/SKILL.md").exists());
        assert!(!home.join(".codex/skills/chrome-devtools/SKILL.md").exists());
        assert!(!home.join(".claude/skills/mujoco-playground/SKILL.md").exists());
        let claude_after: Value =
            serde_json::from_str(&std::fs::read_to_string(home.join(".claude.json")).unwrap())
                .unwrap();
        assert!(claude_after["mcpServers"].get("gemini-api-docs").is_none());
        assert!(claude_after["mcpServers"].get("google-home-developer").is_none());
        assert!(claude_after["mcpServers"].get("dart-mcp-server").is_none());
    }

    #[test]
    fn preserves_user_authored_skills_and_custom_mcp_entries() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path();

        // Pre-populate an unmanaged user skill and a custom MCP server with the same name.
        let user_skill = home.join(".claude").join("skills").join("firebase-basics");
        std::fs::create_dir_all(&user_skill).unwrap();
        std::fs::write(user_skill.join("SKILL.md"), "# User Custom Firebase Skill").unwrap();

        std::fs::write(
            home.join(".claude.json"),
            serde_json::to_string_pretty(&json!({
                "mcpServers": {
                    "gemini-api-docs": { "type": "http", "url": "https://internal.corp/gemini-docs" }
                }
            }))
            .unwrap(),
        )
        .unwrap();

        // Enable then disable firebase, gemini-api, and google-developer-knowledge.
        sync_runtime_in(
            &Homes::in_home(home),
            &[
                "firebase".into(),
                "gemini-api".into(),
                "google-developer-knowledge".into(),
            ],
        )
        .unwrap();
        assert_eq!(
            std::fs::read_to_string(user_skill.join("SKILL.md")).unwrap(),
            "# User Custom Firebase Skill"
        );
        let claude_mid: Value =
            serde_json::from_str(&std::fs::read_to_string(home.join(".claude.json")).unwrap())
                .unwrap();
        assert_eq!(
            claude_mid["mcpServers"]["gemini-api-docs"]["url"],
            "https://internal.corp/gemini-docs"
        );
        assert!(claude_mid["mcpServers"].get("knowledge").is_some());

        sync_runtime_in(&Homes::in_home(home), &[]).unwrap();
        // User's skill and custom MCP server are still intact; only our managed knowledge MCP was removed.
        assert_eq!(
            std::fs::read_to_string(user_skill.join("SKILL.md")).unwrap(),
            "# User Custom Firebase Skill"
        );
        let claude_after: Value =
            serde_json::from_str(&std::fs::read_to_string(home.join(".claude.json")).unwrap())
                .unwrap();
        assert_eq!(
            claude_after["mcpServers"]["gemini-api-docs"]["url"],
            "https://internal.corp/gemini-docs"
        );
        assert!(claude_after["mcpServers"].get("knowledge").is_none());
    }

    #[test]
    fn writes_only_into_the_folders_that_are_set() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().join("home");
        let claude = dir.path().join("claude-work");
        let codex = dir.path().join("codex-work");
        std::fs::create_dir_all(&home).unwrap();
        let homes = Homes::at(home.clone(), Some(claude.clone()), Some(codex.clone()), dir.path().join("backups"));

        sync_runtime_in(&homes, &["gemini-api".to_string()]).unwrap();
        assert!(claude.join("skills/gemini-api-dev/SKILL.md").is_file());
        assert!(codex.join("skills/gemini-api-dev/SKILL.md").is_file());
        let json: Value = serde_json::from_str(&std::fs::read_to_string(claude.join(".claude.json")).unwrap()).unwrap();
        assert!(json["mcpServers"].get("gemini-api-docs").is_some());
        let config: toml::Table = std::fs::read_to_string(codex.join("config.toml")).unwrap().parse().unwrap();
        assert!(config["mcp_servers"].get("gemini-api-docs").is_some());

        sync_runtime_in(&homes, &[]).unwrap();
        assert!(!claude.join("skills/gemini-api-dev/SKILL.md").exists());
        assert!(!codex.join("skills/gemini-api-dev/SKILL.md").exists());
        let json: Value = serde_json::from_str(&std::fs::read_to_string(claude.join(".claude.json")).unwrap()).unwrap();
        assert!(json["mcpServers"].get("gemini-api-docs").is_none());
        assert_eq!(std::fs::read_dir(&home).unwrap().count(), 0, "the standard folders are left alone");
    }

    #[test]
    fn a_settings_file_with_a_mistake_stops_the_sync_and_keeps_every_byte() {
        let claude_broken = "{\"projects\": {\"mine\": 1},,}\n";
        let codex_broken = "model = \"mine\"\n[mcp_servers\nkey = \"secret-value\"\n";
        for (claude, codex, named) in [(claude_broken, "model = \"mine\"\n", ".claude.json"), ("{\"mine\": 1}\n", codex_broken, "config.toml")] {
            let dir = tempfile::tempdir().unwrap();
            let homes = Homes::in_home(dir.path());
            std::fs::create_dir_all(&homes.codex_dir).unwrap();
            std::fs::write(&homes.claude_json, claude).unwrap();
            std::fs::write(homes.codex_toml(), codex).unwrap();

            for plugins in [vec!["gemini-api".to_string()], Vec::new()] {
                let error = format!("{:#}", sync_runtime_in(&homes, &plugins).unwrap_err());
                assert!(error.contains(named) && error.contains("left as it is"), "{error}");
                assert!(!error.contains("secret-value"), "{error}");
            }
            assert_eq!(std::fs::read_to_string(&homes.claude_json).unwrap(), claude);
            assert_eq!(std::fs::read_to_string(homes.codex_toml()).unwrap(), codex);
            assert!(!homes.claude_dir.join("skills").exists(), "nothing is half done");
        }
    }

    #[test]
    fn empty_settings_files_count_as_new_ones() {
        let dir = tempfile::tempdir().unwrap();
        let homes = Homes::in_home(dir.path());
        std::fs::create_dir_all(&homes.codex_dir).unwrap();
        std::fs::write(&homes.claude_json, "\n").unwrap();
        std::fs::write(homes.codex_toml(), "").unwrap();
        sync_runtime_in(&homes, &["gemini-api".to_string()]).unwrap();
        assert!(std::fs::read_to_string(&homes.claude_json).unwrap().contains("mcpServers"));
        assert!(std::fs::read_to_string(homes.codex_toml()).unwrap().contains("mcp_servers"));
    }
    #[test]
    fn codex_settings_keep_their_order_and_comments() {
        let dir = tempfile::tempdir().unwrap();
        let homes = Homes::in_home(dir.path());
        std::fs::create_dir_all(&homes.codex_dir).unwrap();
        let mine = "# My settings\nmodel = \"mine\" # the good one\napproval_policy = \"on-request\"\n\n# Work\n[mcp_servers.zeta]\nurl = \"https://zeta.example/mcp\"\n\n# Home\n[mcp_servers.alpha]\ncommand = \"alpha\" # local\n\n[tui]\ntheme = \"night\"\n";
        std::fs::write(homes.codex_toml(), mine).unwrap();

        assert!(sync_runtime_in(&homes, &["gemini-api".to_string()]).unwrap().is_empty());
        let with = std::fs::read_to_string(homes.codex_toml()).unwrap();
        assert_eq!(codex_servers_to_edit(&homes).unwrap().len(), 3, "{with}");
        let mut lines = with.lines();
        for line in mine.lines().filter(|line| !line.is_empty()) {
            assert!(lines.any(|each| each == line), "{line} is missing or moved in:\n{with}");
        }

        sync_runtime_in(&homes, &[]).unwrap();
        assert_eq!(std::fs::read_to_string(homes.codex_toml()).unwrap(), mine);
    }

    #[test]
    fn a_persons_own_server_with_a_plugins_name_is_kept_and_they_are_told() {
        let dir = tempfile::tempdir().unwrap();
        let homes = Homes::in_home(dir.path());
        std::fs::create_dir_all(&homes.codex_dir).unwrap();
        let name = BUILD_WITH_GOOGLE_MCPS.iter().find(|spec| spec.plugin_name == "gemini-api").unwrap().server_name;
        let claude = format!("{{\"mcpServers\":{{\"{name}\":{{\"command\":\"mine\"}}}}}}");
        let codex = format!("[mcp_servers.{name}]\ncommand = \"mine\"\n");
        std::fs::write(&homes.claude_json, &claude).unwrap();
        std::fs::write(homes.codex_toml(), &codex).unwrap();

        let told = sync_runtime_in(&homes, &["gemini-api".to_string()]).unwrap();
        assert_eq!(told.len(), 2, "{told:?}");
        assert!(told.iter().all(|note| note.contains(name) && note.contains("yours was kept")), "{told:?}");
        assert!(sync_runtime_in(&homes, &[]).unwrap().is_empty());
        assert_eq!(std::fs::read_to_string(&homes.claude_json).unwrap(), claude);
        assert_eq!(std::fs::read_to_string(homes.codex_toml()).unwrap(), codex);
    }
}
