import { isShell, shellCommandInput } from "./shellCommand";
import type { Transcript, Turn, WorkItem } from "./transcript";
import {
  CODEX_FILE_CITATION_OPEN,
  codexFileCitationLabel,
  codexFileCitationParts,
  matchCodexFileCitation,
} from "@terminalx/portable/codexCitations";

export interface ChatSearchOptions {
  matchCase: boolean;
  includeToolOutput: boolean;
}

export interface SearchSection {
  id: string;
  turnKey: string;
  text: string;
  tool: boolean;
  /** Disclosure names, qualified by turn, to reveal while this result is selected. */
  disclosures: string[];
}

export interface ChatMatch {
  section: SearchSection;
  /** Occurrence within this section, in reading order. */
  occurrence: number;
  from: number;
  to: number;
}

/** Bound allocations for very broad queries in multi-megabyte tool logs, as the file finder does. */
export const MAX_CHAT_MATCHES = 10_000;

export const searchId = (turn: string, part: string) => `chat-find:${encodeURIComponent(turn)}:${encodeURIComponent(part)}`;
// Collapse only runs of 2+ whitespace chars or any non-ASCII-space whitespace,
// avoiding per-word array allocation on already-spaced prose.
const WHITESPACE_RUN = /\s{2,}|[^\S ]/g;

export const searchText = (text: string) => {
  if (!text) return "";
  const normalized = text.replace(WHITESPACE_RUN, " ");
  // Force V8 to materialize any ConsString tree during indexing rather than on first search.
  if (normalized !== text && normalized.length > 0) normalized.indexOf("\u0000");
  return normalized;
};

// ASCII punctuation table per CommonMark §2.4, for O(1) escape and flanking checks.
const IS_ASCII_PUNCT = new Uint8Array(128);
for (const ch of "!\"#$%&'()*+,-./:;<=>?@[\\]^_`{|}~") {
  IS_ASCII_PUNCT[ch.charCodeAt(0)] = 1;
}
// Lookup table for characters that can initiate inline Markdown syntax.
const IS_INLINE_SPECIAL = new Uint8Array(128);
for (const ch of "\\`*_~[]!<&:") {
  IS_INLINE_SPECIAL[ch.charCodeAt(0)] = 1;
}
const UNICODE_PUNCT = /[\p{P}\p{S}]/u;

// Common HTML5 named character references encountered in Markdown prose.
const NAMED_ENTITIES: Record<string, string> = {
  amp: "&", AMP: "&",
  lt: "<", LT: "<",
  gt: ">", GT: ">",
  quot: "\"", QUOT: "\"",
  apos: "'",
  nbsp: "\u00A0", ensp: "\u2002", emsp: "\u2003", thinsp: "\u2009", zwnj: "\u200C", zwj: "\u200D",
  ndash: "\u2013", mdash: "\u2014", hellip: "\u2026",
  lsquo: "\u2018", rsquo: "\u2019", ldquo: "\u201C", rdquo: "\u201D",
  laquo: "\u00AB", raquo: "\u00BB", lsaquo: "\u2039", rsaquo: "\u203A", sbquo: "\u201A", bdquo: "\u201E",
  bull: "\u2022", middot: "\u00B7", sdot: "\u22C5", prime: "\u2032", Prime: "\u2033", shy: "\u00AD",
  iexcl: "\u00A1", iquest: "\u00BF", dagger: "\u2020", Dagger: "\u2021", permil: "\u2030",
  copy: "\u00A9", COPY: "\u00A9", reg: "\u00AE", REG: "\u00AE", trade: "\u2122", TRADE: "\u2122",
  sect: "\u00A7", para: "\u00B6", deg: "\u00B0", cent: "\u00A2", pound: "\u00A3", euro: "\u20AC", yen: "\u00A5", curren: "\u00A4", brvbar: "\u00A6",
  times: "\u00D7", divide: "\u00F7", plusmn: "\u00B1", minus: "\u2212",
  ne: "\u2260", le: "\u2264", ge: "\u2265", approx: "\u2248", equiv: "\u2261", infin: "\u221E",
  sum: "\u2211", prod: "\u220F", radic: "\u221A", micro: "\u00B5",
  frac12: "\u00BD", frac14: "\u00BC", frac34: "\u00BE", sup1: "\u00B9", sup2: "\u00B2", sup3: "\u00B3",
  not: "\u00AC", and: "\u2227", or: "\u2228", empty: "\u2205", isin: "\u2208", notin: "\u2209",
  sub: "\u2282", sup: "\u2283", cap: "\u2229", cup: "\u222A", forall: "\u2200", exist: "\u2203", part: "\u2202", nabla: "\u2207",
  larr: "\u2190", rarr: "\u2192", uarr: "\u2191", darr: "\u2193", harr: "\u2194",
  lArr: "\u21D0", rArr: "\u21D2", uArr: "\u21D1", dArr: "\u21D3", hArr: "\u21D4", crarr: "\u21B5",
};

const URI_AUTOLINK = /^<([A-Za-z][A-Za-z0-9+.-]{1,31}:[^\s<>]*)>/;
const EMAIL_AUTOLINK = /^<([A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*)>/;
const INLINE_HTML_TAG = /^<(?:\/[A-Za-z][A-Za-z0-9-]*[ \t\r\n]*|[A-Za-z][A-Za-z0-9-]*(?:[ \t\r\n]+[A-Za-z_:][\w:.-]*(?:[ \t\r\n]*=[ \t\r\n]*(?:[^\s"'=<>`]+|'[^']*'|"[^"]*"))?)*[ \t\r\n]*\/?|![A-Z]+[ \t\r\n]+[^>]*|\?[\s\S]*?\?|!\[CDATA\[[\s\S]*?\]\])>/;
const TABLE_DELIMITER_ROW = /^[ \t]*\|?(?:[ \t]*:?-+:?[ \t]*\|)*[ \t]*:?-+:?[ \t]*\|?[ \t]*$/;
const SETEXT_UNDERLINE = /^[ ]{0,3}(?:=+|-+)[ \t]*$/;
const LINK_DEF_LINE = /^[ ]{0,3}\[([^\]]+)\]:[ \t]*(?:\S.*)?$/;
const HTML_BLOCK_OPEN = /^[ ]{0,3}<(?:(script|pre|style|textarea)(?:[ \t\r\n>]|$)|(address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|search|section|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul)(?:[ \t\r\n/>]|$)|\/(?:address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|search|section|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul)(?:[ \t\r\n>]|$))/i;

function isAsciiPunct(code: number): boolean {
  return code < 128 && IS_ASCII_PUNCT[code] === 1;
}

function isWhitespaceCode(code: number): boolean {
  if (code <= 32) return code === 32 || code === 9 || code === 10 || code === 13 || code === 12;
  return code === 0x00A0 || code === 0x1680 || (code >= 0x2000 && code <= 0x200A) || code === 0x2028 || code === 0x2029 || code === 0x202F || code === 0x205F || code === 0x3000 || code === 0xFEFF;
}

function isPunctBefore(text: string, index: number): boolean {
  if (index <= 0) return false;
  const code = text.charCodeAt(index - 1);
  if (code < 128) return IS_ASCII_PUNCT[code] === 1;
  // Combine surrogate pairs so symbols like emoji are classified accurately.
  if (code >= 0xDC00 && code <= 0xDFFF && index >= 2) {
    return UNICODE_PUNCT.test(text.slice(index - 2, index));
  }
  return UNICODE_PUNCT.test(text[index - 1]);
}

function isPunctAfter(text: string, index: number): boolean {
  if (index >= text.length) return false;
  const code = text.charCodeAt(index);
  if (code < 128) return IS_ASCII_PUNCT[code] === 1;
  if (code >= 0xD800 && code <= 0xDBFF && index + 1 < text.length) {
    return UNICODE_PUNCT.test(text.slice(index, index + 2));
  }
  return UNICODE_PUNCT.test(text[index]);
}

function normalizeLabel(label: string): string {
  return label.trim().replace(/\s+/g, " ").toLowerCase();
}

function decodeEntity(text: string, start: number): { value: string; end: number } | null {
  const maxEnd = Math.min(text.length, start + 34);
  const semi = text.indexOf(";", start + 2);
  if (semi < 0 || semi >= maxEnd) return null;
  if (text.charCodeAt(start + 1) === 35 /* # */) {
    const next = text.charCodeAt(start + 2);
    let cp = NaN;
    if (next === 120 /* x */ || next === 88 /* X */) {
      const hex = text.slice(start + 3, semi);
      if (hex.length >= 1 && hex.length <= 6 && /^[0-9a-fA-F]+$/.test(hex)) {
        cp = parseInt(hex, 16);
      }
    } else {
      const dec = text.slice(start + 2, semi);
      if (dec.length >= 1 && dec.length <= 7 && /^[0-9]+$/.test(dec)) {
        cp = parseInt(dec, 10);
      }
    }
    if (Number.isNaN(cp)) return null;
    if (cp === 0 || cp > 0x10FFFF || (cp >= 0xD800 && cp <= 0xDFFF)) {
      return { value: "\uFFFD", end: semi + 1 };
    }
    return { value: String.fromCodePoint(cp), end: semi + 1 };
  }
  const name = text.slice(start + 1, semi);
  const decoded = Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, name) ? NAMED_ENTITIES[name] : undefined;
  return decoded !== undefined ? { value: decoded, end: semi + 1 } : null;
}

interface Delimiter {
  char: string;
  count: number;
  origCount: number;
  tokenIndex: number;
  canOpen: boolean;
  canClose: boolean;
  prev: number;
  next: number;
  removed: boolean;
}

interface Bracket {
  tokenIndex: number;
  textPos: number;
  isImage: boolean;
  active: boolean;
  delimHead: number;
  citationStart: number;
}

/**
 * CommonMark Appendix A emphasis/strong/strikethrough resolution in linear time.
 * Uses linked indices and per-closer bottom pointers so unmatched delimiters
 * never cause quadratic rescans.
 */
function processEmphasis(tokens: string[], delims: Delimiter[], bottomIndex: number): void {
  let openersBottom: Map<string, number> | null = null;
  let closerIdx = bottomIndex >= 0 ? (delims[bottomIndex]?.next ?? -1) : (delims.length > 0 ? 0 : -1);
  while (closerIdx !== -1 && closerIdx < delims.length) {
    const closer = delims[closerIdx];
    if (closer.removed || !closer.canClose) {
      closerIdx = closer.next;
      continue;
    }
    const key = openersBottom ? `${closer.char}:${closer.origCount % 3}:${closer.canOpen ? 1 : 0}` : "";
    const minIdx = openersBottom ? (openersBottom.get(key) ?? bottomIndex) : bottomIndex;
    let openerIdx = closer.prev;
    let found = false;
    while (openerIdx !== -1 && openerIdx > minIdx) {
      const opener = delims[openerIdx];
      if (!opener.removed && opener.canOpen && opener.char === closer.char) {
        if (closer.char === "~") {
          if (opener.count === closer.count) {
            found = true;
            break;
          }
        } else {
          // CommonMark rule of 3 for intraword flanking delimiters.
          const oddMatch = (opener.canClose || closer.canOpen)
            && closer.origCount % 3 !== 0
            && (opener.origCount + closer.origCount) % 3 === 0;
          if (!oddMatch) {
            found = true;
            break;
          }
        }
      }
      openerIdx = opener.prev;
    }
    if (!found) {
      if (!openersBottom) openersBottom = new Map();
      openersBottom.set(`${closer.char}:${closer.origCount % 3}:${closer.canOpen ? 1 : 0}`, closer.prev);
      if (!closer.canOpen) {
        removeDelimiter(delims, closerIdx);
      }
      closerIdx = closer.next;
      continue;
    }
    const opener = delims[openerIdx];
    const use = closer.char === "~" ? opener.count : (opener.count >= 2 && closer.count >= 2 ? 2 : 1);
    opener.count -= use;
    closer.count -= use;
    tokens[opener.tokenIndex] = opener.count > 0 ? opener.char.repeat(opener.count) : "";
    tokens[closer.tokenIndex] = closer.count > 0 ? closer.char.repeat(closer.count) : "";
    // Remove all delimiters strictly between opener and closer.
    let between = opener.next;
    while (between !== -1 && between !== closerIdx) {
      const next = delims[between].next;
      removeDelimiter(delims, between);
      between = next;
    }
    if (opener.count === 0) removeDelimiter(delims, openerIdx);
    if (closer.count === 0) {
      const next = closer.next;
      removeDelimiter(delims, closerIdx);
      closerIdx = next;
    }
  }
  // Remove remaining delimiters above bottomIndex (so a link's inner delimiters never leak outside).
  let curr = bottomIndex >= 0 ? (delims[bottomIndex]?.next ?? -1) : (delims.length > 0 ? 0 : -1);
  while (curr !== -1 && curr < delims.length) {
    const next = delims[curr].next;
    removeDelimiter(delims, curr);
    curr = next;
  }
}

function removeDelimiter(delims: Delimiter[], index: number): void {
  const node = delims[index];
  if (!node || node.removed) return;
  node.removed = true;
  if (node.prev !== -1) delims[node.prev].next = node.next;
  if (node.next !== -1) delims[node.next].prev = node.prev;
}

/** Parse `(destination "optional title")` starting at `(`; returns end offset or -1. */
function parseInlineLinkTail(text: string, parenPos: number, lastCloseParen: number, failedQuotes: Set<number> | null): { end: number; failedQuote: number } {
  if (parenPos >= lastCloseParen) return { end: -1, failedQuote: 0 };
  const len = text.length;
  let j = parenPos + 1;
  const skipWs = (): boolean => {
    let sawSpace = false;
    let sawNewline = false;
    while (j < len) {
      const c = text.charCodeAt(j);
      if (c === 32 || c === 9) { sawSpace = true; j++; }
      else if (c === 10 && !sawNewline) { sawSpace = true; sawNewline = true; j++; }
      else break;
    }
    return sawSpace;
  };
  skipWs();
  if (j < len && text.charCodeAt(j) === 41 /* ) */) return { end: j + 1, failedQuote: 0 };

  // Destination
  let hasDest = false;
  if (j < len && text.charCodeAt(j) === 60 /* < */) {
    j++;
    let closed = false;
    while (j < len) {
      const c = text.charCodeAt(j);
      if (c === 62 /* > */) { j++; closed = true; break; }
      if (c === 60 /* < */ || c === 10 || c === 13) return { end: -1, failedQuote: 0 };
      if (c === 92 /* \ */ && j + 1 < len && isAsciiPunct(text.charCodeAt(j + 1))) { j += 2; continue; }
      j++;
    }
    if (!closed) return { end: -1, failedQuote: 0 };
    hasDest = true;
  } else {
    const destStart = j;
    let depth = 0;
    while (j < len) {
      const c = text.charCodeAt(j);
      if (c <= 32 || c === 127) break;
      if (c === 92 /* \ */ && j + 1 < len && isAsciiPunct(text.charCodeAt(j + 1))) { j += 2; continue; }
      if (c === 40 /* ( */) {
        depth++;
        if (depth > 32) return { end: -1, failedQuote: 0 };
        j++;
        continue;
      }
      if (c === 41 /* ) */) {
        if (depth === 0) break;
        depth--;
        j++;
        continue;
      }
      j++;
    }
    if (depth !== 0) return { end: -1, failedQuote: 0 };
    hasDest = j > destStart;
  }

  const sawSep = skipWs();
  if (j < len && text.charCodeAt(j) === 41 /* ) */) return { end: j + 1, failedQuote: 0 };

  // Optional title
  if ((sawSep || !hasDest) && j < len) {
    const openCh = text.charCodeAt(j);
    if (openCh === 34 /* " */ || openCh === 39 /* ' */ || openCh === 40 /* ( */) {
      const closeCh = openCh === 40 ? 41 : openCh;
      if (failedQuotes?.has(closeCh)) return { end: -1, failedQuote: 0 };
      j++;
      let closed = false;
      while (j < len) {
        const c = text.charCodeAt(j);
        if (c === closeCh) { j++; closed = true; break; }
        if (openCh === 40 && c === 40) return { end: -1, failedQuote: 0 };
        if (c === 10 && j + 1 < len && text.charCodeAt(j + 1) === 10) return { end: -1, failedQuote: 0 };
        if (c === 92 /* \ */ && j + 1 < len && isAsciiPunct(text.charCodeAt(j + 1))) { j += 2; continue; }
        j++;
      }
      if (!closed) {
        return { end: -1, failedQuote: j === len ? closeCh : 0 };
      }
      skipWs();
    }
  }
  return { end: j < len && text.charCodeAt(j) === 41 /* ) */ ? j + 1 : -1, failedQuote: 0 };
}

/** Parse `[ref]` starting at `[`; returns `{ label, end }` or null. */
function parseRefLabel(text: string, openPos: number): { label: string; end: number } | null {
  if (openPos >= text.length || text.charCodeAt(openPos) !== 91 /* [ */) return null;
  const maxEnd = Math.min(text.length, openPos + 1002);
  let j = openPos + 1;
  while (j < maxEnd) {
    const c = text.charCodeAt(j);
    if (c === 93 /* ] */) return { label: text.slice(openPos + 1, j), end: j + 1 };
    if (c === 91 /* [ */) return null;
    if (c === 92 /* \ */ && j + 1 < maxEnd && isAsciiPunct(text.charCodeAt(j + 1))) { j += 2; continue; }
    j++;
  }
  return null;
}

/** Extract visible search text from an inline Markdown span in linear time. */
function extractInline(text: string, definitions: ReadonlySet<string> | null): string {
  const len = text.length;
  if (len === 0) return "";

  // Zero-allocation fast path for plain text/table cells with no inline Markdown characters.
  let i = 0;
  for (; i < len; i++) {
    const c = text.charCodeAt(i);
    if (c < 128 && IS_INLINE_SPECIAL[c] === 1) break;
  }
  if (i === len) return text;

  const tokens: string[] = [];
  let delims: Delimiter[] | null = null;
  let delimTail = -1;
  let brackets: Bracket[] | null = null;
  let pendingCitations: { tokenIndex: number; raw: string }[] | null = null;

  // O(N) backtick matching: track lengths with no closing run, and switch to an
  // indexed map if an adversarial input causes repeated misses.
  let failedBacktickLens: Set<number> | null = null;
  let backtickMisses = 0;
  let backtickIndex: Map<number, number[]> | null = null;
  let backtickCursors: Map<number, number> | null = null;
  let lastCloseParen = -2;
  let failedQuotes: Set<number> | null = null;

  let plainStart = 0;

  while (i < len) {
    const c = text.charCodeAt(i);
    if (c >= 128 || IS_INLINE_SPECIAL[c] === 0) {
      i++;
      continue;
    }

    // Backslash escape or hard line break
    if (c === 92 /* \ */) {
      if (i + 1 < len) {
        const next = text.charCodeAt(i + 1);
        if (isAsciiPunct(next)) {
          if (i > plainStart) tokens.push(text.slice(plainStart, i));
          tokens.push(text[i + 1]);
          i += 2;
          plainStart = i;
          continue;
        }
        if (next === 10 /* \n */) {
          if (i > plainStart) tokens.push(text.slice(plainStart, i));
          tokens.push(" ");
          i += 2;
          plainStart = i;
          continue;
        }
      }
      i++;
      continue;
    }

    // Inline code span
    if (c === 96 /* ` */) {
      if (i > plainStart) tokens.push(text.slice(plainStart, i));
      let end = i + 1;
      while (end < len && text.charCodeAt(end) === 96) end++;
      const runLen = end - i;
      let closeStart = -1;
      if (!failedBacktickLens?.has(runLen)) {
        if (backtickIndex) {
          const list = backtickIndex.get(runLen);
          if (list) {
            let cursor = backtickCursors!.get(runLen) ?? 0;
            while (cursor < list.length && list[cursor] < end) cursor++;
            backtickCursors!.set(runLen, cursor);
            if (cursor < list.length) closeStart = list[cursor];
          }
        } else {
          let pos = end;
          while (pos < len) {
            const hit = text.indexOf("`", pos);
            if (hit < 0) break;
            let hitEnd = hit + 1;
            while (hitEnd < len && text.charCodeAt(hitEnd) === 96) hitEnd++;
            if (hitEnd - hit === runLen) { closeStart = hit; break; }
            pos = hitEnd;
          }
          if (closeStart < 0) {
            (failedBacktickLens ??= new Set()).add(runLen);
            backtickMisses++;
            if (backtickMisses === 8) {
              backtickIndex = new Map();
              backtickCursors = new Map();
              let p = end;
              while (p < len) {
                const hit = text.indexOf("`", p);
                if (hit < 0) break;
                let hitEnd = hit + 1;
                while (hitEnd < len && text.charCodeAt(hitEnd) === 96) hitEnd++;
                const rLen = hitEnd - hit;
                let arr = backtickIndex.get(rLen);
                if (!arr) { arr = []; backtickIndex.set(rLen, arr); }
                arr.push(hit);
                p = hitEnd;
              }
            }
          }
        }
      }
      if (closeStart >= 0) {
        let content = text.slice(end, closeStart);
        if (content.length >= 2) {
          const first = content.charCodeAt(0);
          const last = content.charCodeAt(content.length - 1);
          if ((first === 32 || first === 10) && (last === 32 || last === 10)) {
            let allSpaces = true;
            for (let k = 0; k < content.length; k++) {
              const ch = content.charCodeAt(k);
              if (ch !== 32 && ch !== 10) { allSpaces = false; break; }
            }
            if (!allSpaces) content = content.slice(1, -1);
          }
        }
        tokens.push(content);
        i = closeStart + runLen;
        plainStart = i;
        continue;
      }
      tokens.push(text.slice(i, end));
      i = end;
      plainStart = i;
      continue;
    }

    // Codex file citation
    if (c === 58 /* : */) {
      if (text.startsWith(CODEX_FILE_CITATION_OPEN, i)) {
        const match = matchCodexFileCitation(text, i);
        if (match) {
          if (i > plainStart) tokens.push(text.slice(plainStart, i));
          const raw = text.slice(i, match.end);
          const tokenIndex = tokens.length;
          tokens.push(codexFileCitationLabel(match.citation));
          // If this citation turns out to be inside a link label, remark keeps it raw.
          if (brackets) {
            for (let b = brackets.length - 1; b >= 0; b--) {
              if (!brackets[b].isImage && brackets[b].active) {
                (pendingCitations ??= []).push({ tokenIndex, raw });
                break;
              }
            }
          }
          i = match.end;
          plainStart = i;
          continue;
        }
      }
      i++;
      continue;
    }

    // Emphasis / strong / strikethrough delimiters
    if (c === 42 /* * */ || c === 95 /* _ */ || c === 126 /* ~ */) {
      if (i > plainStart) tokens.push(text.slice(plainStart, i));
      let end = i + 1;
      while (end < len && text.charCodeAt(end) === c) end++;
      const count = end - i;
      const tokenIndex = tokens.length;
      tokens.push(text.slice(i, end));
      if (c !== 126 || count <= 2) {
        const beforeWs = i === 0 || isWhitespaceCode(text.charCodeAt(i - 1));
        const afterWs = end === len || isWhitespaceCode(text.charCodeAt(end));
        const beforePunct = isPunctBefore(text, i);
        const afterPunct = isPunctAfter(text, end);
        const leftFlanking = !afterWs && (!afterPunct || beforeWs || beforePunct);
        const rightFlanking = !beforeWs && (!beforePunct || afterWs || afterPunct);
        const canOpen = c === 95 ? leftFlanking && (!rightFlanking || beforePunct) : leftFlanking;
        const canClose = c === 95 ? rightFlanking && (!leftFlanking || afterPunct) : rightFlanking;
        if (canOpen || canClose) {
          const list = delims ?? (delims = []);
          const idx = list.length;
          const prev = delimTail;
          list.push({ char: text[i], count, origCount: count, tokenIndex, canOpen, canClose, prev, next: -1, removed: false });
          if (prev !== -1) list[prev].next = idx;
          delimTail = idx;
        }
      }
      i = end;
      plainStart = i;
      continue;
    }

    // Image opener ![
    if (c === 33 /* ! */) {
      if (i + 1 < len && text.charCodeAt(i + 1) === 91 /* [ */) {
        if (i > plainStart) tokens.push(text.slice(plainStart, i));
        const tokenIndex = tokens.length;
        tokens.push("![");
        (brackets ??= []).push({ tokenIndex, textPos: i, isImage: true, active: true, delimHead: delimTail, citationStart: pendingCitations?.length ?? 0 });
        i += 2;
        plainStart = i;
        continue;
      }
      i++;
      continue;
    }

    // Link opener [
    if (c === 91 /* [ */) {
      if (i > plainStart) tokens.push(text.slice(plainStart, i));
      const tokenIndex = tokens.length;
      tokens.push("[");
      (brackets ??= []).push({ tokenIndex, textPos: i, isImage: false, active: true, delimHead: delimTail, citationStart: pendingCitations?.length ?? 0 });
      i++;
      plainStart = i;
      continue;
    }

    // Link / image closer ]
    if (c === 93 /* ] */) {
      if (!brackets || brackets.length === 0) {
        i++;
        continue;
      }
      if (i > plainStart) tokens.push(text.slice(plainStart, i));
      const opener = brackets.pop()!;
      if (!opener.active) {
        tokens.push("]");
        i++;
        plainStart = i;
        continue;
      }

      let matchedEnd = -1;
      if (i + 1 < len && text.charCodeAt(i + 1) === 40 /* ( */) {
        if (lastCloseParen === -2) lastCloseParen = text.lastIndexOf(")");
        const res = parseInlineLinkTail(text, i + 1, lastCloseParen, failedQuotes);
        if (res.failedQuote !== 0) (failedQuotes ??= new Set()).add(res.failedQuote);
        matchedEnd = res.end;
      } else if (definitions !== null) {
        if (i + 1 < len && text.charCodeAt(i + 1) === 91 /* [ */) {
          const ref = parseRefLabel(text, i + 1);
          if (ref) {
            const label = ref.label.length > 0 ? ref.label : text.slice(opener.textPos + (opener.isImage ? 2 : 1), i);
            if (definitions.has(normalizeLabel(label))) matchedEnd = ref.end;
          }
        } else {
          const label = text.slice(opener.textPos + (opener.isImage ? 2 : 1), i);
          if (definitions.has(normalizeLabel(label))) matchedEnd = i + 1;
        }
      }

      if (matchedEnd >= 0) {
        if (opener.isImage) {
          tokens.length = opener.tokenIndex;
          if (delims) {
            let tail = opener.delimHead;
            while (tail !== -1 && delims[tail].removed) tail = delims[tail].prev;
            if (tail !== -1) {
              let cur = delims[tail].next;
              while (cur !== -1) {
                const next = delims[cur].next;
                delims[cur].removed = true;
                cur = next;
              }
              delims[tail].next = -1;
            } else {
              for (let d = 0; d < delims.length; d++) delims[d].removed = true;
            }
            delimTail = tail;
          }
          if (pendingCitations) pendingCitations.length = opener.citationStart;
        } else {
          if (delims && delims.length > 0) processEmphasis(tokens, delims, opener.delimHead);
          tokens[opener.tokenIndex] = "";
          // Citations nested inside a link stay literal raw text (matching remarkCodexFileCitations).
          if (pendingCitations) {
            for (let k = opener.citationStart; k < pendingCitations.length; k++) {
              const cit = pendingCitations[k];
              if (cit.tokenIndex > opener.tokenIndex && cit.tokenIndex < tokens.length) {
                tokens[cit.tokenIndex] = cit.raw;
              }
            }
            pendingCitations.length = opener.citationStart;
          }
          // Links cannot contain other links.
          for (let b = 0; b < brackets.length; b++) {
            if (!brackets[b].isImage) brackets[b].active = false;
          }
        }
        i = matchedEnd;
        plainStart = i;
        continue;
      }

      tokens.push("]");
      i++;
      plainStart = i;
      continue;
    }

    // Autolinks, HTML comments, and inline HTML tags
    if (c === 60 /* < */) {
      if (text.startsWith("<!--", i)) {
        const endComment = text.indexOf("-->", i + 4);
        if (endComment >= 0) {
          if (i > plainStart) tokens.push(text.slice(plainStart, i));
          i = endComment + 3;
          plainStart = i;
          continue;
        }
      }
      const closeAngle = text.indexOf(">", i + 1);
      if (closeAngle > i + 1) {
        const slice = text.slice(i, closeAngle + 1);
        const uri = URI_AUTOLINK.exec(slice);
        if (uri) {
          if (i > plainStart) tokens.push(text.slice(plainStart, i));
          tokens.push(uri[1]);
          i = closeAngle + 1;
          plainStart = i;
          continue;
        }
        const email = EMAIL_AUTOLINK.exec(slice);
        if (email) {
          if (i > plainStart) tokens.push(text.slice(plainStart, i));
          tokens.push(email[1]);
          i = closeAngle + 1;
          plainStart = i;
          continue;
        }
        if (INLINE_HTML_TAG.test(slice)) {
          if (i > plainStart) tokens.push(text.slice(plainStart, i));
          i = closeAngle + 1;
          plainStart = i;
          continue;
        }
      }
      i++;
      continue;
    }

    // HTML character reference
    if (c === 38 /* & */) {
      const entity = decodeEntity(text, i);
      if (entity) {
        if (i > plainStart) tokens.push(text.slice(plainStart, i));
        tokens.push(entity.value);
        i = entity.end;
        plainStart = i;
        continue;
      }
      i++;
      continue;
    }

    i++;
  }

  if (len > plainStart) tokens.push(text.slice(plainStart, len));
  if (delims && delims.length > 0) {
    processEmphasis(tokens, delims, -1);
  }
  return tokens.join("");
}

/** Check if a line (after stripping blockquote markers) is a thematic break (`---`, `***`, `___`). */
function isThematicBreak(line: string): boolean {
  let i = 0;
  const len = line.length;
  while (i < len && i < 3 && line.charCodeAt(i) === 32) i++;
  if (i >= len) return false;
  const ch = line.charCodeAt(i);
  if (ch !== 45 /* - */ && ch !== 42 /* * */ && ch !== 95 /* _ */) return false;
  let count = 0;
  for (; i < len; i++) {
    const c = line.charCodeAt(i);
    if (c === ch) count++;
    else if (c !== 32 && c !== 9) return false;
  }
  return count >= 3;
}

/** Detect an opening code fence (` ``` ` or `~~~`); returns `{ char, len, indent }` or null. */
function matchOpeningFence(line: string): { char: number; len: number; indent: number } | null {
  let i = 0;
  const len = line.length;
  while (i < len && i < 3 && line.charCodeAt(i) === 32) i++;
  if (i >= len) return null;
  const ch = line.charCodeAt(i);
  if (ch !== 96 /* ` */ && ch !== 126 /* ~ */) return null;
  let end = i;
  while (end < len && line.charCodeAt(end) === ch) end++;
  const fenceLen = end - i;
  if (fenceLen < 3) return null;
  // Backtick fences cannot contain backticks in their info string.
  if (ch === 96 && line.indexOf("`", end) >= 0) return null;
  return { char: ch, len: fenceLen, indent: i };
}

function isClosingFence(line: string, fenceChar: number, fenceLen: number): boolean {
  let i = 0;
  const len = line.length;
  while (i < len && i < 3 && line.charCodeAt(i) === 32) i++;
  let count = 0;
  while (i < len && line.charCodeAt(i) === fenceChar) { count++; i++; }
  if (count < fenceLen) return false;
  while (i < len) {
    const c = line.charCodeAt(i);
    if (c !== 32 && c !== 9) return false;
    i++;
  }
  return true;
}

/** Strip up to `maxDepth` leading `>` blockquote markers from a line, returning the remainder and depth. */
function stripBlockquotes(line: string, maxDepth = Infinity): { rest: string; depth: number } {
  let i = 0;
  let depth = 0;
  const len = line.length;
  while (i < len && depth < maxDepth) {
    let spaces = 0;
    while (i + spaces < len && spaces < 3 && line.charCodeAt(i + spaces) === 32) spaces++;
    if (i + spaces < len && line.charCodeAt(i + spaces) === 62 /* > */) {
      i += spaces + 1;
      if (i < len && (line.charCodeAt(i) === 32 || line.charCodeAt(i) === 9)) i++;
      depth++;
    } else {
      break;
    }
  }
  return { rest: depth > 0 ? line.slice(i) : line, depth };
}

/** Strip ATX heading `#` markers if this line is an ATX heading; returns content or null. */
function stripAtxHeading(line: string): string | null {
  let i = 0;
  const len = line.length;
  while (i < len && i < 3 && line.charCodeAt(i) === 32) i++;
  let hashes = 0;
  while (i < len && line.charCodeAt(i) === 35 /* # */ && hashes < 7) { hashes++; i++; }
  if (hashes === 0 || hashes > 6) return null;
  if (i < len && line.charCodeAt(i) !== 32 && line.charCodeAt(i) !== 9) return null;
  while (i < len && (line.charCodeAt(i) === 32 || line.charCodeAt(i) === 9)) i++;
  let end = len;
  while (end > i && (line.charCodeAt(end - 1) === 32 || line.charCodeAt(end - 1) === 9)) end--;
  // Optional closing sequence of `#` preceded by space/tab (or whole remaining heading).
  let close = end;
  while (close > i && line.charCodeAt(close - 1) === 35 /* # */) close--;
  if (close < end && (close === i || line.charCodeAt(close - 1) === 32 || line.charCodeAt(close - 1) === 9)) {
    end = close;
    while (end > i && (line.charCodeAt(end - 1) === 32 || line.charCodeAt(end - 1) === 9)) end--;
  }
  return line.slice(i, end);
}

/** Strip leading unordered/ordered list marker and optional GFM task checkbox. */
function stripListMarker(line: string): string | null {
  let i = 0;
  const len = line.length;
  while (i < len && line.charCodeAt(i) === 32) i++;
  if (i >= len) return null;
  const ch = line.charCodeAt(i);
  let afterMarker = -1;
  if (ch === 45 /* - */ || ch === 42 /* * */ || ch === 43 /* + */) {
    if (i + 1 === len || line.charCodeAt(i + 1) === 32 || line.charCodeAt(i + 1) === 9) {
      afterMarker = i + 1;
    }
  } else if (ch >= 48 && ch <= 57 /* 0-9 */) {
    let j = i;
    while (j < len && j - i < 9 && line.charCodeAt(j) >= 48 && line.charCodeAt(j) <= 57) j++;
    if (j < len && (line.charCodeAt(j) === 46 /* . */ || line.charCodeAt(j) === 41 /* ) */)) {
      if (j + 1 === len || line.charCodeAt(j + 1) === 32 || line.charCodeAt(j + 1) === 9) {
        afterMarker = j + 1;
      }
    }
  }
  if (afterMarker < 0) return null;
  let restStart = afterMarker;
  while (restStart < len && (line.charCodeAt(restStart) === 32 || line.charCodeAt(restStart) === 9)) restStart++;
  // GFM task list item checkbox: `[x] ` or `[ ] `
  if (
    restStart + 2 < len &&
    line.charCodeAt(restStart) === 91 /* [ */ &&
    (line.charCodeAt(restStart + 1) === 32 || line.charCodeAt(restStart + 1) === 120 /* x */ || line.charCodeAt(restStart + 1) === 88 /* X */) &&
    line.charCodeAt(restStart + 2) === 93 /* ] */ &&
    (restStart + 3 === len || line.charCodeAt(restStart + 3) === 32 || line.charCodeAt(restStart + 3) === 9)
  ) {
    restStart += 3;
    while (restStart < len && (line.charCodeAt(restStart) === 32 || line.charCodeAt(restStart) === 9)) restStart++;
  }
  return line.slice(restStart);
}

/** Split a GFM table row into cells, respecting backslash-escaped pipes (`\|`). */
function splitTableRow(line: string): string[] {
  const trimmed = line.trim();
  const cells: string[] = [];
  let start = 0;
  const len = trimmed.length;
  // Skip optional leading pipe
  if (start < len && trimmed.charCodeAt(start) === 124 /* | */) start++;
  let cur = "";
  let segStart = start;
  for (let i = start; i < len; i++) {
    if (trimmed.charCodeAt(i) === 124 /* | */) {
      let bs = 0;
      for (let k = i - 1; k >= segStart && trimmed.charCodeAt(k) === 92 /* \ */; k--) bs++;
      if (bs % 2 === 1) {
        // Escaped pipe inside a GFM table cell becomes a literal `|` before inline parsing.
        cur += trimmed.slice(segStart, i - 1) + "|";
        segStart = i + 1;
        continue;
      }
      cur += trimmed.slice(segStart, i);
      cells.push(cur.trim());
      cur = "";
      segStart = i + 1;
    }
  }
  // Trailing content after the last unescaped pipe (omit empty cell caused by trailing `|`).
  if (segStart < len || cur.length > 0) {
    cur += trimmed.slice(segStart);
    cells.push(cur.trim());
  }
  return cells;
}

function collectLinkDefinitions(lines: string[]): { definitions: Set<string>; defLines: Set<number> } {
  const definitions = new Set<string>();
  const defLines = new Set<number>();
  let fenceChar = 0;
  let fenceLen = 0;
  let prevBlank = true;
  for (let idx = 0; idx < lines.length; idx++) {
    const raw = lines[idx];
    if (fenceChar !== 0) {
      if (isClosingFence(raw, fenceChar, fenceLen)) { fenceChar = 0; fenceLen = 0; }
      prevBlank = false;
      continue;
    }
    const { rest } = stripBlockquotes(raw);
    if (rest.trim().length === 0) { prevBlank = true; continue; }
    if (prevBlank && (rest.startsWith("    ") || rest.startsWith("\t"))) { prevBlank = false; continue; }
    const fence = matchOpeningFence(rest);
    if (fence) { fenceChar = fence.char; fenceLen = fence.len; prevBlank = false; continue; }
    const m = LINK_DEF_LINE.exec(rest);
    if (m) {
      definitions.add(normalizeLabel(m[1]));
      defLines.add(idx);
      prevBlank = false;
      continue;
    }
    prevBlank = false;
  }
  return { definitions, defLines };
}

/** Search the words Markdown draws, including code, without counting link destinations or formatting. */
export function markdownSearchText(source: string): string {
  if (!source) return "";
  const lines = source.includes("\r") ? source.split(/\r?\n/) : source.split("\n");
  let definitions: Set<string> | null = null;
  let defLines: Set<number> | null = null;
  if (source.includes("]:")) {
    const collected = collectLinkDefinitions(lines);
    if (collected.definitions.size > 0) {
      definitions = collected.definitions;
      defLines = collected.defLines;
    }
  }

  const blocks: string[] = [];
  let paragraph: string[] = [];
  let paragraphQuoteDepth = 0;
  let fenceChar = 0;
  let fenceLen = 0;
  let fenceIndent = 0;
  let fenceQuoteDepth = 0;
  let fenceLines: string[] = [];
  let indentedLines: string[] = [];
  let htmlBlockEndTag: string | null = null;
  let inHtmlBlockBlank = false;
  let inHtmlComment = false;

  const flushParagraph = () => {
    if (paragraph.length === 0) return;
    const text = extractInline(paragraph.join("\n"), definitions).trim();
    if (text) blocks.push(text);
    paragraph = [];
  };

  const flushIndented = () => {
    if (indentedLines.length === 0) return;
    blocks.push(indentedLines.join("\n"));
    indentedLines = [];
  };

  const flushFence = () => {
    if (fenceLines.length > 0) {
      blocks.push(fenceLines.join("\n"));
      fenceLines = [];
    }
    fenceChar = 0;
    fenceLen = 0;
    fenceIndent = 0;
    fenceQuoteDepth = 0;
  };

  for (let idx = 0; idx < lines.length; idx++) {
    const raw = lines[idx];

    // Inside a fenced code block (strip enclosing blockquote markers if opened inside one)
    if (fenceChar !== 0) {
      let fenceLine = raw;
      if (fenceQuoteDepth > 0) {
        const stripped = stripBlockquotes(raw, fenceQuoteDepth);
        if (stripped.depth < fenceQuoteDepth) {
          flushFence();
          idx--;
          continue;
        }
        fenceLine = stripped.rest;
      }
      if (isClosingFence(fenceLine, fenceChar, fenceLen)) {
        flushFence();
      } else {
        let strip = 0;
        while (strip < fenceIndent && strip < fenceLine.length && fenceLine.charCodeAt(strip) === 32) strip++;
        fenceLines.push(strip > 0 ? fenceLine.slice(strip) : fenceLine);
      }
      continue;
    }

    // Inside a multi-line HTML comment block
    if (inHtmlComment) {
      const end = raw.indexOf("-->");
      if (end >= 0) {
        inHtmlComment = false;
        const after = raw.slice(end + 3).trim();
        if (after) paragraph.push(after);
      }
      continue;
    }

    // Inside a raw HTML block (<script>, <style>, <pre>, <textarea>)
    if (htmlBlockEndTag !== null) {
      if (raw.toLowerCase().includes(htmlBlockEndTag)) htmlBlockEndTag = null;
      continue;
    }

    // Inside a CommonMark type-6 HTML block (ends at blank line)
    if (inHtmlBlockBlank) {
      if (raw.trim().length === 0) inHtmlBlockBlank = false;
      continue;
    }

    if (defLines?.has(idx)) {
      flushParagraph();
      flushIndented();
      continue;
    }

    let rest = raw;
    let depth = 0;
    if (raw.length > 0) {
      const c0 = raw.charCodeAt(0);
      if (c0 === 62 /* > */ || c0 === 32 /* space */) {
        const stripped = stripBlockquotes(raw);
        rest = stripped.rest;
        depth = stripped.depth;
      }
    }
    const trimmed = rest.trim();

    if (trimmed.length === 0) {
      flushParagraph();
      flushIndented();
      continue;
    }

    if (paragraph.length > 0 && depth !== paragraphQuoteDepth) {
      flushParagraph();
    }

    // Indented code block (4 leading spaces or tab when not continuing a paragraph)
    if (paragraph.length === 0 && (rest.startsWith("    ") || rest.startsWith("\t"))) {
      indentedLines.push(rest.startsWith("\t") ? rest.slice(1) : rest.slice(4));
      continue;
    }
    flushIndented();

    const firstTrimmed = trimmed.charCodeAt(0);

    // Opening fenced code block
    if (firstTrimmed === 96 /* ` */ || firstTrimmed === 126 /* ~ */) {
      const fence = matchOpeningFence(rest);
      if (fence) {
        flushParagraph();
        fenceChar = fence.char;
        fenceLen = fence.len;
        fenceIndent = fence.indent;
        fenceQuoteDepth = depth;
        continue;
      }
    }

    // Setext heading underline (immediately after paragraph text)
    if (paragraph.length > 0 && (firstTrimmed === 61 /* = */ || firstTrimmed === 45 /* - */) && SETEXT_UNDERLINE.test(rest)) {
      flushParagraph();
      continue;
    }

    // Thematic break
    if ((firstTrimmed === 45 /* - */ || firstTrimmed === 42 /* * */ || firstTrimmed === 95 /* _ */) && isThematicBreak(rest)) {
      flushParagraph();
      continue;
    }

    // Multi-line HTML comment or CommonMark HTML block (types 1 & 6)
    if (paragraph.length === 0 && firstTrimmed === 60 /* < */) {
      if (trimmed.startsWith("<!--")) {
        const end = rest.indexOf("-->", rest.indexOf("<!--") + 4);
        if (end < 0) {
          inHtmlComment = true;
        } else {
          const after = rest.slice(end + 3).trim();
          if (after) {
            paragraph.push(after);
            paragraphQuoteDepth = depth;
          }
        }
        continue;
      }
      const htmlMatch = HTML_BLOCK_OPEN.exec(rest);
      if (htmlMatch) {
        if (htmlMatch[1]) {
          const endTag = `</${htmlMatch[1].toLowerCase()}>`;
          if (!rest.toLowerCase().includes(endTag)) htmlBlockEndTag = endTag;
        } else {
          inHtmlBlockBlank = true;
        }
        continue;
      }
    }

    // ATX heading
    if (firstTrimmed === 35 /* # */) {
      const heading = stripAtxHeading(rest);
      if (heading !== null) {
        flushParagraph();
        const text = extractInline(heading, definitions).trim();
        if (text) blocks.push(text);
        continue;
      }
    }

    // GFM table (header row followed by matching delimiter row)
    if (rest.includes("|") && idx + 1 < lines.length) {
      const next = stripBlockquotes(lines[idx + 1]);
      if (next.depth === depth && TABLE_DELIMITER_ROW.test(next.rest) && next.rest.includes("-")) {
        const headerCells = splitTableRow(rest);
        const delimCells = splitTableRow(next.rest);
        if (headerCells.length > 0 && headerCells.length === delimCells.length) {
          flushParagraph();
          for (const cell of headerCells) {
            const text = extractInline(cell, definitions).trim();
            if (text) blocks.push(text);
          }
          idx++; // Skip delimiter row
          while (idx + 1 < lines.length) {
            const body = stripBlockquotes(lines[idx + 1]);
            if (body.depth !== depth) break;
            const bodyTrimmed = body.rest.trim();
            if (bodyTrimmed.length === 0) break;
            if (matchOpeningFence(body.rest) || isThematicBreak(body.rest) || stripAtxHeading(body.rest) !== null) break;
            idx++;
            for (const cell of splitTableRow(body.rest)) {
              const text = extractInline(cell, definitions).trim();
              if (text) blocks.push(text);
            }
          }
          continue;
        }
      }
    }

    // List items (may contain nested list markers or headings/fences)
    if (firstTrimmed === 45 /* - */ || firstTrimmed === 42 /* * */ || firstTrimmed === 43 /* + */ || (firstTrimmed >= 48 && firstTrimmed <= 57)) {
      const listRest = stripListMarker(rest);
      if (listRest !== null) {
        flushParagraph();
        let itemText = listRest;
        // Unwrap nested list markers on the same line (e.g. `- - item`).
        for (let nested = stripListMarker(itemText); nested !== null; nested = stripListMarker(itemText)) {
          itemText = nested;
        }
        const itemFence = matchOpeningFence(itemText);
        if (itemFence) {
          fenceChar = itemFence.char;
          fenceLen = itemFence.len;
          fenceIndent = itemFence.indent;
          fenceQuoteDepth = depth;
          continue;
        }
        const itemHeading = stripAtxHeading(itemText);
        if (itemHeading !== null) {
          const text = extractInline(itemHeading, definitions).trim();
          if (text) blocks.push(text);
          continue;
        }
        if (itemText.trim().length > 0) {
          paragraph.push(itemText.trim());
          paragraphQuoteDepth = depth;
        }
        continue;
      }
    }

    // Regular paragraph line (strip leading/trailing indentation per CommonMark).
    paragraph.push(trimmed);
    paragraphQuoteDepth = depth;
  }

  flushFence();
  flushIndented();
  flushParagraph();

  if (blocks.length === 0) return "";
  return searchText(blocks.join(" "));
}

interface CachedPrompt {
  turnKey: string;
  seq: number;
  text: string;
  section: SearchSection;
}

interface CachedWorkItem {
  turnKey: string;
  text?: string;
  detail?: string;
  extra?: string;
  sections: SearchSection[];
}

interface CachedToolResult {
  raw: string;
  text: string;
}

/**
 * Turn identities are stable while streaming (#727); old turns are parsed only once.
 * Within the active live turn, immutable work items and tool results are also
 * cached by identity so each streaming update indexes only the newly added/changed block.
 */
export function createChatSearchIndex() {
  const cachedTurns = new WeakMap<Turn, SearchSection[]>();
  const cachedPrompts = new WeakMap<NonNullable<Turn["prompt"]>, CachedPrompt>();
  const cachedItems = new WeakMap<WorkItem, CachedWorkItem>();
  const cachedToolResults = new WeakMap<object, CachedToolResult>();

  return (transcript: Transcript): SearchSection[] => transcript.turns.flatMap((turn) => {
    const previous = cachedTurns.get(turn);
    if (previous) return previous;
    const sections: SearchSection[] = [];
    const makeSection = (part: string, text: string, tool = false, disclosures: string[] = [], prose = false): SearchSection => ({
      id: searchId(turn.key, part),
      turnKey: turn.key,
      text: prose ? markdownSearchText(text) : searchText(text),
      tool,
      disclosures: disclosures.map((name) => `${turn.key}/${name}`),
    });
    const add = (part: string, text: string | undefined, tool = false, disclosures: string[] = [], prose = false) => {
      if (!text) return;
      sections.push(makeSection(part, text, tool, disclosures, prose));
    };

    if (turn.prompt && turn.prompt.text) {
      const hit = cachedPrompts.get(turn.prompt);
      if (hit && hit.turnKey === turn.key && hit.seq === turn.prompt.seq && hit.text === turn.prompt.text) {
        sections.push(hit.section);
      } else {
        const section = makeSection(`message:${turn.prompt.seq}`, turn.prompt.text);
        cachedPrompts.set(turn.prompt, { turnKey: turn.key, seq: turn.prompt.seq, text: turn.prompt.text, section });
        sections.push(section);
      }
    }

    for (const item of turn.work) {
      switch (item.kind) {
        case "text": {
          if (!item.text) break;
          const hit = cachedItems.get(item);
          if (hit && hit.turnKey === turn.key && hit.text === item.text) {
            sections.push(...hit.sections);
          } else {
            const itemSections = [makeSection(item.key, item.text, false, [], true)];
            cachedItems.set(item, { turnKey: turn.key, text: item.text, sections: itemSections });
            sections.push(...itemSections);
          }
          break;
        }
        case "reasoning": {
          if (!item.text) break;
          const hit = cachedItems.get(item);
          if (hit && hit.turnKey === turn.key && hit.text === item.text) {
            sections.push(...hit.sections);
          } else {
            const itemSections = [makeSection(item.key, item.text, false, ["fold", item.key])];
            cachedItems.set(item, { turnKey: turn.key, text: item.text, sections: itemSections });
            sections.push(...itemSections);
          }
          break;
        }
        case "message":
        case "queued": {
          if (!item.text) break;
          const hit = cachedItems.get(item);
          if (hit && hit.turnKey === turn.key && hit.text === item.text) {
            sections.push(...hit.sections);
          } else {
            const itemSections = [makeSection(`message:${item.seq}`, item.text)];
            cachedItems.set(item, { turnKey: turn.key, text: item.text, sections: itemSections });
            sections.push(...itemSections);
          }
          break;
        }
        case "shell":
          add(`${item.key}:command`, item.command, true);
          add(`${item.key}:output`, [item.stdout, item.stderr].filter(Boolean).join("\n"), true, [`shell:${item.key}`]);
          break;
        case "background_task_cancelled": {
          const hit = cachedItems.get(item);
          if (hit && hit.turnKey === turn.key && hit.text === item.label && hit.detail === item.command && hit.extra === item.output) {
            sections.push(...hit.sections);
          } else {
            const itemSections: SearchSection[] = [];
            itemSections.push(makeSection(item.key, `Cancelled ${item.label}`));
            if (item.command) itemSections.push(makeSection(`${item.key}:command`, item.command, true, [`bg-cancelled:${item.key}`]));
            if (item.output) itemSections.push(makeSection(`${item.key}:output`, item.output, true, [`bg-cancelled:${item.key}`]));
            cachedItems.set(item, { turnKey: turn.key, text: item.label, detail: item.command, extra: item.output, sections: itemSections });
            sections.push(...itemSections);
          }
          break;
        }
        case "error": {
          const hit = cachedItems.get(item);
          if (hit && hit.turnKey === turn.key && hit.text === item.text && hit.detail === item.detail) {
            sections.push(...hit.sections);
          } else {
            const itemSections: SearchSection[] = [];
            if (item.text) itemSections.push(makeSection(item.key, item.text, false, ["fold"]));
            if (item.detail) itemSections.push(makeSection(`${item.key}:detail`, item.detail, false, ["fold"]));
            cachedItems.set(item, { turnKey: turn.key, text: item.text, detail: item.detail, sections: itemSections });
            sections.push(...itemSections);
          }
          break;
        }
        case "tool":
        case "tool_group": {
          const calls = item.kind === "tool" ? [item.call] : item.calls;
          for (const call of calls) {
            const reveal = ["fold", ...(item.kind === "tool_group" ? [`group:${calls[0].callId}`] : []), `call:${call.callId}`];
            if (isShell(call)) add(`command:${call.callId}`, shellCommandInput(call.input), true, reveal);
            const result = call.result;
            if (result?.text) {
              let normalized = cachedToolResults.get(result);
              if (!normalized || normalized.raw !== result.text) {
                normalized = { raw: result.text, text: searchText(result.text) };
                cachedToolResults.set(result, normalized);
              }
              sections.push({
                id: searchId(turn.key, `output:${call.callId}`),
                turnKey: turn.key,
                text: normalized.text,
                tool: true,
                disclosures: reveal.map((name) => `${turn.key}/${name}`),
              });
            }
          }
          break;
        }
      }
    }
    if (turn.completed && turn.completed.status !== "ok" && turn.finalText) {
      add("failure", codexFileCitationParts(turn.finalText).map((part) => part.citation ? codexFileCitationLabel(part.citation) : part.text).join(""));
      add("failure-detail", turn.detail);
    }
    cachedTurns.set(turn, sections);
    return sections;
  });
}

/** A literal expression, never a user-supplied regex. Unicode folding keeps source offsets intact. */
export function searchExpression(query: string, matchCase: boolean): RegExp | null {
  if (!query.trim()) return null;
  return new RegExp(searchText(query).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), matchCase ? "gu" : "giu");
}

export function searchTranscript(sections: SearchSection[], query: string, options: ChatSearchOptions): ChatMatch[] {
  const expression = searchExpression(query, options.matchCase);
  if (!expression) return [];
  const matches: ChatMatch[] = [];
  for (const section of sections) {
    if (section.tool && !options.includeToolOutput) continue;
    let occurrence = 0;
    for (const match of section.text.matchAll(expression)) {
      matches.push({ section, occurrence: occurrence++, from: match.index, to: match.index + match[0].length });
      if (matches.length === MAX_CHAT_MATCHES) return matches;
    }
  }
  return matches;
}
