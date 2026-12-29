import { useEffect, useState } from "react";
import type { PrCheck } from "@/lib/api";
import type { GitSource } from "@/lib/gitSource";
import { isFailingCheck } from "@/lib/checks";

/** GitHub's own wrap-up lines, which only repeat that something failed. */
const EMPTY = /^(process completed with exit code|the operation was canceled|error: script .* exited|command failed with exit code|elifecycle|exit code)/i;
// eslint-disable-next-line no-control-regex
const COLOURS = /(?:\x1b|\^\[)\[[0-9;]*m/g;
const STAMP = /^\uFEFF?\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z ?/;

/** What a line of a log says failed, by how much it can be trusted to name it: a failed test, a marked error, any error. */
const NAMES: RegExp[] = [
  /^\s*(?:✗|✘|×|✕|●|FAIL(?:ED)?\b:?|--- FAIL:|not ok \d+ -?)\s*(\S.*)$/,
  /^\s*##\[error\]\s*(\S.*)$/,
  /(?:^|\s)((?:[\w./-]+\(\d+,\d+\): )?error(?:\s?\[?[A-Z]+\d+\]?)?:\s*\S.*)$/i,
];

/** The first line of a failed check's log that names what went wrong, or null when none does. */
export function causeOfLog(text: string): string | null {
  const lines = text.split(/\r\n?|\n/).map((line) => {
    const columns = line.split("\t");
    return (columns.length < 3 ? line : columns.slice(2).join("\t")).replace(STAMP, "").replace(COLOURS, "").trimEnd();
  });
  for (const name of NAMES) {
    for (const line of lines) {
      const said = name.exec(line)?.[1]?.replace(/\s*\[\d+(?:\.\d+)?\s?m?s\]\s*$/, "").trim();
      if (said && !EMPTY.test(said)) return said.length > 160 ? `${said.slice(0, 159).trimEnd()}…` : said;
    }
  }
  return null;
}

// A finished run's log does not change, so each is read once however often the panel is opened.
const read = new Map<string, Promise<string | null>>();
/** More failures than this are one cause seen many times, and not worth a log each. */
export const CAUSES_READ = 3;

/** The cause of each of the first few failed checks, by the check's address, as their logs are read. */
export function useCheckCauses(source: Pick<GitSource, "key" | "checkLog">, prUrl: string, checks: readonly PrCheck[], enabled: boolean): Record<string, string> {
  const [causes, setCauses] = useState<Record<string, string>>({});
  const wanted = enabled && source.checkLog ? checks.filter((check) => isFailingCheck(check) && check.url && check.actions).slice(0, CAUSES_READ) : [];
  const key = wanted.map((check) => `${check.url}\0${check.completedAt ?? ""}`).join("\n");
  useEffect(() => {
    if (!key) return;
    let alive = true;
    for (const check of wanted) {
      const id = `${source.key}\0${check.url}\0${check.completedAt ?? ""}`;
      let cause = read.get(id);
      if (!cause) {
        cause = Promise.resolve(source.checkLog!(prUrl, check.url!, true)).then((log) => causeOfLog(log?.text ?? ""));
        read.set(id, cause);
        // A log that could not be read is asked for again next time; the row keeps GitHub's own line meanwhile.
        cause.catch(() => read.delete(id));
      }
      cause.then((said) => { if (alive && said) setCauses((was) => was[check.url!] === said ? was : { ...was, [check.url!]: said }); }, () => {});
    }
    return () => { alive = false; };
    // `key` names every check that is read.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, source, prUrl]);
  return causes;
}
