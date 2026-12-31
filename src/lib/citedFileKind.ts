import { codexFileCitationName, googleFileLabel } from "@terminalx/portable/codexCitations";

export type CitedFileKind = "spreadsheet" | "presentation" | "pdf" | "image" | "document" | "file";

const GOOGLE_KINDS: Record<string, CitedFileKind> = {
  "Google Sheets file": "spreadsheet",
  "Google Docs file": "document",
  "Google Slides file": "presentation",
};
const EXTENSION_KINDS: Record<string, CitedFileKind> = Object.fromEntries([
  ...["xlsx", "xlsm", "xls", "csv", "tsv", "ods", "numbers"].map((ext) => [ext, "spreadsheet"]),
  ...["pptx", "ppt", "key", "odp"].map((ext) => [ext, "presentation"]),
  ["pdf", "pdf"],
  ...["png", "jpg", "jpeg", "gif", "webp", "svg", "heic"].map((ext) => [ext, "image"]),
  ...["docx", "doc", "odt", "rtf", "pages", "md", "txt"].map((ext) => [ext, "document"]),
]);

/** What kind of file a cited file's chip shows an icon for, Drive files included. */
export function citedFileKind(href: string): CitedFileKind {
  const google = googleFileLabel(href);
  if (google) return GOOGLE_KINDS[google] ?? "file";
  const name = codexFileCitationName(href);
  const ext = name.includes(".") ? name.split(".").pop()!.toLowerCase() : "";
  return EXTENSION_KINDS[ext] ?? "file";
}
