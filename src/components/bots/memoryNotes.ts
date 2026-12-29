/** How a new bot's memory file introduces itself (`memory_text` in `bots/mod.rs`): the app's words, not a note. */
const INTRODUCTION = "Notes kept across conversations. Longer notes go in `";

/** A line that is a note, dated or not: anything but a heading, a blank line or the file's introduction. */
export function isMemoryNote(line: string): boolean {
  const trimmed = line.trim();
  return trimmed !== "" && !trimmed.startsWith("#") && !trimmed.startsWith(INTRODUCTION);
}
