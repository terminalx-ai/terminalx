import { indexPaletteItem, rankPaletteItems, type MatchRange } from "@/lib/commandPalette";
import { settingOffered } from "@/lib/settingsSections";
import { SETTINGS_ROWS, SETTINGS_SECTIONS, type SettingId, type SettingRegistration, type SettingsSection } from "@/components/settings/settingsRegistry";

/**
 * Search Settings by row (PRO-127): every registry row is indexed by its
 * title, then its description, then its search terms, with the command
 * palette's matcher, so a title match ranks ahead of a description match and
 * a description match ahead of a search term. The Settings page, ⌘K and the
 * deep-link handler all read this one index.
 */

/** At most this many rows are returned for one query. */
export const SETTINGS_SEARCH_LIMIT = 30;

export interface SettingSearchMatch {
  id: SettingId;
  row: SettingRegistration;
  section: SettingsSection;
  /** The section's title, the page the row is on. */
  sectionTitle: string;
  /** Lower is better. */
  score: number;
  /** Ranges of `row.title` that matched, for highlighting. */
  titleRanges: MatchRange[];
  /** Ranges of `row.description` that matched, for highlighting. */
  descriptionRanges: MatchRange[];
}

export interface SettingSearchPage {
  section: SettingsSection;
  title: string;
  matches: SettingSearchMatch[];
}

/** The longer explanation behind a row's "More", which people also search by. */
function detailOf(row: SettingRegistration): string[] {
  return row.detail ? [row.detail] : [];
}

/**
 * Words of a sentence that name no setting: "how do I turn off the sounds"
 * is a search for "sounds". They count again when nothing else was typed, so
 * "when" alone still finds "When quitting".
 */
const FILLER = new Set(["a", "an", "the", "my", "i", "do", "does", "how", "to", "can", "is", "are", "it", "of", "for", "in", "on", "off", "and", "or", "with", "turn", "change", "set", "make", "stop", "disable", "enable", "where", "want", "please"]);

/** The query without its filler words, or as typed when only filler was typed. */
function searchedWords(query: string): string {
  const words = query.replace(/[?!.,]+(?=\s|$)/g, "").trim().split(/\s+/);
  const kept = words.filter((word) => !FILLER.has(word.toLowerCase()));
  return (kept.length > 0 ? kept : words).join(" ");
}

const rowIndex = SETTINGS_ROWS.map((row: SettingRegistration) => indexPaletteItem({
  id: row.id,
  group: "settings-row",
  row,
  primary: row.title,
  secondary: row.description,
  recentAt: 0,
}, [...row.searchTerms, ...detailOf(row)]));

/** The row's lower-cased text outside its title: where a word must appear whole to count. */
const bodyText = new Map<string, string>(SETTINGS_ROWS.map((row: SettingRegistration) => [row.id, `${[row.description, ...row.searchTerms, ...detailOf(row)].join(" ")}`.toLowerCase()]));

/**
 * The palette's matcher also accepts a query's letters scattered through a
 * long text ("font" is in almost every description that way), which suits a
 * short title but lists unrelated rows for a description. So a word counts
 * when it is in the row's description or search terms as typed, or, being a
 * little off, when its letters follow one another in the title, close together.
 */
function wordsFound(row: SettingRegistration, query: string, titleRanges: readonly MatchRange[]): boolean {
  const body = bodyText.get(row.id) ?? "";
  const title = row.title.toLowerCase();
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  return words.every((word) => body.includes(word) || title.includes(word) || (word.length >= 3 && titleRanges.length > 0 && nearlyIn(title, word)));
}

/** The word's letters in order in `text`, within the room of the word plus one stray letter: "thme" in "theme". */
function nearlyIn(text: string, word: string): boolean {
  for (let start = text.indexOf(word[0]); start >= 0; start = text.indexOf(word[0], start + 1)) {
    let at = start;
    for (const char of word.slice(1)) {
      at = text.indexOf(char, at + 1);
      if (at < 0) break;
    }
    if (at >= 0 && at - start + 1 <= word.length + 1) return true;
  }
  return false;
}

/**
 * Rows matching `query`, best first, at most SETTINGS_SEARCH_LIMIT. A blank
 * query matches nothing: the page lists its sections instead. Rows
 * behind an Experimental switch (the Orchestrator section, a repository's
 * Orchestrator row) are found only while that switch is on.
 */
export function searchSettings(query: string): SettingSearchMatch[] {
  if (!query.trim()) return [];
  // The words exactly as typed first ("turn on" may be in a title), the sentence without its filler otherwise.
  const asTyped = matchesFor(query.trim());
  const words = searchedWords(query);
  return asTyped.length > 0 || words === query.trim() ? asTyped : matchesFor(words);
}

function matchesFor(query: string): SettingSearchMatch[] {
  const matches: SettingSearchMatch[] = [];
  for (const match of rankPaletteItems(rowIndex, query)) {
    const row = match.item.row;
    if (!settingOffered(row) || !wordsFound(row, query, match.primaryRanges)) continue;
    matches.push({
      id: row.id as SettingId,
      row,
      section: row.section,
      sectionTitle: SETTINGS_SECTIONS[row.section].title,
      score: match.score,
      titleRanges: match.primaryRanges,
      descriptionRanges: match.secondaryRanges,
    });
  }
  // A row called what was typed comes first: "send key" is Send key, not the shortcut Send that mentions a key.
  // Then a row that used to be called that, for a name of more than one word; a single word is in too many rows.
  const typed = query.trim().toLowerCase();
  // `formerTitle` is for a row whose old name was one word that many rows still mention.
  const named = (match: SettingSearchMatch) => match.row.title.toLowerCase() === typed ? 0
    : match.row.formerTitle?.toLowerCase() === typed || (typed.includes(" ") && match.row.searchTerms.some((term) => term.toLowerCase() === typed)) ? 1 : 2;
  return matches.sort((a, b) => named(a) - named(b)).slice(0, SETTINGS_SEARCH_LIMIT);
}

/** Matches grouped by the page (section) they are on, pages in order of their best match. */
export function groupSettingsByPage(matches: readonly SettingSearchMatch[]): SettingSearchPage[] {
  const pages = new Map<SettingsSection, SettingSearchPage>();
  for (const match of matches) {
    let page = pages.get(match.section);
    if (!page) pages.set(match.section, page = { section: match.section, title: match.sectionTitle, matches: [] });
    page.matches.push(match);
  }
  return [...pages.values()];
}

/** "3 settings on 2 pages", "1 setting on 1 page". */
export function settingsSearchSummary(matches: readonly SettingSearchMatch[]): string {
  const settings = matches.length;
  const pages = new Set(matches.map((match) => match.section)).size;
  return `${settings} ${settings === 1 ? "setting" : "settings"} on ${pages} ${pages === 1 ? "page" : "pages"}`;
}
