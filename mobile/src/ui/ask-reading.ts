import type { PendingAsk } from "@terminalx/portable/transcript";
import { askWords, isCommandTool } from "./asks";

/** Whether a request says on the phone what it says on the computer: the rule for every place that offers Allow. */

/**
 * Characters that draw nothing, draw a blank or turn the text around: what is read is then not what would run. So are
 * a space that is not the space, a lone return, half a character, and one that a font draws as it likes. Written out as
 * ranges, for engines that do not know Unicode properties. The desktop's `readsAsItIs` has the same rule by property.
 */
const UNSEEN = /[\u0000-\u0008\u000B-\u001F\u007F-\u00A0\u00AD\u034F\u0600-\u0605\u061C\u06DD\u070F\u0890\u0891\u08E2\u115F\u1160\u1680\u17B4\u17B5\u180B-\u180F\u2000-\u200F\u2028-\u202F\u205F-\u206F\u2800\u3000\u3164\uE000-\uF8FF\uFE00-\uFE0F\uFEFF\uFFA0\uFFF0-\uFFFB\uFFFE\uFFFF]|\uD804[\uDCBD\uDCCD]|\uD80D[\uDC30-\uDC5F]|\uD82F[\uDCA0-\uDCA3]|\uD834[\uDD73-\uDD7A]|\uDB40|[\uDB80-\uDBFF]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?:^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const LATIN = "A-Za-z\\u00C0-\\u00D6\\u00D8-\\u00F6\\u00F8-\\u024F";
const DOUBLES = "\\u0370-\\u03FF\\u0400-\\u052F\\u1F00-\\u1FFF";
/** A word that mixes Latin letters with their Greek or Cyrillic doubles: "pаypal" with one letter that is not an a. */
const MIXED = new RegExp(`[${LATIN}][\\u0300-\\u036F]*[${DOUBLES}]|[${DOUBLES}][\\u0300-\\u036F]*[${LATIN}]`);
/** The line ends of Windows are not let through here: a shell takes the return for a part of the last word of the line. */
export const readsAsItIs = (said: string) => !UNSEEN.test(said) && !MIXED.test(said);

/**
 * How the note starts with which the computer ends a text it cut to fit its answer to a phone (`cut_note` in
 * `src-tauri/src/phone/rpc.rs`). Both sides are checked against `phoneCutNoteCases.json`.
 */
export const CUT = "[Too large to show on mobile:";
/** Whether any part of a request was cut on its way: what is left of it may be short, and read as if it were whole. */
export function wasCut(value: unknown): boolean {
  if (typeof value === "string") return value.includes(CUT);
  return !!value && typeof value === "object" && Object.values(value).some(wasCut);
}

/** What draws a picture, so far as a selector or a joiner beside it is part of that picture. */
const PICTURE = "(?:[\\uD83C-\\uD83E][\\uDC00-\\uDFFF]|[\\u00A9\\u00AE\\u203C\\u2049\\u2122\\u2139\\u2194-\\u21AA\\u2300-\\u23FF\\u24C2\\u25A0-\\u27BF\\u2934\\u2935\\u2B00-\\u2BFF\\u3030\\u303D\\u3297\\u3299])";
/** Scripts whose letters join, where the two joiners between letters are spelling. */
const JOINING = "[\\u0620-\\u06FF\\u0750-\\u077F\\u08A0-\\u08FF\\u0900-\\u0DFF\\uFB50-\\uFDFF\\uFE70-\\uFEFC]";
/** The three flags that are written with tag characters: England, Scotland and Wales. Any other use of those hides text. */
const FLAGS = ["gbeng", "gbsct", "gbwls"].map((region) => `\uD83C\uDFF4${[...region].map((letter) => String.fromCharCode(0xDB40, 0xDC00 + letter.charCodeAt(0))).join("")}\uDB40\uDC7F`);
/**
 * What is ordinary in writing and in files, and nothing else: a picture's selector and joiners, the joiners of Persian
 * and of Indian scripts, a selector for the form of a Chinese character, spaces of another width, the mark that starts
 * a file, line ends of Windows, and signs that only a font of icons draws. Each shows, or belongs to what shows.
 */
const ORDINARY: readonly (readonly [RegExp, string])[] = [
  [/^\uFEFF/, ""],
  [/\r\n/g, "\n"],
  [new RegExp(FLAGS.join("|"), "g"), "x"],
  [/[0-9#*]\uFE0F?\u20E3/g, "x"],
  [new RegExp(`(${PICTURE})[\\uFE0E\\uFE0F]?((?:\\uD83C[\\uDFFB-\\uDFFF])?)((?:\\u200D${PICTURE}\\uFE0F?(?:\\uD83C[\\uDFFB-\\uDFFF])?)*)`, "g"), "x"],
  [new RegExp(`(${JOINING})[\\u200C\\u200D](?=${JOINING})`, "g"), "$1"],
  [/([\u3400-\u9FFF\uF900-\uFAFF]|[\uD840-\uD888][\uDC00-\uDFFF])\uDB40[\uDD00-\uDDEF]/g, "$1"],
  [/[\u00A0\u1680\u2000-\u200A\u202F\u205F\u3000]/g, " "],
  [/[\u0600-\u0605\u06DD\u070F\u0890\u0891\u08E2\uE000-\uF8FF]|[\uDB80-\uDBFF][\uDC00-\uDFFF]/g, "x"],
];
/** Cyrillic and Greek letters that are drawn as Latin ones are. */
const TWINS = "\\u0391\\u0392\\u0395-\\u0397\\u0399\\u039A\\u039C\\u039D\\u039F\\u03A1\\u03A4\\u03A5\\u03A7\\u03BF\\u0405\\u0406\\u0408\\u0410\\u0412\\u0415\\u041A\\u041C-\\u041E\\u0420-\\u0422\\u0425\\u0430\\u0435\\u043E\\u0440\\u0441\\u0443\\u0445\\u0455\\u0456\\u0458\\u0501\\u051B\\u051D";
const WORD = new RegExp(`[${LATIN}${DOUBLES}]+`, "g");
const HAS_LATIN = new RegExp(`[${LATIN}]`), HAS_TWIN = new RegExp(`[${TWINS}]`), HAS_OTHER = new RegExp(`[^${LATIN}${TWINS}]`);
/** Latin with letters that pass for Latin, and with none that shows what they are: "p\u0430ypal", but not "\u0394t" or "HTML-\u0444\u0430\u0439\u043B". */
const posesAsLatin = (word: string) => HAS_LATIN.test(word) && HAS_TWIN.test(word) && !HAS_OTHER.test(word);

/**
 * The same for text that is written down and does not itself run: the body of a file, a plan. What is
 * ordinary there is let through. What nobody can see, what turns the text around, and a word that poses as another are not.
 */
export function proseReadsAsItIs(said: string): boolean {
  const plain = ORDINARY.reduce((text, [ordinary, by]) => text.replace(ordinary, by), said);
  return !UNSEEN.test(plain) && !(plain.match(WORD) ?? []).some(posesAsLatin);
}

/**
 * Tools that put text into a file, a plan or a list and do nothing else with it. Any other tool may run what it is
 * given, whatever its field is called, so nothing of its call is taken for writing.
 */
const WRITERS = /^(write|edit|multiedit|notebookedit|strreplace|strreplaceeditor|strreplacebasededittool|applypatch|createfile|writefile|exitplanmode|todowrite)$/;
/** The fields of those tools that hold the text. All others, known or not, say where it goes or how. */
const BODY = /^(content|contents|text|plan|oldstring|newstring|oldstr|newstr|oldtext|newtext|filetext|inserttext|newsource|patch|diff|unifieddiff|activeform)$/;
/** The lists of those tools whose items have such fields of their own. Under any other field all is read strictly. */
const LISTS = /^(edits|todos)$/;
const plainName = (name: string) => name.replace(/[-_\s]/g, "").toLowerCase();

/** Whether everything in a call reads as it is: strictly, but for the text that a tool in `WRITERS` writes. */
function reads(value: unknown, writes: boolean, body = false): boolean {
  if (typeof value === "string") return body ? proseReadsAsItIs(value) : readsAsItIs(value);
  if (Array.isArray(value)) return value.every((item) => reads(item, writes, body));
  if (!value || typeof value !== "object") return true;
  return Object.entries(value).every(([name, field]) => readsAsItIs(name) && reads(field, writes && LISTS.test(plainName(name)), writes && BODY.test(plainName(name))));
}

/**
 * Why a request cannot be allowed from the phone, however long somebody reads it: a part of it never came, or it holds
 * characters that read as something else. Null for one that can be read. What runs, where it goes and what a button
 * says are read strictly, and so is any call of a tool that is not known here; the text that goes into a file or a plan,
 * and what the agent says of its call, are read as writing.
 */
export function unreadable(ask: PendingAsk): "cut" | "characters" | null {
  const { input, title, description, reason, cwd, options, toolName } = ask;
  if (wasCut({ input, title, description, reason, cwd, options })) return "cut";
  const strict = [cwd, toolName, ...(options ?? []).map(({ label }) => label)];
  // A request that names nothing of its own is known by its title alone.
  const words = askWords(ask);
  if (title && (words.subject === title || words.question === title)) strict.push(title);
  const command = isCommandTool(toolName) && input && typeof input === "object" && !Array.isArray(input) ? input as Record<string, unknown> : null;
  // What the agent says of its command does not run, so it is read as writing.
  const { description: note = undefined, ...run } = command ?? {};
  const readable = reads(strict, false) && [title, description, reason].every((said) => !said || proseReadsAsItIs(said)) && reads(note, false, true)
    && reads(command ? run : input, WRITERS.test(plainName(toolName ?? "")));
  return readable ? null : "characters";
}
