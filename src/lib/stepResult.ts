/**
 * Reads the result of one agent step (a browser action, mostly) out of the
 * text a tool or sub-agent returned, so the chat can show what happened in
 * plain words instead of a block of JSON. Pure: no model calls, no I/O.
 */

export interface StepTarget {
  host: string;
  /** The path without its leading slash; "" for a site's home page. */
  path: string;
  /** The address itself, for opening it. */
  href: string;
}

export interface StepError {
  code: string | null;
  /** In plain words where the error is a known one. */
  message: string;
}

export interface StepResult {
  ok: boolean;
  /** What the step did, in plain words: "Open page", "Click", "Run script"… */
  action: string;
  /** What the agent meant the step to do, when it said so. */
  intent: string | null;
  target: StepTarget | null;
  error: StepError | null;
  /** The name of the file the step saved its output to. */
  file: string | null;
  /** That file's full path, for opening it. */
  filePath: string | null;
  screenshot: boolean;
  /** A screenshot that can be drawn directly (a data or https URL). */
  screenshotSrc: string | null;
  /** A few words for the end of the row: "Done", "Timed out after 10 s". */
  summary: string;
  /** The output as sent, prettified when it is JSON, with home folders and ids hidden. */
  raw: string;
}

export interface StepTool {
  name: string;
  input?: unknown;
  isError?: boolean;
}

type Json = Record<string, unknown>;

const FENCE = /^\s*```[\w-]*[ \t]*\r?\n([\s\S]*?)\r?\n?```\s*$/;

function unfence(text: string): string {
  return text.match(FENCE)?.[1] ?? text;
}

function parseJson(text: string): unknown {
  const body = unfence(text).trim();
  if (!body.startsWith("{") && !body.startsWith("[")) return undefined;
  try {
    return JSON.parse(body);
  } catch {
    return undefined;
  }
}

function isObject(value: unknown): value is Json {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function str(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/** JSON (also inside a code fence) pretty-printed; null for anything else. */
export function prettyJson(text: string): string | null {
  const value = parseJson(text);
  return value === undefined || value === null || typeof value !== "object" ? null : JSON.stringify(value, null, 2);
}

const WINDOWS_HOME = /\b[A-Za-z]:(\\{1,2}|\/)Users\1[^\\/"'\s]+/g;
const UNIX_HOME = /(?<![\w.\-/~])\/(?:Users|home)\/[^/\\"'\s]+/g;
const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const LONG_HEX = /\b[0-9a-f]{32,}\b/gi;

/** Shortens home folders to `~` and long ids to `…`, so a step's output shows no one's account name. */
export function redactHomePath(text: string): string {
  return text.replace(WINDOWS_HOME, "~").replace(UNIX_HOME, "~").replace(UUID, "…").replace(LONG_HEX, "…");
}

const seconds = (ms: string) => {
  const s = Number(ms) / 1000;
  return Number.isInteger(s) ? String(s) : s.toFixed(1);
};

/** Known errors, in plain words: long for the step's details, short for its row. */
const KNOWN_ERRORS: { test: RegExp; long: (m: RegExpMatchArray) => string; short: (m: RegExpMatchArray) => string }[] = [
  { test: /Navigation timeout of (\d+)\s*ms exceeded/i, long: (m) => `Page didn't finish loading within ${seconds(m[1])} seconds`, short: (m) => `Timed out after ${seconds(m[1])} s` },
  { test: /ERR_CONNECTION_TIMED_OUT/, long: () => "The site didn't respond (connection timed out)", short: () => "Connection timed out" },
  { test: /ERR_NAME_NOT_RESOLVED/, long: () => "Couldn't find the site (address not found)", short: () => "Site not found" },
  { test: /ERR_CONNECTION_REFUSED/, long: () => "The site refused the connection", short: () => "Connection refused" },
  { test: /ERR_INTERNET_DISCONNECTED/, long: () => "No internet connection", short: () => "Offline" },
  { test: /\bTimeout (\d+)\s*ms exceeded/i, long: (m) => `Timed out after ${seconds(m[1])} seconds`, short: (m) => `Timed out after ${seconds(m[1])} s` },
  { test: /\b(?:element|selector|ref)\b.*\bnot found\b|\bno (?:such )?element\b/i, long: () => "Couldn't find that element on the page", short: () => "Element not found" },
];

/** An error message in plain words where it is a known one; otherwise its first line, without the call that raised it. */
export function humanizeStepError(message: string): string {
  for (const known of KNOWN_ERRORS) {
    const m = message.match(known.test);
    if (m) return known.long(m);
  }
  const line = message.trim().split(/\r?\n/)[0] ?? "";
  const bare = line.replace(/^[\w.]+\((?:[^()]|\([^)]*\))*\):\s*/, "");
  const words = redactHomePath(bare || line);
  return words.length > 200 ? `${words.slice(0, 199)}…` : words;
}

function shortError(message: string): string {
  for (const known of KNOWN_ERRORS) {
    const m = message.match(known.test);
    if (m) return known.short(m);
  }
  return "Failed";
}

const ACTION_WORDS: [RegExp, string][] = [
  [/^(navigate|goto|go_?to|open|open_?page|open_?url|load|visit|new_?tab)$/i, "Open page"],
  [/^(back|go_?back)$/i, "Go back"],
  [/^(forward|go_?forward)$/i, "Go forward"],
  [/^(reload|refresh)$/i, "Reload"],
  [/^(click|dblclick|double_?click|tap)$/i, "Click"],
  [/^(type|fill|input|type_?text)$/i, "Type"],
  [/^(press|key|press_?key|keypress)$/i, "Press key"],
  [/^(select|select_?option)$/i, "Select"],
  [/^(hover)$/i, "Hover"],
  [/^(scroll|scroll_?to)$/i, "Scroll"],
  [/^(drag|drag_?and_?drop)$/i, "Drag"],
  [/^(script|eval|evaluate|run_?script|execute)$/i, "Run script"],
  [/^(screenshot|capture|take_?screenshot)$/i, "Take screenshot"],
  [/^(snapshot|read|read_?page|extract|get_?text|get_?content)$/i, "Read page"],
  [/^(wait|wait_?for)$/i, "Wait"],
  [/^(upload|set_?input_?files)$/i, "Upload file"],
];

function actionWords(action: string | null): string {
  if (!action) return "Step";
  const known = ACTION_WORDS.find(([test]) => test.test(action));
  if (known) return known[1];
  const spaced = action.replace(/[_-]+/g, " ").trim();
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

const URL_IN_TEXT = /https?:\/\/[^\s"'`<>)\\]+/;

function targetOf(...sources: unknown[]): StepTarget | null {
  for (const source of sources) {
    const text = str(source);
    const href = text?.match(URL_IN_TEXT)?.[0];
    if (!href) continue;
    try {
      const url = new URL(href);
      if (!url.hostname) continue;
      return { host: url.hostname.replace(/^www\./, ""), path: url.pathname.replace(/^\/+|\/+$/g, ""), href: url.href };
    } catch {
      // Not a usable URL; try the next source.
    }
  }
  return null;
}

function errorOf(value: unknown): StepError | null {
  if (isObject(value)) {
    const message = str(value.message) ?? str(value.error) ?? str(value.reason);
    const code = str(value.code) ?? str(value.name);
    if (!message && !code) return null;
    return { code, message: message ? humanizeStepError(message) : code! };
  }
  const message = str(value);
  return message ? { code: null, message: humanizeStepError(message) } : null;
}

function rawErrorText(value: unknown): string {
  if (isObject(value)) return str(value.message) ?? str(value.error) ?? str(value.reason) ?? "";
  return str(value) ?? "";
}

function baseName(path: string | null): string | null {
  return path ? path.split(/[\\/]/).filter(Boolean).pop() ?? null : null;
}

function screenshotSrcOf(json: Json): string | null {
  for (const key of ["screenshot", "screenshot_url", "screenshotUrl", "image"]) {
    const value = str(json[key]);
    if (value && (/^data:image\/(png|jpe?g|webp|gif);base64,/i.test(value) || /^https:\/\//i.test(value))) return value;
  }
  return null;
}

const TERMINALX_BROWSER_TOOL = /(?:^|__|\.)browser_(navigate|interact|screenshot|snapshot|eval|inspect|tabs)$/;

function terminalxAction(tool: string, input: Json): string {
  if (tool === "navigate") return actionWords(str(input.action) ?? "goto");
  if (tool === "interact") return actionWords(str(input.action));
  if (tool === "screenshot") return "Take screenshot";
  if (tool === "snapshot") return "Read page";
  if (tool === "eval") return "Run script";
  if (tool === "inspect") return "Inspect page";
  return "Browser tabs";
}

function build(parts: Omit<StepResult, "summary" | "raw">, rawText: string, errorText: string): StepResult {
  const summary = parts.ok ? (parts.screenshot || parts.action === "Take screenshot" ? "Screenshot taken" : "Done") : shortError(errorText);
  return { ...parts, summary, raw: redactHomePath(prettyJson(rawText) ?? rawText.trim()) };
}

/**
 * The step a tool or sub-agent result describes, or null for any other
 * output. Recognises an Antigravity-style browser step (`ok`, `action`,
 * `intent`, `error`, `saved_to`, `has_screenshot`), also inside a ```json
 * fence; any JSON object with `ok: false` and an `error`; and the result of
 * one of TerminalX's own `browser_*` tools, given `tool`.
 */
export function parseStepResult(text: string | null | undefined, tool?: StepTool): StepResult | null {
  if (!text?.trim()) return null;
  const parsed = parseJson(text);
  const json = isObject(parsed) ? parsed : null;
  const input = isObject(tool?.input) ? tool!.input : {};
  const browserTool = tool?.name.match(TERMINALX_BROWSER_TOOL)?.[1];

  if (browserTool) {
    const failed = !!tool?.isError || json?.ok === false || (json != null && json.error != null && json.error !== false);
    const errorSource = json?.error ?? (failed ? (json ? str(json.message) : text) : null);
    const errorText = rawErrorText(errorSource);
    return build({
      ok: !failed,
      action: terminalxAction(browserTool, input),
      intent: str(input.intent) ?? str(input.description),
      target: targetOf(input.url, json?.url, errorText),
      error: failed ? errorOf(errorSource) ?? { code: null, message: "The browser step failed" } : null,
      file: null,
      filePath: null,
      screenshot: browserTool === "screenshot" && !failed,
      screenshotSrc: json ? screenshotSrcOf(json) : null,
    }, text, errorText);
  }

  if (!json || typeof json.ok !== "boolean") return null;
  const stepShaped = str(json.action) != null || str(json.intent) != null || str(json.saved_to) != null || typeof json.has_screenshot === "boolean";
  const failedWithError = json.ok === false && json.error != null && json.error !== false;
  if (!stepShaped && !failedWithError) return null;

  const errorText = rawErrorText(json.error);
  const action = /\bpage\.goto\(/.test(errorText) ? "Open page" : actionWords(str(json.action));
  const savedTo = str(json.saved_to) ?? str(json.savedTo);
  return build({
    ok: json.ok,
    action,
    intent: str(json.intent),
    target: targetOf(json.url, isObject(json.input) ? json.input.url : null, errorText, json.intent),
    error: json.ok ? null : errorOf(json.error) ?? { code: null, message: "The step failed" },
    file: baseName(savedTo),
    filePath: savedTo,
    screenshot: json.has_screenshot === true,
    screenshotSrc: screenshotSrcOf(json),
  }, text, errorText);
}
