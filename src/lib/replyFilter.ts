/**
 * Strips the stock "You're absolutely right!" sycophantic opener from the start
 * of an assistant reply when Settings → General → Hide “You’re absolutely right”
 * is enabled (PRO-147).
 *
 * Only strips when substantive text remains afterwards so a reply consisting
 * solely of that sentence is never erased to blank.
 */
const SYCOPHANTIC_OPENER = /^(?:\s*(?:You['’]re|You are)\s+absolutely\s+right\b(?:[ \t]*[!.,:—–-]+)*(?:\s+|$))+/i;

export function stripSycophanticOpener(text: string): string {
  if (!text) return text;
  const match = SYCOPHANTIC_OPENER.exec(text);
  if (!match) return text;
  const rest = text.slice(match[0].length);
  return rest.trim().length > 0 ? rest : text;
}
