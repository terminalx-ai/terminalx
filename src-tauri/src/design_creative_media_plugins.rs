//! Local runtime sync for **Design, Creative & Media** marketplace plugins.
//!
//! When a user enables or disables any Design, Creative & Media plugin
//! (`canva`, `figma`, `invideo`, `kling-ai`, `mobbin`), this module:
//! 1. Writes managed `SKILL.md` files into `~/.claude/skills/<slug>/SKILL.md` and
//!    `~/.codex/skills/<slug>/SKILL.md` (marked with [`MANAGED_SKILL_MARKER`] so
//!    user-authored skills are never overwritten or deleted).
//! 2. Registers or removes matching managed remote HTTP MCP entries in
//!    `~/.claude.json` (`mcpServers`) and `~/.codex/config.toml` (`mcp_servers`)
//!    without clobbering any custom user-defined MCP server of the same name.
//!
//! `$CLAUDE_CONFIG_DIR` and `$CODEX_HOME` move these files, as they move the CLIs.

use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::path::Path;

use anyhow::Result;
use serde_json::{Map, Value, json};

use crate::agent_configs::{claude_json_to_edit, codex_servers_to_edit, edit_codex_servers, kept_own_server, write_back, Homes, Managed};

#[cfg(feature = "desktop")]
type CmdResult<T> = std::result::Result<T, String>;

const MANAGED_SKILL_MARKER: &str = "<!-- managed-by: terminalx-design-creative-media -->";

struct DesignMediaSkillSpec {
    plugin_name: &'static str,
    slug: &'static str,
    title: &'static str,
    description: &'static str,
    guidance: &'static str,
    mcp_server: Option<&'static str>,
    tools: &'static [&'static str],
}

struct DesignMediaMcpSpec {
    plugin_name: &'static str,
    server_name: &'static str,
    url: &'static str,
}

const CANVA_TOOLS: &[&str] = &["search_designs", "create_design", "export_design"];
const FIGMA_TOOLS: &[&str] = &[
    "get_design_context",
    "get_variable_defs",
    "get_code_connect_map",
    "get_screenshot",
];
const INVIDEO_TOOLS: &[&str] = &["generate_video", "get_video_status"];
const KLING_TOOLS: &[&str] = &[
    "list_models_and_credits",
    "generate_image",
    "generate_video",
    "get_task_status",
];
const MOBBIN_TOOLS: &[&str] = &["search_screens", "get_flow"];

const DESIGN_MEDIA_SKILLS: &[DesignMediaSkillSpec] = &[
    // ── Canva (15 skills) ────────────────────────────────────────────────────
    DesignMediaSkillSpec {
        plugin_name: "canva",
        slug: "canva-agent-guide",
        title: "Canva Agent Guide",
        description: "Start here for any Canva task. Explains how to discover the Canva MCP tools and skills available in the current session.",
        guidance: "Discover available `canva` MCP tools and select the most specific Canva skill for the requested design, edit, brand check, or export task.",
        mcp_server: Some("canva"),
        tools: CANVA_TOOLS,
    },
    DesignMediaSkillSpec {
        plugin_name: "canva",
        slug: "canva-autofill",
        title: "Canva Autofill",
        description: "Populate Canva Brand Templates or existing Canva designs with structured data through the Canva MCP autofill workflow.",
        guidance: "Inspect template fields via the `canva` MCP server and populate structured copy and media values cleanly without breaking layout hierarchy.",
        mcp_server: Some("canva"),
        tools: CANVA_TOOLS,
    },
    DesignMediaSkillSpec {
        plugin_name: "canva",
        slug: "canva-brand-check",
        title: "Canva Brand Check",
        description: "Check a Canva design against a brand kit and report off-palette colors, non-brand fonts, and styling drift.",
        guidance: "Compare a Canva design's colors, typography, logos, and spacing against the user's saved Brand Kit and return concrete remediation steps.",
        mcp_server: Some("canva"),
        tools: CANVA_TOOLS,
    },
    DesignMediaSkillSpec {
        plugin_name: "canva",
        slug: "canva-bulk-create",
        title: "Canva Bulk Create",
        description: "Bulk-create Canva designs from tabular data using a brand template with autofill fields, producing one design per row.",
        guidance: "Validate CSV or tabular columns against brand template autofill keys and batch-generate consistent Canva designs per row.",
        mcp_server: Some("canva"),
        tools: CANVA_TOOLS,
    },
    DesignMediaSkillSpec {
        plugin_name: "canva",
        slug: "canva-cli",
        title: "Canva CLI",
        description: "Use the Canva CLI (`canva api`) for Canva REST API workflows with local files, scripts, and coding agents.",
        guidance: "Use `canva api` commands for scriptable uploads, exports, and batch operations against the Canva Connect REST API.",
        mcp_server: Some("canva"),
        tools: CANVA_TOOLS,
    },
    DesignMediaSkillSpec {
        plugin_name: "canva",
        slug: "canva-create-flyer",
        title: "Canva Create Flyer",
        description: "Create a new single-page flyer in Canva from a brief.",
        guidance: "Confirm key facts, paper size, and visual hierarchy before creating an editable single-page flyer via `canva` MCP.",
        mcp_server: Some("canva"),
        tools: CANVA_TOOLS,
    },
    DesignMediaSkillSpec {
        plugin_name: "canva",
        slug: "canva-design-feedback",
        title: "Canva Design Feedback",
        description: "Read a Canva design and return structured, actionable design feedback — visual hierarchy, copy, spacing, and contrast.",
        guidance: "Inspect every page of the Canva design and provide prioritized critiques covering typography, contrast, alignment, and message clarity.",
        mcp_server: Some("canva"),
        tools: CANVA_TOOLS,
    },
    DesignMediaSkillSpec {
        plugin_name: "canva",
        slug: "canva-edit-design",
        title: "Canva Edit Design",
        description: "Make edits to an existing Canva design — change or fix text, replace/insert/delete images and videos, and refine layouts.",
        guidance: "Apply targeted text, media, and page-order updates to an existing Canva design while preserving alignment and brand tokens.",
        mcp_server: Some("canva"),
        tools: CANVA_TOOLS,
    },
    DesignMediaSkillSpec {
        plugin_name: "canva",
        slug: "canva-implement-feedback",
        title: "Canva Implement Feedback",
        description: "Implement reviewer feedback on a Canva design from comment threads.",
        guidance: "Read all open comment threads on the Canva design, reconcile conflicting feedback, and apply the agreed revisions.",
        mcp_server: Some("canva"),
        tools: CANVA_TOOLS,
    },
    DesignMediaSkillSpec {
        plugin_name: "canva",
        slug: "canva-instagram-post",
        title: "Canva Instagram Post",
        description: "Create one editable Instagram feed post, Story, or multi-page carousel in Canva from a brief or brand kit.",
        guidance: "Design mobile-legible Instagram posts, Stories, or carousels sized properly with cohesive slide pacing and clear CTAs.",
        mcp_server: Some("canva"),
        tools: CANVA_TOOLS,
    },
    DesignMediaSkillSpec {
        plugin_name: "canva",
        slug: "canva-product-ad",
        title: "Canva Product Ad",
        description: "Create an editable ecommerce product ad in Canva from the user's own product image.",
        guidance: "Highlight the user's product photography with clean focal framing, concise value proposition, and conversion-focused CTA layout.",
        mcp_server: Some("canva"),
        tools: CANVA_TOOLS,
    },
    DesignMediaSkillSpec {
        plugin_name: "canva",
        slug: "canva-resize-for-social-media",
        title: "Canva Resize for Social Media",
        description: "Resize existing Canva artwork for TikTok, Instagram, LinkedIn, Facebook, YouTube, Pinterest, and X.",
        guidance: "Adapt existing Canva designs to target platform aspect ratios while rebalancing typography, safe zones, and focal crops.",
        mcp_server: Some("canva"),
        tools: CANVA_TOOLS,
    },
    DesignMediaSkillSpec {
        plugin_name: "canva",
        slug: "canva-social-media-campaign",
        title: "Canva Social Media Campaign",
        description: "Create a coordinated, editable social campaign in Canva from a brief, website, or product imagery.",
        guidance: "Generate a cohesive multi-channel campaign suite sharing consistent palette, typography, and messaging across deliverables.",
        mcp_server: Some("canva"),
        tools: CANVA_TOOLS,
    },
    DesignMediaSkillSpec {
        plugin_name: "canva",
        slug: "canva-template-autofill-setup",
        title: "Canva Template Autofill Setup",
        description: "Turn a Canva design into a reusable, fillable template.",
        guidance: "Structure dynamic text and image placeholders with clear naming conventions so the design works reliably with autofill.",
        mcp_server: Some("canva"),
        tools: CANVA_TOOLS,
    },
    DesignMediaSkillSpec {
        plugin_name: "canva",
        slug: "canva-thumbnail-maker",
        title: "Canva Thumbnail Maker",
        description: "Create editable Canva YouTube thumbnails from a user's video or stills.",
        guidance: "Compose high-contrast 16:9 YouTube thumbnails with bold short headlines and clear focal subjects readable at small sizes.",
        mcp_server: Some("canva"),
        tools: CANVA_TOOLS,
    },
    // ── Figma (18 skills) ────────────────────────────────────────────────────
    DesignMediaSkillSpec {
        plugin_name: "figma",
        slug: "figma-3d-transforms",
        title: "Figma 3D Transforms",
        description: "Add or edit 3D transforms — depth, perspective, z-axis rotation, tilt, isometric, and parallax looks.",
        guidance: "Apply perspective, depth, tilt, and isometric transform properties cleanly to Figma layers.",
        mcp_server: Some("figma"),
        tools: FIGMA_TOOLS,
    },
    DesignMediaSkillSpec {
        plugin_name: "figma",
        slug: "figma-code-connect",
        title: "Figma Code Connect",
        description: "Creates and maintains Figma Code Connect template files that map Figma components to code snippets.",
        guidance: "Use `get_code_connect_map` and author accurate Code Connect mappings between Figma component variants and real repository components.",
        mcp_server: Some("figma"),
        tools: FIGMA_TOOLS,
    },
    DesignMediaSkillSpec {
        plugin_name: "figma",
        slug: "figma-code-workflows",
        title: "Figma Code Workflows",
        description: "Bring an existing local project, HTML file, or GitHub repo into Figma as code, or push updates back.",
        guidance: "Coordinate bi-directional design-to-code and code-to-Figma workflows while preserving repository design tokens.",
        mcp_server: Some("figma"),
        tools: FIGMA_TOOLS,
    },
    DesignMediaSkillSpec {
        plugin_name: "figma",
        slug: "figma-create-new-file",
        title: "Figma Create New File",
        description: "Create a new Figma Design, FigJam, or Slides file.",
        guidance: "Initialize properly structured Figma Design, FigJam, or Slides files with clean page naming and starter frames.",
        mcp_server: Some("figma"),
        tools: FIGMA_TOOLS,
    },
    DesignMediaSkillSpec {
        plugin_name: "figma",
        slug: "figma-design-to-code",
        title: "Figma Design to Code",
        description: "Mandatory prerequisite before calling `get_design_context` to translate Figma frames into production code.",
        guidance: "Always inspect `get_design_context`, `get_variable_defs`, `get_code_connect_map`, and `get_screenshot` before implementing UI components.",
        mcp_server: Some("figma"),
        tools: FIGMA_TOOLS,
    },
    DesignMediaSkillSpec {
        plugin_name: "figma",
        slug: "figma-generate-design",
        title: "Figma Generate Design",
        description: "Translate an application page, view, or multi-screen flow into structured Figma frames.",
        guidance: "Pair with `figma-use` to generate clean auto-layout Figma designs grounded in design tokens.",
        mcp_server: Some("figma"),
        tools: FIGMA_TOOLS,
    },
    DesignMediaSkillSpec {
        plugin_name: "figma",
        slug: "figma-generate-diagram",
        title: "Figma Generate Diagram",
        description: "Mandatory prerequisite before calling `generate_diagram` in FigJam.",
        guidance: "Structure nodes, edges, swimlanes, and labels cleanly before invoking FigJam diagram generation.",
        mcp_server: Some("figma"),
        tools: FIGMA_TOOLS,
    },
    DesignMediaSkillSpec {
        plugin_name: "figma",
        slug: "figma-generate-library",
        title: "Figma Generate Library",
        description: "Build or update a professional-grade design system in Figma from a codebase.",
        guidance: "Extract color, spacing, radius, and typography tokens from the codebase and publish structured Figma variables and components.",
        mcp_server: Some("figma"),
        tools: FIGMA_TOOLS,
    },
    DesignMediaSkillSpec {
        plugin_name: "figma",
        slug: "figma-generative-plugins",
        title: "Figma Generative Plugins",
        description: "Mandatory prerequisite before calling `create_generative_plugin` or `update_generative_plugin`.",
        guidance: "Follow Figma plugin sandbox API constraints and manifest conventions when authoring or updating generative Figma plugins.",
        mcp_server: Some("figma"),
        tools: FIGMA_TOOLS,
    },
    DesignMediaSkillSpec {
        plugin_name: "figma",
        slug: "figma-implement-motion",
        title: "Figma Implement Motion",
        description: "Translates Figma motion and animations into production-ready application code.",
        guidance: "Map Figma smart-animate timings, spring curves, and keyframes into accessible CSS/React/SwiftUI motion code.",
        mcp_server: Some("figma"),
        tools: FIGMA_TOOLS,
    },
    DesignMediaSkillSpec {
        plugin_name: "figma",
        slug: "figma-shaders",
        title: "Figma Shaders",
        description: "Mandatory prerequisite before calling `create_shader` or `update_shader`.",
        guidance: "Author performant GLSL/WGSL-compatible visual shaders adhering to Figma's shader uniform conventions.",
        mcp_server: Some("figma"),
        tools: FIGMA_TOOLS,
    },
    DesignMediaSkillSpec {
        plugin_name: "figma",
        slug: "figma-spec",
        title: "Figma Spec",
        description: "Create, read, edit, review, or comment on Figma specs.",
        guidance: "Read and annotate Figma design specifications with clear acceptance criteria, token references, and edge-case states.",
        mcp_server: Some("figma"),
        tools: FIGMA_TOOLS,
    },
    DesignMediaSkillSpec {
        plugin_name: "figma",
        slug: "figma-swiftui",
        title: "Figma SwiftUI",
        description: "SwiftUI ↔ Figma translation for iOS, iPhone, and iPad views.",
        guidance: "Translate accurately between Figma auto-layout frames and idiomatic SwiftUI stacks, dynamic type, and SF Symbols.",
        mcp_server: Some("figma"),
        tools: FIGMA_TOOLS,
    },
    DesignMediaSkillSpec {
        plugin_name: "figma",
        slug: "figma-use",
        title: "Figma Use",
        description: "Mandatory prerequisite before every `use_figma` MCP tool call.",
        guidance: "Inspect existing canvas structure, respect auto-layout rules, and batch mutations cleanly when invoking `use_figma`.",
        mcp_server: Some("figma"),
        tools: FIGMA_TOOLS,
    },
    DesignMediaSkillSpec {
        plugin_name: "figma",
        slug: "figma-use-figjam",
        title: "Figma Use FigJam",
        description: "Guidance for using Figma's `use_figma` MCP tool in FigJam boards.",
        guidance: "Create sticky notes, connectors, sections, and collaborative workshops cleanly in FigJam.",
        mcp_server: Some("figma"),
        tools: FIGMA_TOOLS,
    },
    DesignMediaSkillSpec {
        plugin_name: "figma",
        slug: "figma-use-motion",
        title: "Figma Use Motion",
        description: "Motion and animation context for `use_figma` — animating Figma nodes via keyframes.",
        guidance: "Configure keyframe tracks, easing curves, and layer transitions cleanly on Figma motion timelines.",
        mcp_server: Some("figma"),
        tools: FIGMA_TOOLS,
    },
    DesignMediaSkillSpec {
        plugin_name: "figma",
        slug: "figma-use-slides",
        title: "Figma Use Slides",
        description: "Guidance for using Figma's `use_figma` MCP tool in Figma Slides.",
        guidance: "Build structured slide decks in Figma Slides with consistent master layouts, grids, and readable typography.",
        mcp_server: Some("figma"),
        tools: FIGMA_TOOLS,
    },
    DesignMediaSkillSpec {
        plugin_name: "figma",
        slug: "figma-weave-workflows",
        title: "Figma Weave Workflows",
        description: "Build, edit, or wire up a Figma Weave workflow graph or AI pipeline.",
        guidance: "Validate node inputs/outputs and data contracts when assembling or updating Figma Weave graphs.",
        mcp_server: Some("figma"),
        tools: FIGMA_TOOLS,
    },
    // ── invideo (11 skills) ──────────────────────────────────────────────────
    DesignMediaSkillSpec {
        plugin_name: "invideo",
        slug: "higgsfield-to-invideo",
        title: "Higgsfield to invideo",
        description: "Finish Higgsfield clips in invideo: order clips, add captions, music, and export.",
        guidance: "Assemble Higgsfield clips on an invideo timeline with paced cuts, captions, and balanced music.",
        mcp_server: Some("invideo"),
        tools: INVIDEO_TOOLS,
    },
    DesignMediaSkillSpec {
        plugin_name: "invideo",
        slug: "hyperframes-to-invideo",
        title: "HyperFrames to invideo",
        description: "Render a HyperFrames composition to MP4 and finish it in invideo with captions and music.",
        guidance: "Export HyperFrames compositions and polish pacing, captions, color, and audio mix in invideo.",
        mcp_server: Some("invideo"),
        tools: INVIDEO_TOOLS,
    },
    DesignMediaSkillSpec {
        plugin_name: "invideo",
        slug: "invideo",
        title: "invideo",
        description: "Read first for any invideo job: make, edit, trim, stitch, caption, or grade clips on a real timeline.",
        guidance: "Connect via the `invideo` MCP server, dry-run credit-spending calls >= 1 credit for user approval, and edit directly on the live multitrack timeline.",
        mcp_server: Some("invideo"),
        tools: INVIDEO_TOOLS,
    },
    DesignMediaSkillSpec {
        plugin_name: "invideo",
        slug: "invideo-generate",
        title: "invideo Generate",
        description: "Generate images, video, voice-over, music, sound effects, and 3D assets for an invideo project.",
        guidance: "Prompt and generate cohesive media assets with clear style continuity and dry-run credit confirmations.",
        mcp_server: Some("invideo"),
        tools: INVIDEO_TOOLS,
    },
    DesignMediaSkillSpec {
        plugin_name: "invideo",
        slug: "invideo-media",
        title: "invideo Media",
        description: "Manage uploads, stock footage, images, music, rights, and media verification for invideo.",
        guidance: "Audit media resolution, aspect ratio, duration, and audio quality before placing clips on the timeline.",
        mcp_server: Some("invideo"),
        tools: INVIDEO_TOOLS,
    },
    DesignMediaSkillSpec {
        plugin_name: "invideo",
        slug: "invideo-pipeline",
        title: "invideo Pipeline",
        description: "Scale and automate invideo generation from CSV data, `--json` output, idempotency keys, and CI.",
        guidance: "Use deterministic idempotency keys and structured batch pipelines when generating multiple videos from data.",
        mcp_server: Some("invideo"),
        tools: INVIDEO_TOOLS,
    },
    DesignMediaSkillSpec {
        plugin_name: "invideo",
        slug: "invideo-timeline",
        title: "invideo Timeline",
        description: "Operations depth on an invideo timeline: frame math, tracks, layering, keyframes, color, and mix.",
        guidance: "Perform frame-accurate trims, audio ducking, keyframe animation, and color grading on invideo multitrack timelines.",
        mcp_server: Some("invideo"),
        tools: INVIDEO_TOOLS,
    },
    DesignMediaSkillSpec {
        plugin_name: "invideo",
        slug: "magnific-to-invideo",
        title: "Magnific to invideo",
        description: "Finish Magnific video clips in invideo with layout, captions, and music.",
        guidance: "Import Magnific video assets onto an invideo timeline and polish layout, captions, and soundtrack.",
        mcp_server: Some("invideo"),
        tools: INVIDEO_TOOLS,
    },
    DesignMediaSkillSpec {
        plugin_name: "invideo",
        slug: "openedit-to-invideo",
        title: "OpenEdit to invideo",
        description: "Render an OpenEdit plan to MP4 and finish it in invideo.",
        guidance: "Bring OpenEdit plans into invideo for final cut, captioning, grading, and audio mixing.",
        mcp_server: Some("invideo"),
        tools: INVIDEO_TOOLS,
    },
    DesignMediaSkillSpec {
        plugin_name: "invideo",
        slug: "remotion-to-invideo",
        title: "Remotion to invideo",
        description: "Render a Remotion composition to MP4 and finish it in invideo with captions and music.",
        guidance: "Render Remotion compositions cleanly and combine them with voice-over, captions, and music in invideo.",
        mcp_server: Some("invideo"),
        tools: INVIDEO_TOOLS,
    },
    DesignMediaSkillSpec {
        plugin_name: "invideo",
        slug: "runway-to-invideo",
        title: "Runway to invideo",
        description: "Finish Runway clips in invideo: order clips, add captions, music, and export.",
        guidance: "Sequence Runway clips on an invideo timeline with smooth transitions, captions, and balanced audio.",
        mcp_server: Some("invideo"),
        tools: INVIDEO_TOOLS,
    },
    // ── Kling AI (3 skills) ──────────────────────────────────────────────────
    DesignMediaSkillSpec {
        plugin_name: "kling-ai",
        slug: "kling-ai",
        title: "Kling AI",
        description: "Handle Kling AI requests, including prompt-only planning, subjects, motion library, uploads, credits, and tasks.",
        guidance: "Connect to the `kling-ai` remote OAuth MCP server (`https://kling.ai/mcp/plugin`), verify models and credits read-only first, and confirm settings before credit-spending generations.",
        mcp_server: Some("kling-ai"),
        tools: KLING_TOOLS,
    },
    DesignMediaSkillSpec {
        plugin_name: "kling-ai",
        slug: "kling-ai-generate-image",
        title: "Kling AI Generate Image",
        description: "Write or refine Kling AI image prompts or generate and edit images with Kling Image 4.0.",
        guidance: "Prepare Kling Image 4.0 and Series Mode prompts and reference edits, presenting settings for approval before calling `generate_image`.",
        mcp_server: Some("kling-ai"),
        tools: KLING_TOOLS,
    },
    DesignMediaSkillSpec {
        plugin_name: "kling-ai",
        slug: "kling-ai-generate-video",
        title: "Kling AI Generate Video",
        description: "Write Kling AI video prompts and storyboards, prepare video settings including HDR for approval, and generate Kling 4.0 / Flash videos.",
        guidance: "Prepare Kling 4.0 or Kling 4.0 Flash duration, resolution, HDR, and motion control settings for user approval before invoking `generate_video`.",
        mcp_server: Some("kling-ai"),
        tools: KLING_TOOLS,
    },
    // ── Mobbin (4 skills) ────────────────────────────────────────────────────
    DesignMediaSkillSpec {
        plugin_name: "mobbin",
        slug: "best-practices",
        title: "Mobbin Best Practices",
        description: "Guides how Mobbin skills work together and what Mobbin can and can't do.",
        guidance: "Select the right combination of `mobbin` MCP search, collections, redesign, and plain-writing skills for UI reference tasks.",
        mcp_server: Some("mobbin"),
        tools: MOBBIN_TOOLS,
    },
    DesignMediaSkillSpec {
        plugin_name: "mobbin",
        slug: "plain-writing",
        title: "Mobbin Plain Writing",
        description: "Makes every report a Mobbin skill writes read like a person wrote it, in plain interface terms.",
        guidance: "Write concise, concrete UI critique and design comparisons using plain interface terminology without jargon.",
        mcp_server: Some("mobbin"),
        tools: MOBBIN_TOOLS,
    },
    DesignMediaSkillSpec {
        plugin_name: "mobbin",
        slug: "redesign-screen",
        title: "Mobbin Redesign Screen",
        description: "Redesign any screen from patterns real apps ship, in your own design system, with references behind every change.",
        guidance: "Use `mobbin` MCP (`search_screens`, `get_flow`) to ground every proposed layout and UX change in real shipping app references adapted to the repository's design system.",
        mcp_server: Some("mobbin"),
        tools: MOBBIN_TOOLS,
    },
    DesignMediaSkillSpec {
        plugin_name: "mobbin",
        slug: "search",
        title: "Mobbin Search",
        description: "Gets better results from every Mobbin search so references match the user's exact platform and flow.",
        guidance: "Scope Mobbin searches by platform (iOS, Android, Web), screen category, UI element, and industry for high-signal references.",
        mcp_server: Some("mobbin"),
        tools: MOBBIN_TOOLS,
    },
];

const DESIGN_MEDIA_MCPS: &[DesignMediaMcpSpec] = &[
    DesignMediaMcpSpec {
        plugin_name: "canva",
        server_name: "canva",
        url: "https://mcp.canva.com/mcp",
    },
    DesignMediaMcpSpec {
        plugin_name: "figma",
        server_name: "figma",
        url: "https://mcp.figma.com/mcp",
    },
    DesignMediaMcpSpec {
        plugin_name: "invideo",
        server_name: "invideo",
        url: "https://mcp.invideo.io/mcp/antigravity",
    },
    DesignMediaMcpSpec {
        plugin_name: "kling-ai",
        server_name: "kling-ai",
        url: "https://kling.ai/mcp/plugin",
    },
    DesignMediaMcpSpec {
        plugin_name: "mobbin",
        server_name: "mobbin",
        url: "https://api.mobbin.com/mcp",
    },
];

fn render_skill_markdown(spec: &DesignMediaSkillSpec) -> String {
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
    for spec in DESIGN_MEDIA_SKILLS {
        let dir = skills_root.join(spec.slug);
        let file = dir.join("SKILL.md");
        if enabled.contains(spec.plugin_name) {
            if file.exists() && !is_managed_skill_file(&file) {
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

fn sync_claude_mcp_entries(homes: &Homes, enabled: &HashSet<&str>) -> Result<Vec<String>> {
    let any_enabled = DESIGN_MEDIA_MCPS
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
    for spec in DESIGN_MEDIA_MCPS {
        let desired = json!({
            "type": "http",
            "url": spec.url,
        });
        if enabled.contains(spec.plugin_name) {
            match servers.get(spec.server_name) {
                Some(existing) if existing.get("url").and_then(Value::as_str) != Some(spec.url) => {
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
            if existing.get("url").and_then(Value::as_str) == Some(spec.url) {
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

fn sync_codex_mcp_entries(homes: &Homes, enabled: &HashSet<&str>) -> Result<Vec<String>> {
    let servers = codex_servers_to_edit(homes)?;
    let mut kept = Vec::new();
    let mut add = Vec::new();
    let mut remove = BTreeSet::new();
    for spec in DESIGN_MEDIA_MCPS {
        let ours = servers.get(spec.server_name).map(|existing| existing.get("url").and_then(toml::Value::as_str) == Some(spec.url));
        match (enabled.contains(spec.plugin_name), ours) {
            (true, None) => add.push((spec.server_name.to_string(), Managed::Url { url: spec.url.to_string(), bearer: None, headers: BTreeMap::new() })),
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

/// Synchronize managed Design, Creative & Media `SKILL.md` files and HTTP MCP entries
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
pub async fn design_creative_media_sync_runtime(enabled_plugins: Vec<String>) -> CmdResult<Vec<String>> {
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
    fn syncs_design_creative_media_skills_and_http_mcp_entries() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path();

        let enabled = vec![
            "canva".to_string(),
            "figma".to_string(),
            "invideo".to_string(),
            "kling-ai".to_string(),
            "mobbin".to_string(),
        ];
        sync_runtime_in(&Homes::in_home(home), &enabled).unwrap();

        for slug in [
            "canva-brand-check",
            "figma-design-to-code",
            "invideo",
            "higgsfield-to-invideo",
            "kling-ai",
            "kling-ai-generate-image",
            "kling-ai-generate-video",
            "redesign-screen",
        ] {
            let claude_skill = home.join(".claude/skills").join(slug).join("SKILL.md");
            let codex_skill = home.join(".codex/skills").join(slug).join("SKILL.md");
            assert!(claude_skill.is_file(), "missing claude skill {slug}");
            assert!(codex_skill.is_file(), "missing codex skill {slug}");
        }

        let claude_json: Value =
            serde_json::from_str(&std::fs::read_to_string(home.join(".claude.json")).unwrap())
                .unwrap();
        assert_eq!(
            claude_json["mcpServers"]["figma"]["url"],
            "https://mcp.figma.com/mcp"
        );
        assert_eq!(
            claude_json["mcpServers"]["canva"]["url"],
            "https://mcp.canva.com/mcp"
        );
        assert_eq!(
            claude_json["mcpServers"]["invideo"]["url"],
            "https://mcp.invideo.io/mcp/antigravity"
        );
        assert_eq!(
            claude_json["mcpServers"]["kling-ai"]["url"],
            "https://kling.ai/mcp/plugin"
        );
        assert_eq!(
            claude_json["mcpServers"]["mobbin"]["url"],
            "https://api.mobbin.com/mcp"
        );

        let codex_toml: toml::Table = std::fs::read_to_string(home.join(".codex/config.toml"))
            .unwrap()
            .parse()
            .unwrap();
        assert_eq!(
            codex_toml["mcp_servers"]["mobbin"]["url"].as_str(),
            Some("https://api.mobbin.com/mcp")
        );

        // Disabling removes managed files and MCP entries cleanly.
        sync_runtime_in(&Homes::in_home(home), &[]).unwrap();
        assert!(!home.join(".claude/skills/figma-design-to-code/SKILL.md").exists());
        assert!(!home.join(".codex/skills/canva-brand-check/SKILL.md").exists());
        let claude_after: Value =
            serde_json::from_str(&std::fs::read_to_string(home.join(".claude.json")).unwrap())
                .unwrap();
        assert!(claude_after["mcpServers"].get("figma").is_none());
        assert!(claude_after["mcpServers"].get("mobbin").is_none());
    }

    #[test]
    fn preserves_user_authored_skills_and_custom_mcp_entries() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path();

        let custom_skill = home.join(".claude/skills/figma-design-to-code/SKILL.md");
        std::fs::create_dir_all(custom_skill.parent().unwrap()).unwrap();
        std::fs::write(&custom_skill, "# Custom Figma skill\n").unwrap();

        std::fs::write(
            home.join(".claude.json"),
            r#"{"mcpServers":{"figma":{"type":"http","url":"https://custom.internal/figma"}}}"#,
        )
        .unwrap();

        sync_runtime_in(&Homes::in_home(home), &["figma".to_string()]).unwrap();
        assert_eq!(
            std::fs::read_to_string(&custom_skill).unwrap(),
            "# Custom Figma skill\n"
        );
        let claude_json: Value =
            serde_json::from_str(&std::fs::read_to_string(home.join(".claude.json")).unwrap())
                .unwrap();
        assert_eq!(
            claude_json["mcpServers"]["figma"]["url"],
            "https://custom.internal/figma"
        );

        sync_runtime_in(&Homes::in_home(home), &[]).unwrap();
        assert!(custom_skill.is_file());
        let claude_after: Value =
            serde_json::from_str(&std::fs::read_to_string(home.join(".claude.json")).unwrap())
                .unwrap();
        assert_eq!(
            claude_after["mcpServers"]["figma"]["url"],
            "https://custom.internal/figma"
        );
    }

    #[test]
    fn writes_only_into_the_folders_that_are_set() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().join("home");
        let claude = dir.path().join("claude-work");
        let codex = dir.path().join("codex-work");
        std::fs::create_dir_all(&home).unwrap();
        let homes = Homes::at(home.clone(), Some(claude.clone()), Some(codex.clone()), dir.path().join("backups"));

        sync_runtime_in(&homes, &["figma".to_string()]).unwrap();
        assert!(claude.join("skills/figma-design-to-code/SKILL.md").is_file());
        assert!(codex.join("skills/figma-design-to-code/SKILL.md").is_file());
        let json: Value = serde_json::from_str(&std::fs::read_to_string(claude.join(".claude.json")).unwrap()).unwrap();
        assert!(json["mcpServers"].get("figma").is_some());
        let config: toml::Table = std::fs::read_to_string(codex.join("config.toml")).unwrap().parse().unwrap();
        assert!(config["mcp_servers"].get("figma").is_some());

        sync_runtime_in(&homes, &[]).unwrap();
        assert!(!claude.join("skills/figma-design-to-code/SKILL.md").exists());
        assert!(!codex.join("skills/figma-design-to-code/SKILL.md").exists());
        let json: Value = serde_json::from_str(&std::fs::read_to_string(claude.join(".claude.json")).unwrap()).unwrap();
        assert!(json["mcpServers"].get("figma").is_none());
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

            for plugins in [vec!["figma".to_string()], Vec::new()] {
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
        sync_runtime_in(&homes, &["figma".to_string()]).unwrap();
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

        assert!(sync_runtime_in(&homes, &["figma".to_string()]).unwrap().is_empty());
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
        let name = DESIGN_MEDIA_MCPS.iter().find(|spec| spec.plugin_name == "figma").unwrap().server_name;
        let claude = format!("{{\"mcpServers\":{{\"{name}\":{{\"command\":\"mine\"}}}}}}");
        let codex = format!("[mcp_servers.{name}]\ncommand = \"mine\"\n");
        std::fs::write(&homes.claude_json, &claude).unwrap();
        std::fs::write(homes.codex_toml(), &codex).unwrap();

        let told = sync_runtime_in(&homes, &["figma".to_string()]).unwrap();
        assert_eq!(told.len(), 2, "{told:?}");
        assert!(told.iter().all(|note| note.contains(name) && note.contains("yours was kept")), "{told:?}");
        assert!(sync_runtime_in(&homes, &[]).unwrap().is_empty());
        assert_eq!(std::fs::read_to_string(&homes.claude_json).unwrap(), claude);
        assert_eq!(std::fs::read_to_string(homes.codex_toml()).unwrap(), codex);
    }
}
