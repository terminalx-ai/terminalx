/**
 * TerminalX's own icons, drawn on a 16-unit grid.
 *
 * One hand, one set of rules, so a row of them reads as one family:
 * - a 1.25 stroke with round caps and joins; nothing filled but dots;
 * - content inside a 1-unit margin (2..14 for most shapes, 1.5..14.5 for round ones);
 * - outer corners on a 1.5 radius, inner ones on 1;
 * - circles and arcs centred on whole or half units, lines on half units so
 *   a 1.25 stroke lands crisp at 16px and 32px.
 *
 * Each glyph is a list of SVG elements, as `[tag, attributes]`. The names
 * are the ones the rest of the app imports (the same as the lucide icon
 * each one stands in for), so a glyph here replaces that icon everywhere.
 */
import { dot, FOLDER, type Glyph } from "./shared";

export const GLYPHS: Record<string, Glyph> = {
  // ---- navigation and chrome
  Search: [["circle", { cx: 7, cy: 7, r: 4.5 }], ["path", { d: "M10.4 10.4 13.5 13.5" }]],
  Plus: [["path", { d: "M8 3v10M3 8h10" }]],
  Minus: [["path", { d: "M3 8h10" }]],
  X: [["path", { d: "M4 4l8 8M12 4l-8 8" }]],
  Check: [["path", { d: "M3 8.5l3.2 3.2L13 4.5" }]],
  ChevronDown: [["path", { d: "M4 6l4 4 4-4" }]],
  ChevronUp: [["path", { d: "M4 10l4-4 4 4" }]],
  ChevronRight: [["path", { d: "M6 4l4 4-4 4" }]],
  ChevronLeft: [["path", { d: "M10 4 6 8l4 4" }]],
  ArrowUp: [["path", { d: "M8 13V3M3.5 7.5 8 3l4.5 4.5" }]],
  ArrowDown: [["path", { d: "M8 3v10M3.5 8.5 8 13l4.5-4.5" }]],
  ArrowLeft: [["path", { d: "M13 8H3M7.5 3.5 3 8l4.5 4.5" }]],
  ArrowRight: [["path", { d: "M3 8h10M8.5 3.5 13 8l-4.5 4.5" }]],
  Ellipsis: [dot(3.5, 8), dot(8, 8), dot(12.5, 8)],
  EllipsisVertical: [dot(8, 3.5), dot(8, 8), dot(8, 12.5)],
  PanelLeft: [["rect", { x: 2, y: 3, width: 12, height: 10, rx: 1.5 }], ["path", { d: "M6 3v10" }]],
  PanelRight: [["rect", { x: 2, y: 3, width: 12, height: 10, rx: 1.5 }], ["path", { d: "M10 3v10" }]],
  PanelBottom: [["rect", { x: 2, y: 3, width: 12, height: 10, rx: 1.5 }], ["path", { d: "M2 9.5h12" }]],
  // The same panels, open: their side filled in.
  PanelLeftFilled: [["rect", { x: 2, y: 3, width: 12, height: 10, rx: 1.5 }], ["path", { d: "M6 3H3.5A1.5 1.5 0 0 0 2 4.5v7A1.5 1.5 0 0 0 3.5 13H6z", fill: "currentColor" }]],
  PanelRightFilled: [["rect", { x: 2, y: 3, width: 12, height: 10, rx: 1.5 }], ["path", { d: "M10 3h2.5A1.5 1.5 0 0 1 14 4.5v7a1.5 1.5 0 0 1-1.5 1.5H10z", fill: "currentColor" }]],
  PanelBottomFilled: [["rect", { x: 2, y: 3, width: 12, height: 10, rx: 1.5 }], ["path", { d: "M2 9.5h12v2a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 2 11.5z", fill: "currentColor" }]],
  // A gear: six rounded teeth around a hole, in the set's stroke. (Settings2 keeps the sliders, for options.)
  Settings: [["path", { d: "M6.29 3.41 L6.29 1.62 L9.71 1.62 L9.71 3.41 L11.12 4.22 L12.67 3.33 L14.38 6.29 L12.83 7.18 L12.83 8.82 L14.38 9.71 L12.67 12.67 L11.12 11.78 L9.71 12.59 L9.71 14.38 L6.29 14.38 L6.29 12.59 L4.88 11.78 L3.33 12.67 L1.62 9.71 L3.17 8.82 L3.17 7.18 L1.62 6.29 L3.33 3.33 L4.88 4.22Z" }], ["circle", { cx: 8, cy: 8, r: 2 }]],
  ExternalLink: [["path", { d: "M9 2.5h4.5V7M13.5 2.5 7.5 8.5M11.5 9.5v3a1 1 0 0 1-1 1h-7a1 1 0 0 1-1-1v-7a1 1 0 0 1 1-1h3" }]],
  Copy: [["rect", { x: 6, y: 6, width: 8, height: 8, rx: 1.5 }], ["path", { d: "M10 6V3.5A1.5 1.5 0 0 0 8.5 2h-5A1.5 1.5 0 0 0 2 3.5v5A1.5 1.5 0 0 0 3.5 10H6" }]],
  Pin: [["path", { d: "M6 2.5h4v3.6l1.9 1.9a.6.6 0 0 1-.42 1.02H4.52A.6.6 0 0 1 4.1 8L6 6.1zM8 9v4.5" }]],
  PinOff: [["path", { d: "M6 2.5h4v3.6l1.9 1.9a.6.6 0 0 1-.42 1.02H10M4.52 9.02A.6.6 0 0 1 4.1 8L6 6.1v-1M8 9v4.5M2.5 2.5l11 11" }]],
  RefreshCw: [["path", { d: "M13.5 8a5.5 5.5 0 0 1-9.6 3.6L2.5 10M2.5 8a5.5 5.5 0 0 1 9.6-3.6L13.5 6M13.5 2.5V6H10M2.5 13.5V10H6" }]],
  RotateCcw: [["path", { d: "M2.5 8a5.5 5.5 0 1 0 1.6-3.9L2.5 5.7M2.5 2v3.7h3.7" }]],
  RotateCw: [["path", { d: "M13.5 8a5.5 5.5 0 1 1-1.6-3.9L13.5 5.7M13.5 2v3.7H9.8" }]],
  Loader2: [["path", { d: "M8 1.5V4M8 12v2.5M1.5 8H4M12 8h2.5M3.4 3.4l1.8 1.8M10.8 10.8l1.8 1.8M3.4 12.6l1.8-1.8M10.8 5.2l1.8-1.8" }]],
  LoaderCircle: [["path", { d: "M14 8a6 6 0 1 1-6-6" }]],
  Download: [["path", { d: "M8 2.5v8M4.5 7 8 10.5 11.5 7M2.5 13.5h11" }]],
  Send: [["path", { d: "M13.5 2.5 7 9M13.5 2.5 9.3 13.3a.3.3 0 0 1-.55.02L7 9 2.68 7.25a.3.3 0 0 1 .02-.55z" }]],
  Paperclip: [["path", { d: "M13 7.2l-5.3 5.3a3 3 0 0 1-4.2-4.2l5.6-5.6a2 2 0 0 1 2.8 2.8L6.6 10.8a1 1 0 0 1-1.4-1.4L10 4.6" }]],
  Mic: [["rect", { x: 6, y: 1.5, width: 4, height: 7, rx: 2 }], ["path", { d: "M3.5 7.5a4.5 4.5 0 0 0 9 0M8 12v2.5" }]],
  AtSign: [["circle", { cx: 8, cy: 8, r: 2.5 }], ["path", { d: "M10.5 5.5V9a1.75 1.75 0 0 0 3.5 0V8a6 6 0 1 0-2.4 4.8" }]],
  Trash2: [["path", { d: "M2.5 4.5h11M5.5 4.5V3a1 1 0 0 1 1-1h3a1 1 0 0 1 1 1v1.5M4 4.5l.6 8.1a1 1 0 0 0 1 .9h4.8a1 1 0 0 0 1-.9l.6-8.1M6.5 7.5V11M9.5 7.5V11" }]],
  SquarePen: [["path", { d: "M8 3H4a1.5 1.5 0 0 0-1.5 1.5V12A1.5 1.5 0 0 0 4 13.5h7.5A1.5 1.5 0 0 0 13 12V8M11.8 2.7a1.4 1.4 0 0 1 2 2L8.5 10l-2.7.7.7-2.7z" }]],
  Pencil: [["path", { d: "M11.8 2.7a1.4 1.4 0 0 1 2 2L5.5 13l-3 .7.7-3zM10.3 4.2l2 2" }]],
  Archive: [["rect", { x: 2, y: 3, width: 12, height: 3, rx: 0.8 }], ["path", { d: "M3 6v6.5a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1V6M6.5 9.5h3" }]],
  ArchiveRestore: [["rect", { x: 2, y: 3, width: 12, height: 3, rx: 0.8 }], ["path", { d: "M3 6v6.5a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1V6M8 12.5V8M6 10l2-2 2 2" }]],
  Share2: [["circle", { cx: 12, cy: 3.5, r: 1.6 }], ["circle", { cx: 4, cy: 8, r: 1.6 }], ["circle", { cx: 12, cy: 12.5, r: 1.6 }], ["path", { d: "M5.4 7.2l5.2-3M5.4 8.8l5.2 3" }]],

  // ---- places: folders, files, repos
  // The back of the folder, then its front tilted open towards the reader.
  FolderOpen: [["path", { d: "M2 12.5V4A1.5 1.5 0 0 1 3.5 2.5h2.6l1.5 1.5h4.9A1.5 1.5 0 0 1 14 5.5V7M2 12.5l1.4-4.4A1.5 1.5 0 0 1 4.8 7h9.4a.8.8 0 0 1 .77 1.03l-1.35 4.4a1.5 1.5 0 0 1-1.43 1.07H3.5A1.5 1.5 0 0 1 2 12.5z" }]],
  FolderPlus: [["path", { d: FOLDER }], ["path", { d: "M8 7.5v4M6 9.5h4" }]],
  FolderInput: [["path", { d: "M2 9V4.5A1.5 1.5 0 0 1 3.5 3h2.6l1.5 1.5h4.9A1.5 1.5 0 0 1 14 6v6.5a1.5 1.5 0 0 1-1.5 1.5H8" }], ["path", { d: "M1.5 11.5h5M4.5 9.5l2 2-2 2" }]],
  FolderGit2: [["path", { d: "M2 12.5V4.5A1.5 1.5 0 0 1 3.5 3h2.6l1.5 1.5h4.9A1.5 1.5 0 0 1 14 6v2.5M2 12.5A1.5 1.5 0 0 0 3.5 14H8" }], ["circle", { cx: 11.5, cy: 11.5, r: 1.5 }], ["path", { d: "M11.5 13v1.5M11.5 8.5V10" }]],
  FolderTree: [
    ["path", { d: "M2.5 2v9.5A1.5 1.5 0 0 0 4 13h3M2.5 6.5H7" }],
    ["path", { d: "M8.5 2.5h2l.8.8h2.2a.6.6 0 0 1 .6.6V6a.6.6 0 0 1-.6.6H9.1a.6.6 0 0 1-.6-.6zM8.5 9h2l.8.8h2.2a.6.6 0 0 1 .6.6v2.1a.6.6 0 0 1-.6.6H9.1a.6.6 0 0 1-.6-.6z" }],
  ],
  Folders: [["path", { d: "M5.5 10.5V4.5A1.5 1.5 0 0 1 7 3h1.8l1.2 1.2h3A1.5 1.5 0 0 1 14.5 5.7v4.8a1.5 1.5 0 0 1-1.5 1.5H7a1.5 1.5 0 0 1-1.5-1.5zM2.5 6v6.5A1.5 1.5 0 0 0 4 14h7" }]],
  FileText: [["path", { d: "M9 1.5H4.5A1.5 1.5 0 0 0 3 3v10a1.5 1.5 0 0 0 1.5 1.5h7A1.5 1.5 0 0 0 13 13V5.5zM9 1.5v4h4M5.5 8.5h5M5.5 11h5" }]],
  FileCode2: [["path", { d: "M9 1.5H4.5A1.5 1.5 0 0 0 3 3v10a1.5 1.5 0 0 0 1.5 1.5h7A1.5 1.5 0 0 0 13 13V5.5zM9 1.5v4h4M6.5 8l-1.5 1.5L6.5 11M9.5 8l1.5 1.5-1.5 1.5" }]],
  // A trunk with a dot at each end, and a branch that leaves it and runs down to its own dot: read top to bottom, a branch made from another.
  GitBranch: [["circle", { cx: 4.5, cy: 3.5, r: 1.5 }], ["circle", { cx: 4.5, cy: 12.5, r: 1.5 }], ["circle", { cx: 11.5, cy: 12.5, r: 1.5 }], ["path", { d: "M4.5 5v6M4.5 7h4a3 3 0 0 1 3 3v1" }]],
  // The branch's own dot swapped for a plus: a branch about to be made.
  GitBranchPlus: [["circle", { cx: 4.5, cy: 3.5, r: 1.5 }], ["circle", { cx: 4.5, cy: 12.5, r: 1.5 }], ["path", { d: "M4.5 5v6M4.5 7h4a3 3 0 0 1 3 3M11.5 11.5v3M10 13h3" }]],
  GitMerge: [["circle", { cx: 4.5, cy: 3.5, r: 1.5 }], ["circle", { cx: 4.5, cy: 12.5, r: 1.5 }], ["circle", { cx: 12, cy: 8, r: 1.5 }], ["path", { d: "M4.5 5v6M4.5 5a5.5 5.5 0 0 0 6 3" }]],
  GitPullRequest: [["circle", { cx: 4.5, cy: 3.5, r: 1.5 }], ["circle", { cx: 4.5, cy: 12.5, r: 1.5 }], ["circle", { cx: 11.5, cy: 12.5, r: 1.5 }], ["path", { d: "M4.5 5v6M11.5 11V6a2 2 0 0 0-2-2H8M9.5 2.5 8 4l1.5 1.5" }]],
  GitPullRequestDraft: [["circle", { cx: 4.5, cy: 3.5, r: 1.5 }], ["circle", { cx: 4.5, cy: 12.5, r: 1.5 }], ["circle", { cx: 11.5, cy: 12.5, r: 1.5 }], ["path", { d: "M4.5 5v6M11.5 11V9.5M11.5 7V5.5" }]],
  History: [["path", { d: "M2.5 8a5.5 5.5 0 1 0 1.6-3.9L2.5 5.7M2.5 2v3.7h3.7M8 5v3l2 1.2" }]],

  // ---- the app's destinations and states
  LayoutGrid: [["rect", { x: 2.5, y: 2.5, width: 4.5, height: 4.5, rx: 1 }], ["rect", { x: 9, y: 2.5, width: 4.5, height: 4.5, rx: 1 }], ["rect", { x: 2.5, y: 9, width: 4.5, height: 4.5, rx: 1 }], ["rect", { x: 9, y: 9, width: 4.5, height: 4.5, rx: 1 }]],
  LayoutList: [["rect", { x: 2.5, y: 2.5, width: 4, height: 4, rx: 1 }], ["rect", { x: 2.5, y: 9.5, width: 4, height: 4, rx: 1 }], ["path", { d: "M9.5 4.5h4M9.5 11.5h4" }]],
  CircleDot: [["circle", { cx: 8, cy: 8, r: 5.75 }], dot(8, 8, 1.6)],
  Circle: [["circle", { cx: 8, cy: 8, r: 5.75 }]],
  CalendarClock: [["path", { d: "M8 14H3.5A1.5 1.5 0 0 1 2 12.5V5a1.5 1.5 0 0 1 1.5-1.5h9A1.5 1.5 0 0 1 14 5v2.5M5 2v3M11 2v3M2 7.5h12" }], ["circle", { cx: 11.5, cy: 12, r: 2.5 }], ["path", { d: "M11.5 10.8V12l.9.6" }]],
  Clock: [["circle", { cx: 8, cy: 8, r: 5.75 }], ["path", { d: "M8 4.5V8l2.4 1.4" }]],
  CircleAlert: [["circle", { cx: 8, cy: 8, r: 5.75 }], ["path", { d: "M8 5v3.5" }], dot(8, 11, 0.8)],
  AlertCircle: [["circle", { cx: 8, cy: 8, r: 5.75 }], ["path", { d: "M8 5v3.5" }], dot(8, 11, 0.8)],
  TriangleAlert: [["path", { d: "M7.1 2.6a1 1 0 0 1 1.8 0l5.3 9.4a1 1 0 0 1-.9 1.5H2.7a1 1 0 0 1-.9-1.5zM8 6.2v3" }], dot(8, 11.3, 0.8)],
  AlertTriangle: [["path", { d: "M7.1 2.6a1 1 0 0 1 1.8 0l5.3 9.4a1 1 0 0 1-.9 1.5H2.7a1 1 0 0 1-.9-1.5zM8 6.2v3" }], dot(8, 11.3, 0.8)],
  CheckCircle2: [["circle", { cx: 8, cy: 8, r: 5.75 }], ["path", { d: "M5.3 8.3l1.9 1.9 3.6-3.9" }]],
  Lock: [["rect", { x: 3, y: 7, width: 10, height: 7, rx: 1.5 }], ["path", { d: "M5.5 7V5a2.5 2.5 0 0 1 5 0v2" }]],
  Cloud: [["path", { d: "M4.75 13.5a3.25 3.25 0 0 1-.5-6.46A4.5 4.5 0 0 1 12.9 7.5a3 3 0 0 1-.4 6z" }]],
  CloudDownload: [["path", { d: "M4.75 11.5a3.25 3.25 0 0 1-.5-6.46A4.5 4.5 0 0 1 12.9 5.5a3 3 0 0 1 .3 5.9M8 8v6.5M5.5 12 8 14.5l2.5-2.5" }]],
  Globe: [["circle", { cx: 8, cy: 8, r: 5.75 }], ["path", { d: "M2.25 8h11.5M8 2.25a8.8 8.8 0 0 1 0 11.5M8 2.25a8.8 8.8 0 0 0 0 11.5" }]],
  Users: [["circle", { cx: 6, cy: 5, r: 2.5 }], ["path", { d: "M1.5 13.5v-.5a3.5 3.5 0 0 1 3.5-3.5h2a3.5 3.5 0 0 1 3.5 3.5v.5M10.8 2.7a2.5 2.5 0 0 1 0 4.6M14.5 13.5v-.5a3.5 3.5 0 0 0-2.5-3.35" }]],
  UserRound: [["circle", { cx: 8, cy: 5.5, r: 3 }], ["path", { d: "M2.5 14a5.5 5.5 0 0 1 11 0" }]],
  // Centred on the grid (head at 2.75, shoulders at 13.5), so it sits level with a label such as Share.
  UserPlus: [["circle", { cx: 6, cy: 5.25, r: 2.5 }], ["path", { d: "M1.75 13.5a4.25 4.25 0 0 1 8.5 0M12.5 5.5v4M10.5 7.5h4" }]],
  Bot: [["rect", { x: 2.5, y: 5, width: 11, height: 8.5, rx: 2 }], ["path", { d: "M8 5V2.5M5.5 8.5v1.5M10.5 8.5v1.5M6 11.5h4" }], dot(8, 2, 0.6)],
  Brain: [["path", { d: "M8 2.5v11M8 2.5a2.5 2.5 0 0 0-4.6 1.3A2.5 2.5 0 0 0 2 6.5a2.5 2.5 0 0 0 .5 4A2.5 2.5 0 0 0 5 13.5a2.3 2.3 0 0 0 3 0M8 2.5a2.5 2.5 0 0 1 4.6 1.3A2.5 2.5 0 0 1 14 6.5a2.5 2.5 0 0 1-.5 4A2.5 2.5 0 0 1 11 13.5a2.3 2.3 0 0 1-3 0" }]],
  Zap: [["path", { d: "M8.8 1.5 3 9h4.2L7.2 14.5 13 7H8.8z" }]],
  Star: [["path", { d: "M8 2l1.8 3.8 4.2.6-3 2.9.7 4.2L8 11.5l-3.7 2 .7-4.2-3-2.9 4.2-.6z" }]],
  Activity: [["path", { d: "M1.5 8h2.8l2-5 3.4 10 2-5h2.8" }]],

  // ---- chat and agents
  MessageSquare: [["path", { d: "M3.5 3h9A1.5 1.5 0 0 1 14 4.5v6a1.5 1.5 0 0 1-1.5 1.5H7l-3 2.25V12h-.5A1.5 1.5 0 0 1 2 10.5v-6A1.5 1.5 0 0 1 3.5 3z" }]],
  // The header's family: the panel's 12×10 frame and 1.5 corner, here a bubble with its tail under the left.
  MessageSquarePlus: [["path", { d: "M3.5 3h9A1.5 1.5 0 0 1 14 4.5v6a1.5 1.5 0 0 1-1.5 1.5H7l-3 2.25V12h-.5A1.5 1.5 0 0 1 2 10.5v-6A1.5 1.5 0 0 1 3.5 3zM8 5.5v4M6 7.5h4" }]],
  MessageCircle: [["path", { d: "M8 13.5a5.75 5.75 0 1 0-5.1-3.1L2.25 13.75l3.4-.7A5.7 5.7 0 0 0 8 13.5z" }]],
  MessageCirclePlus: [["path", { d: "M8 13.5a5.75 5.75 0 1 0-5.1-3.1L2.25 13.75l3.4-.7A5.7 5.7 0 0 0 8 13.5zM8 5.5v4M6 7.5h4" }]],
  MessageCircleQuestion: [["path", { d: "M8 13.5a5.75 5.75 0 1 0-5.1-3.1L2.25 13.75l3.4-.7A5.7 5.7 0 0 0 8 13.5zM6.3 6.3a1.8 1.8 0 1 1 2.5 1.7c-.5.2-.8.6-.8 1.1" }], dot(8, 11, 0.7)],
  MessagesSquare: [["path", { d: "M2 3.5A1.5 1.5 0 0 1 3.5 2h5A1.5 1.5 0 0 1 10 3.5v3.5A1.5 1.5 0 0 1 8.5 8.5H5L2 11zM10 6h2.5A1.5 1.5 0 0 1 14 7.5V14l-3-2.5H7.5A1.5 1.5 0 0 1 6 10V8.5" }]],
  Terminal: [["path", { d: "M3 4l4 4-4 4M8.5 12H13" }]],
  TerminalSquare: [["rect", { x: 2, y: 2.5, width: 12, height: 11, rx: 1.5 }], ["path", { d: "M5 6l2.5 2L5 10M8.5 10h2.5" }]],
  // Continue in a new session: a session card in front of the one it came from, an arrow carrying into it.
  SessionContinue: [["path", { d: "M5 3h7.5A1.5 1.5 0 0 1 14 4.5V10" }], ["rect", { x: 2, y: 5.5, width: 10, height: 8.5, rx: 1.5 }], ["path", { d: "M4.75 9.75h4M7.25 8.25l1.5 1.5-1.5 1.5" }]],
  SquareTerminal: [["rect", { x: 2, y: 3, width: 12, height: 10, rx: 1.5 }], ["path", { d: "M5 6.5l2 1.5-2 1.5M8.5 9.5H11" }]],
  Play: [["path", { d: "M4.5 3.2v9.6a.5.5 0 0 0 .76.43l7.7-4.8a.5.5 0 0 0 0-.86l-7.7-4.8a.5.5 0 0 0-.76.43z" }]],
  Pause: [["path", { d: "M5 3v10M11 3v10" }]],
  Square: [["rect", { x: 3.5, y: 3.5, width: 9, height: 9, rx: 1.5 }]],
  Sparkles: [["path", { d: "M8 2.5c.4 2.9 1.6 4.1 4.5 4.5-2.9.4-4.1 1.6-4.5 4.5-.4-2.9-1.6-4.1-4.5-4.5 2.9-.4 4.1-1.6 4.5-4.5zM3.5 11c.2 1.2.6 1.6 1.8 1.8-1.2.2-1.6.6-1.8 1.8-.2-1.2-.6-1.6-1.8-1.8 1.2-.2 1.6-.6 1.8-1.8z" }]],
  Puzzle: [["path", { d: "M6 2.5a1.5 1.5 0 0 1 3 0V3h2.5a1 1 0 0 1 1 1v2.5h.5a1.5 1.5 0 0 1 0 3h-.5V12a1 1 0 0 1-1 1H9v-.5a1.5 1.5 0 0 0-3 0v.5H3.5a1 1 0 0 1-1-1V9.5H3a1.5 1.5 0 0 0 0-3h-.5V4a1 1 0 0 1 1-1H6z" }]],
  Keyboard: [["rect", { x: 1.5, y: 4, width: 13, height: 8.5, rx: 1.5 }], ["path", { d: "M4 7h.01M6.5 7h.01M9 7h.01M11.5 7h.01M5 10h6" }]],
  Smartphone: [["rect", { x: 4.5, y: 1.5, width: 7, height: 13, rx: 1.5 }], ["path", { d: "M7.5 12h1" }]],
  Monitor: [["rect", { x: 1.5, y: 2.5, width: 13, height: 8.5, rx: 1.5 }], ["path", { d: "M5.5 14h5M8 11v3" }]],
  AppWindow: [["rect", { x: 1.5, y: 2.5, width: 13, height: 11, rx: 1.5 }], ["path", { d: "M1.5 6h13M4 4.25h.01M6.5 4.25h.01" }]],
  Cpu: [["rect", { x: 4, y: 4, width: 8, height: 8, rx: 1.5 }], ["rect", { x: 6.5, y: 6.5, width: 3, height: 3, rx: 0.5 }], ["path", { d: "M6 1.5V4M10 1.5V4M6 12v2.5M10 12v2.5M1.5 6H4M1.5 10H4M12 6h2.5M12 10h2.5" }]],
  Link2: [["path", { d: "M6.5 11H4.5a3 3 0 0 1 0-6h2M9.5 5h2a3 3 0 0 1 0 6h-2M5.5 8h5" }]],
  Plug: [["path", { d: "M5.5 2v3M10.5 2v3M4 5h8v2a4 4 0 0 1-8 0zM8 11v3" }]],
  Unplug: [["path", { d: "M5.5 2v3M10.5 2v3M4 5h8v2a4 4 0 0 1-8 0zM8 11v3M1.5 14.5l2-2M12.5 3.5l2-2" }]],
  Save: [["path", { d: "M3.5 2.5h7l3 3v7a1 1 0 0 1-1 1h-9a1 1 0 0 1-1-1v-9a1 1 0 0 1 1-1zM5 2.5v3.5h5V2.5M5 13.5V9.5h6v4" }]],
  Palette: [["path", { d: "M8 14.5a6.5 6.5 0 1 1 6.3-5.1c-.3 1.2-1.6 1.6-2.6 1.1-1.4-.7-2.5.2-2 1.5.4 1.3-.6 2.5-1.7 2.5z" }], dot(5, 7, 0.9), dot(8, 4.8, 0.9), dot(11, 7, 0.9)],
  Regex: [["path", { d: "M11 2.5v5M8.9 3.75l4.2 2.5M8.9 6.25l4.2-2.5" }], ["rect", { x: 2.5, y: 10, width: 3.5, height: 3.5, rx: 0.8 }]],
  CaseSensitive: [["path", { d: "M2 12l3-8 3 8M3.2 9h3.6M10 12V7M14 9.5a2 2 0 1 1-4 0 2 2 0 0 1 4 0zM14 7.5V12" }]],
  WholeWord: [["path", { d: "M1.5 10.5v2h13v-2M3.5 10V6l2-3 2 3v4M3.5 8h4M10 10V3M10 7a2 2 0 1 1 0 3" }]],
  ListFilter: [["path", { d: "M2.5 4.5h11M4.5 8h7M6.5 11.5h3" }]],
  ListChecks: [["path", { d: "M2 4.5 3 5.5l2-2M2 10.5l1 1 2-2M8 4.5h6M8 10.5h6" }]],
  SlashSquare: [["rect", { x: 2, y: 2.5, width: 12, height: 11, rx: 1.5 }], ["path", { d: "M10 5l-4 6" }]],
  QrCode: [["rect", { x: 2, y: 2, width: 4.5, height: 4.5, rx: 0.8 }], ["rect", { x: 9.5, y: 2, width: 4.5, height: 4.5, rx: 0.8 }], ["rect", { x: 2, y: 9.5, width: 4.5, height: 4.5, rx: 0.8 }], ["path", { d: "M9.5 9.5h2v2M14 9.5v.01M9.5 14h.01M12 12v2h2v-2" }]],
  ImagePlus: [["path", { d: "M14 8.5V12a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h4.5M12.5 1.5v4M10.5 3.5h4M2.5 12l3.3-3.3a1 1 0 0 1 1.4 0L10.5 12" }], ["circle", { cx: 5.5, cy: 6, r: 1 }]],
  Image: [["rect", { x: 2, y: 2, width: 12, height: 12, rx: 2 }], ["path", { d: "M2.5 12l3.3-3.3a1 1 0 0 1 1.4 0L10.5 12M9 10.5l1.3-1.3a1 1 0 0 1 1.4 0L13.5 11" }], ["circle", { cx: 5.5, cy: 6, r: 1 }]],
  Shrink: [["path", { d: "M6.5 2v3.5a1 1 0 0 1-1 1H2M9.5 2v3.5a1 1 0 0 0 1 1H14M6.5 14v-3.5a1 1 0 0 0-1-1H2M9.5 14v-3.5a1 1 0 0 1 1-1H14" }]],
  ZoomIn: [["circle", { cx: 7, cy: 7, r: 4.5 }], ["path", { d: "M10.4 10.4 13.5 13.5M7 5v4M5 7h4" }]],
  ZoomOut: [["circle", { cx: 7, cy: 7, r: 4.5 }], ["path", { d: "M10.4 10.4 13.5 13.5M5 7h4" }]],
  ShieldAlert: [["path", { d: "M8 1.5 3 3.5v4c0 3.2 2.1 5.5 5 7 2.9-1.5 5-3.8 5-7v-4zM8 5.5v3" }], dot(8, 11, 0.8)],
  ShieldOff: [["path", { d: "M8 1.5 3 3.5v4c0 3.2 2.1 5.5 5 7 2.9-1.5 5-3.8 5-7v-4zM2 2l12 12" }]],
  StickyNote: [["path", { d: "M3.5 2.5h9a1 1 0 0 1 1 1V9l-4.5 4.5h-5.5a1 1 0 0 1-1-1v-9a1 1 0 0 1 1-1zM13.5 9H10a1 1 0 0 0-1 1v3.5" }]],
  Columns2: [["rect", { x: 2, y: 3, width: 12, height: 10, rx: 1.5 }], ["path", { d: "M8 3v10" }]],
  Rows2: [["rect", { x: 2, y: 3, width: 12, height: 10, rx: 1.5 }], ["path", { d: "M2 8h12" }]],
  PanelsTopLeft: [["rect", { x: 2, y: 3, width: 12, height: 10, rx: 1.5 }], ["path", { d: "M2 6.5h12M6.5 6.5V13" }]],
  PanelRightClose: [["rect", { x: 2, y: 3, width: 12, height: 10, rx: 1.5 }], ["path", { d: "M10 3v10M7.5 6 5.5 8l2 2" }]],
  Settings2: [["path", { d: "M2.5 4.5h5.5M11.5 4.5h2M2.5 11.5h2M8 11.5h5.5" }], ["circle", { cx: 9.5, cy: 4.5, r: 1.6 }], ["circle", { cx: 6, cy: 11.5, r: 1.6 }]],
  ArrowUpFromLine: [["path", { d: "M8 11V2.5M4 6.5 8 2.5l4 4M2.5 13.5h11" }]],
  ArrowDownToLine: [["path", { d: "M8 2.5V11M4 7l4 4 4-4M2.5 13.5h11" }]],
  Replace: [["path", { d: "M8 2.5H5a1.5 1.5 0 0 0-1.5 1.5v2.5M2.5 5l1-1 1 1M11 13.5h2a1 1 0 0 0 1-1v-2a1 1 0 0 0-1-1h-2a1 1 0 0 0-1 1v2a1 1 0 0 0 1 1zM2.5 10.5h4v3h-4z" }]],
  ReplaceAll: [["path", { d: "M8 2.5H5a1.5 1.5 0 0 0-1.5 1.5v2.5M2.5 5l1-1 1 1M11 13.5h2a1 1 0 0 0 1-1v-2a1 1 0 0 0-1-1h-2a1 1 0 0 0-1 1v2a1 1 0 0 0 1 1zM2.5 10.5h4v3h-4zM10 8V6.5a1 1 0 0 1 1-1h2a1 1 0 0 1 1 1V8" }]],
  FolderSync: [["path", { d: "M7 13.5H3.5A1.5 1.5 0 0 1 2 12V4.5A1.5 1.5 0 0 1 3.5 3h2.6l1.5 1.5h4.9A1.5 1.5 0 0 1 14 6v2" }], ["path", { d: "M14 11.5a2.5 2.5 0 0 1-4.4 1.6M9 11.5a2.5 2.5 0 0 1 4.4-1.6M14 8.5v1.6h-1.6M9 14.5v-1.6h1.6" }]],
  FolderSearch: [["path", { d: "M7 13.5H3.5A1.5 1.5 0 0 1 2 12V4.5A1.5 1.5 0 0 1 3.5 3h2.6l1.5 1.5h4.9A1.5 1.5 0 0 1 14 6v1.5" }], ["circle", { cx: 11, cy: 11, r: 2.25 }], ["path", { d: "M12.7 12.7 14.5 14.5" }]],
  FilePen: [["path", { d: "M7 14.5H4.5A1.5 1.5 0 0 1 3 13V3a1.5 1.5 0 0 1 1.5-1.5H9l4 4V7M9 1.5v4h4M12.5 8.8a1.2 1.2 0 0 1 1.7 1.7L10.5 14.2l-2.3.6.6-2.3z" }]],

  // ---- the rest the app uses
  ArrowLeftRight: [["path", { d: "M2.5 5.5h11M11 3l2.5 2.5L11 8M13.5 10.5h-11M5 8l-2.5 2.5L5 13" }]],
  BarChart3: [["path", { d: "M2.5 13.5h11M4.5 13.5V8M8 13.5V3.5M11.5 13.5V6" }]],
  BookOpen: [["path", { d: "M8 4.5a3.5 3.5 0 0 0-3-1.5H2.5v9.5H5a3.5 3.5 0 0 1 3 1.5M8 4.5a3.5 3.5 0 0 1 3-1.5h2.5v9.5H11a3.5 3.5 0 0 0-3 1.5M8 4.5V14" }]],
  CalendarDays: [["rect", { x: 2, y: 3.5, width: 12, height: 10.5, rx: 1.5 }], ["path", { d: "M5 2v3M11 2v3M2 7.5h12" }], dot(5.5, 10, 0.7), dot(8, 10, 0.7), dot(10.5, 10, 0.7), dot(5.5, 12.2, 0.7), dot(8, 12.2, 0.7)],
  CircleDollarSign: [["circle", { cx: 8, cy: 8, r: 5.75 }], ["path", { d: "M10 6.2a2 1.6 0 0 0-2-1.2c-1.1 0-2 .6-2 1.4s.9 1.3 2 1.4 2 .6 2 1.4-.9 1.4-2 1.4a2 1.6 0 0 1-2-1.2M8 4v1M8 11v1" }]],
  Clock3: [["circle", { cx: 8, cy: 8, r: 5.75 }], ["path", { d: "M8 4.5V8h3" }]],
  Command: [["path", { d: "M5.5 5.5h5v5h-5zM5.5 5.5H4a2 2 0 1 1 1.5-1.5zM10.5 5.5H12a2 2 0 1 0-1.5-1.5zM5.5 10.5H4a2 2 0 1 0 1.5 1.5zM10.5 10.5H12a2 2 0 1 1-1.5 1.5z" }]],
  Database: [["path", { d: "M13.5 4c0 1.1-2.5 2-5.5 2S2.5 5.1 2.5 4s2.5-2 5.5-2 5.5.9 5.5 2zM2.5 4v8c0 1.1 2.5 2 5.5 2s5.5-.9 5.5-2V4M2.5 8c0 1.1 2.5 2 5.5 2s5.5-.9 5.5-2" }]],
  EyeOff: [["path", { d: "M2.5 2.5l11 11M6.7 6.8a1.8 1.8 0 0 0 2.5 2.5M4.4 4.5A8.2 8.2 0 0 0 1.5 8c1.3 2.6 3.7 4 6.5 4a6.6 6.6 0 0 0 2.6-.5M7 4.1A6.9 6.9 0 0 1 8 4c2.8 0 5.2 1.4 6.5 4a8.4 8.4 0 0 1-1.6 2.2" }]],
  Folder: [["path", { d: FOLDER }]],
  Gauge: [["path", { d: "M3.2 12.5a6 6 0 1 1 9.6 0M8 9.5l2.5-3.5" }], dot(8, 9.5, 0.9)],
  GitFork: [["circle", { cx: 4, cy: 3.5, r: 1.5 }], ["circle", { cx: 12, cy: 3.5, r: 1.5 }], ["circle", { cx: 8, cy: 12.5, r: 1.5 }], ["path", { d: "M4 5v1a2 2 0 0 0 2 2h4a2 2 0 0 0 2-2V5M8 8v3" }]],
  Moon: [["path", { d: "M13 9.5A5.5 5.5 0 0 1 6.5 3a5.5 5.5 0 1 0 6.5 6.5z" }]],
  Sun: [["circle", { cx: 8, cy: 8, r: 2.75 }], ["path", { d: "M8 1.5V3M8 13v1.5M1.5 8H3M13 8h1.5M3.4 3.4l1.1 1.1M11.5 11.5l1.1 1.1M3.4 12.6l1.1-1.1M11.5 4.5l1.1-1.1" }]],
  PictureInPicture2: [["path", { d: "M8 12.5H3.5A1.5 1.5 0 0 1 2 11V4.5A1.5 1.5 0 0 1 3.5 3h9A1.5 1.5 0 0 1 14 4.5V7" }], ["rect", { x: 8.5, y: 9, width: 6, height: 4.5, rx: 1 }]],
};
