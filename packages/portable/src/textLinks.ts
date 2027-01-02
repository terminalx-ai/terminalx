import LinkifyIt from "linkify-it";

const matcher = new LinkifyIt()
  .add("tel:", { validate: /^\+?(?:\d[\d().-]*\d|\d)/ })
  .add("file:", { validate: (text, position) => text.slice(position).match(/^\/\/\/[^\s<>"`]+/)?.[0].replace(/[.,;!]+$/, "").length ?? 0 });

/**
 * Fast ASCII trigger pre-check covering every link kind `textLinks` accepts:
 * `http://`, `https://`, `www.`, `mailto:`, `tel:`, `file:///`, and bare email
 * addresses (`user@host.tld`). Strings failing this check cannot match, letting
 * code blocks skip `LinkifyIt.match` altogether.
 */
const MAYBE_TEXT_LINK = /(?:https?:\/\/|www\.|mailto:|tel:|file:\/\/\/|[^\s@]@[^\s@/"'()[\]<>]+\.)/i;

function isAcceptedLink(link: { schema: string; raw: string; url: string }): boolean {
  return (link.schema !== "" || /^www\./i.test(link.raw)) && /^(https?:\/\/|mailto:|tel:|file:\/\/\/)/i.test(link.url);
}

export interface TextLinkPart { text: string; href?: string }

/** Fast check for whether `text` contains at least one link recognised by `textLinks`. */
export function hasTextLink(text: string): boolean {
  if (!MAYBE_TEXT_LINK.test(text)) return false;
  return matcher.match(text)?.some(isAcceptedLink) ?? false;
}

/** Recognise links without changing any text, whitespace, or surrounding
 * punctuation. Both chat renderers use the same URL boundaries. A bare name
 * with no scheme links only when it starts with `www.`, as GitHub's own
 * autolinks do: `mcp.rs` and `AGENTS.md` are file names, not the domains
 * their country-code endings would make them. */
export function textLinks(text: string): TextLinkPart[] {
  if (!MAYBE_TEXT_LINK.test(text)) return [{ text }];
  const links = matcher.match(text)?.filter(isAcceptedLink);
  if (!links?.length) return [{ text }];
  const parts: TextLinkPart[] = [];
  let from = 0;
  for (const link of links) {
    if (link.index > from) parts.push({ text: text.slice(from, link.index) });
    parts.push({ text: text.slice(link.index, link.lastIndex), href: link.url });
    from = link.lastIndex;
  }
  if (from < text.length) parts.push({ text: text.slice(from) });
  return parts;
}

export function isExternalChatUrl(href: string): boolean {
  return /^(https?:\/\/|mailto:|tel:)/i.test(href);
}
