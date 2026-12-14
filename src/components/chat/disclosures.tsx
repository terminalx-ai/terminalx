import { createContext, useCallback, useContext, useEffect, useRef, useState, type SetStateAction } from "react";
import { searchId } from "@/lib/chatSearch";

/**
 * What the reader opened or folded in one chat, by row. A chat draws only the
 * turns near the view (#727), so a turn scrolled far away is unmounted; drawn
 * again, its rows read here what they were left as.
 */
export type Disclosures = Map<string, boolean>;

/** Bulk expand/collapse toggle for every tool call disclosure in a chat (PRO-232, ⌘⌥O). */
export interface DisclosureBulkState {
  open: boolean;
  version: number;
}

const DEFAULT_BULK: DisclosureBulkState = { open: false, version: 0 };

const Remembered = createContext<Disclosures | null>(null);
const Bulk = createContext<DisclosureBulkState>(DEFAULT_BULK);
const Scope = createContext("");
const Revealed = createContext<ReadonlySet<string>>(new Set());

/** Search reveals only the selected result; the reader's remembered folds survive closing find. */
export const SearchDisclosures = Revealed.Provider;

export function useSearchRevealed(name: string): boolean {
  return useContext(Revealed).has(`${useContext(Scope)}/${name}`);
}

export function useAnySearchRevealed(names?: readonly string[]): boolean {
  const revealed = useContext(Revealed);
  const scope = useContext(Scope);
  if (!names?.length || revealed.size === 0) return false;
  return names.some((name) => revealed.has(`${scope}/${name}`));
}

export function useSearchSection(part: string) {
  const id = searchId(useContext(Scope), part);
  return { id, "data-chat-search": id };
}

/** Held by the chat for as long as it shows one conversation. */
export const DisclosureMemory = Remembered.Provider;
/** Broadcasts chat-wide expand/collapse toggles (⌘⌥O) to every mounted and future disclosure. */
export const DisclosureBulk = Bulk.Provider;
/** A turn's key: the rows under it name themselves within it. */
export const DisclosureScope = Scope.Provider;

/**
 * `useState` for whether a row is open, remembered in the chat under the
 * enclosing turn and `name`. Outside a chat it is plain state.
 */
export function useDisclosure(name: string, initial = false): [boolean, (next: SetStateAction<boolean>) => void] {
  const memory = useContext(Remembered);
  const bulk = useContext(Bulk);
  const key = `${useContext(Scope)}/${name}`;
  const revealed = useContext(Revealed).has(key);
  const [open, setOpen] = useState(() => memory?.get(key) ?? (bulk.version > 0 ? bulk.open : initial));
  const lastBulkVersion = useRef(bulk.version);
  // Changed only by the setter, which reads it: two toggles before a render make two changes.
  const current = useRef(open);
  useEffect(() => {
    if (bulk.version === lastBulkVersion.current) return;
    lastBulkVersion.current = bulk.version;
    current.current = bulk.open;
    memory?.set(key, bulk.open);
    setOpen(bulk.open);
  }, [bulk.version, bulk.open, memory, key]);
  const set = useCallback((next: SetStateAction<boolean>) => {
    const value = typeof next === "function" ? next(current.current) : next;
    current.current = value;
    memory?.set(key, value);
    setOpen(value);
  }, [memory, key]);
  return [open || revealed, set];
}
