/**
 * The order and the words of what waits for a person, for every list that shows it: the front desk (Home) and the
 * phone. What needs somebody is decided elsewhere (`sessionColumn`, `needsPerson`, a run's own needs, a bot's items);
 * here it is only put in one queue, each thing once, and counted. Checked against `deskCases.json`.
 */

/** What is wanted. `answer` and `allow` are said in place or in the chat; `plan` is read first; `stopped` is looked at. */
export type DeskKind = "allow" | "answer" | "plan" | "stopped";

export interface DeskEntry {
  id: string;
  kind: DeskKind;
  /**
   * What this entry is about, by names two sources agree on (`session:…`, `run:…`, `ticket:…`). An entry that names
   * something an earlier entry named already is the same thing, told by another source.
   */
  about: readonly string[];
  /** How many agents or pieces of work stand still until it is settled, itself included. */
  holds: number;
  /** Since when it waits, ms; null where nobody said. */
  since: number | null;
}

/** A stopped agent waits for a word; a plan holds back work not begun; something that broke needs a longer look. */
const RANK: Record<DeskKind, number> = { allow: 0, answer: 0, plan: 1, stopped: 2 };

/**
 * One queue out of every source: each thing once, what holds up the most first. `sources` come with the one that says
 * most about a thing first, and that one is kept, with the larger of what the two say it holds up and the longer wait.
 * Among equals the longest wait goes first, one nobody dated last, and the id decides the rest so that two readings
 * of the same facts never differ.
 */
export function deskQueue<T extends DeskEntry>(entries: readonly T[]): T[] {
  const kept: T[] = [];
  const at = new Map<string, number>();
  for (const entry of entries) {
    const same = entry.about.map((name) => at.get(name)).find((index) => index !== undefined);
    if (same === undefined) {
      for (const name of entry.about) at.set(name, kept.length);
      kept.push(entry);
      continue;
    }
    const first = kept[same]!;
    for (const name of entry.about) if (!at.has(name)) at.set(name, same);
    kept[same] = {
      ...first,
      holds: Math.max(first.holds, entry.holds),
      since: first.since === null ? entry.since : entry.since === null ? first.since : Math.min(first.since, entry.since),
    };
  }
  return kept.sort((a, b) => b.holds - a.holds
    || RANK[a.kind] - RANK[b.kind]
    || (a.since ?? Infinity) - (b.since ?? Infinity)
    || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

const NUMBERS = ["No", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine", "Ten"];
/** "Two" at the start of a sentence, "14" past ten. */
export const deskNumber = (count: number): string => NUMBERS[count] ?? String(count);

export interface DeskFacts {
  /** The kinds in the queue, one for each thing. */
  needs: readonly DeskKind[];
  /** Finished work that waits for a decision. */
  ready: number;
  /** Some source has not answered for the first time yet. */
  loading: boolean;
  /** The sources that could not be read, or are not connected, by name. What waits there is not known. */
  unread: readonly string[];
  /**
   * The computers known to be offline, or disconnected by this person, by name. For many people that is how things are every night: it is said, and
   * nobody is called clear, but it is no fault and not among `unread`.
   */
  off?: readonly string[];
  /** The computers that nobody asked, by name: the page looks at one computer now, and these are others. No fault either. */
  unasked?: readonly string[];
}

export interface DeskWords {
  /** How things stand; null while nothing can be said yet. */
  title: string | null;
  /** What was not read, where something was not. */
  note: string | null;
  /** The finished work, for a page on which it is out of sight. */
  ready: string | null;
}

const list = (names: readonly string[]) => (names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`);
/** Three names at most, so that one lost network does not fill the page. */
const named = (names: readonly string[]) => (names.length <= 3 ? list(names) : list([...names.slice(0, 2), `${names.length - 2} more places`]));

/** "Two finished pieces of work to look at"; null for none. */
export const deskReady = (count: number): string | null => (count ? `${deskNumber(count)} finished ${count === 1 ? "piece" : "pieces"} of work to look at` : null);

/**
 * How things stand, in one true sentence. "You are clear" and "Nothing needs you" are only said when every source
 * was read: with one missing the sentence speaks of what is known, and the note names what is not. A computer that is
 * only not connected, or was not asked, is told more quietly than a place that should have answered and did not.
 */
export function deskWords({ needs, ready, loading, unread, off = [], unasked = [] }: DeskFacts): DeskWords {
  const count = needs.length;
  const whole = !loading && unread.length === 0 && off.length === 0 && unasked.length === 0;
  const failed = unread.length ? `Could not look at ${named(unread)}` : null;
  const away = off.length ? `${named(off)} ${off.length === 1 ? "is" : "are"} not connected` : null;
  const others = unasked.length ? `${named(unasked)} ${unasked.length === 1 ? "was" : "were"} not looked at` : null;
  const missing = [failed, away, others].filter((said) => said !== null);
  /** What is missing, and what follows from it. */
  const note = (so: string) => (missing.length > 1 ? `${missing.join(". ")}. ${so[0]!.toUpperCase()}${so.slice(1)}.` : `${missing[0]}, so ${so}.`);
  const more = failed || (missing.length && !loading) ? note("more may wait there") : loading ? "Still looking for more." : null;
  const after = deskReady(ready);
  if (!count) {
    if (loading) return { title: null, note: failed ? more : null, ready: after };
    if (whole) return { title: "Nothing needs you", note: null, ready: after };
    if (!failed) return { title: "Nothing needs you so far", note: note("what waits there is not known"), ready: after };
    return { title: "Nothing needs you, as far as can be seen", note: missing.length > 1 ? note("what waits there is not known") : `${failed}. What waits there is not known.`, ready: after };
  }
  const answers = needs.every((kind) => kind !== "stopped");
  const things = answers ? (count === 1 ? "answer" : "answers") : count === 1 ? "thing" : "things";
  // "And you are clear" promises that nothing else is there: not with finished work below, and not with a place unread.
  if (whole && answers && !ready) return { title: `${deskNumber(count)} ${things} and you are clear`, note: null, ready: null };
  const title = answers ? `${deskNumber(count)} ${things} needed from you` : `${deskNumber(count)} ${things} ${count === 1 ? "needs" : "need"} you`;
  return { title, note: more, ready: after };
}
