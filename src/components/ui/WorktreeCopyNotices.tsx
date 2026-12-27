import { useEffect, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { CheckCircle2, TriangleAlert } from "@/icons";
import { CornerNotice } from "@/components/ui/CornerNotice";
import type { SessionEntry } from "@/types/session";
import type { WorktreeCopyReport } from "@/types/repositorySettings";

/** The session-start step: 'Copied .env.local and 2 other files'. */
export function copiedStepText(report: Pick<WorktreeCopyReport, "copiedCount" | "firstCopied">): string | null {
  if (report.copiedCount < 1) return null;
  const first = report.firstCopied ?? "a file";
  const others = report.copiedCount - 1;
  return others === 0 ? `Copied ${first}` : `Copied ${first} and ${others} other file${others === 1 ? "" : "s"}`;
}

/** Creation warnings stay visible until dismissed, with bounded path details. */
export function WorktreeCopyNotices() {
  const [notices, setNotices] = useState<{ id: string; name: string; report: WorktreeCopyReport }[]>([]);
  useEffect(() => {
    let live = true;
    const listening = listen<SessionEntry>("session_created", ({ payload }) => {
      const report = payload.worktreeBase?.fileCopy;
      if (live && report && (report.copiedCount > 0 || report.error || report.skipped.length || report.warnings?.length)) {
        setNotices((current) => [...current.filter((item) => item.id !== payload.id), { id: payload.id, name: payload.worktreeName ?? payload.title, report }]);
      }
    });
    void listening.catch(() => {});
    return () => { live = false; void listening.then((unlisten) => unlisten()).catch(() => {}); };
  }, []);
  return <>{notices.map(({ id, name, report }) => {
    const more = report.skippedCount - report.skipped.length;
    const copied = copiedStepText(report);
    const warnings = report.warnings ?? [];
    const clean = !report.error && !report.skipped.length && !warnings.length && more <= 0;
    return (
      <CornerNotice
        key={id}
        icon={clean ? CheckCircle2 : TriangleAlert}
        tone={clean ? "done" : "attention"}
        title={copied ?? "Files were not copied"}
        onDismiss={() => setNotices((current) => current.filter((notice) => notice.id !== id))}
        dismissLabel={`Dismiss file copy notice for ${name}`}
      >
        <p>Into the new workspace {name}</p>
        {report.error && <p className="mt-1 text-warning">{report.error}</p>}
        {(report.skipped.length > 0 || more > 0) && <>
          <p className="mt-1.5 font-medium text-foreground">Skipped</p>
          <ul className="max-h-48 overflow-y-auto scrollbar-thin">
            {report.skipped.map(({ path, reason }, index) => <li key={`${index}:${path}`} className="break-all">{path}: {reason}</li>)}
          </ul>
          {more > 0 && <p>{more} additional files skipped.</p>}
        </>}
        {warnings.length > 0 && <>
          <p className="mt-1.5 font-medium text-foreground">Copied, but check</p>
          <ul aria-label="Copied with warnings" className="max-h-48 overflow-y-auto scrollbar-thin">
            {warnings.map(({ path, reason }, index) => <li key={`${index}:${path}`} className="break-all">{path}: {reason}</li>)}
          </ul>
        </>}
      </CornerNotice>
    );
  })}</>;
}
