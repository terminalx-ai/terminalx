/** A label as it reads inside a sentence: "Checking VM requirements" becomes "checking VM requirements". */
export function midSentence(label: string): string {
  return label.toLowerCase().replace(/\bvm(s?)\b/g, "VM$1");
}
