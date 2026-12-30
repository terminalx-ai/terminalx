import AsyncStorage from "@react-native-async-storage/async-storage";
import { useCallback, useEffect, useState } from "react";

/**
 * The questions the person put away with Skip after the agent had gone on without an answer, on this phone. Nothing in
 * the transcript says so, since Skip sends nothing. The twin of `src/lib/lateQuestions.ts` on the desktop.
 */
const KEY = "terminalx.lateQuestionsPutAway.v1";
/** Kept for this many questions at most; the ones put away longest ago go first. */
const KEEP = 200;

async function read(): Promise<string[]> {
  try {
    const value: unknown = JSON.parse((await AsyncStorage.getItem(KEY)) ?? "[]");
    return Array.isArray(value) ? value.filter((key): key is string => typeof key === "string") : [];
  } catch {
    return [];
  }
}

// One after another, so that two put away together are both kept.
let writing: Promise<void> = Promise.resolve();
function store(key: string): Promise<void> {
  writing = writing.then(async () => {
    const kept = [...(await read()).filter((other) => other !== key), key].slice(-KEEP);
    await AsyncStorage.setItem(KEY, JSON.stringify(kept)).catch(() => undefined);
  });
  return writing;
}

/**
 * Whether question `key` (its conversation and request) was put away, and the way to do it. `null` while that is still
 * being read: the card waits for it, so that it does not appear only to go again.
 */
export function useLateQuestionPutAway(key: string | null): [boolean | null, (key: string) => void] {
  const [known, setKnown] = useState<{ key: string; away: boolean } | null>(null);
  useEffect(() => {
    if (key === null) return;
    let live = true;
    void read().then((kept) => {
      // One put away while this was read stays so.
      if (live) setKnown((current) => (current?.key === key && current.away ? current : { key, away: kept.includes(key) }));
    });
    return () => { live = false; };
  }, [key]);
  const putAway = useCallback((which: string) => {
    setKnown({ key: which, away: true });
    void store(which);
  }, []);
  return [known && known.key === key ? known.away : null, putAway];
}
