import { useEffect, useRef, useState } from "react";
import { AlertCircle, Bot, CheckCircle2, CircleX, Copy, ExternalLink, FileX, GitBranch, GitBranchPlus, GlobeLock, Link2Off, MessageCircleQuestion, Play, RotateCw, Target, TriangleAlert } from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { MachineNoticeCard, MachineToasts } from "@/components/machines/MachineToasts";
import { AgentMark } from "@/components/AgentMark";
import { AskNotice } from "@/components/ui/AskNotice";
import { Button } from "@/components/ui/button";
import { CopySwap } from "@/components/ui/CopySwap";
import { CornerNotice } from "@/components/ui/CornerNotice";
import { dismissNotice, openNotice, useNotices } from "@/lib/notify";
import { useSessionStore } from "@/lib/sessions";
import { WorkspaceSetupToasts } from "@/components/terminal/WorkspaceSetupNotice";
import { AgentLoginToasts } from "@/components/settings/AgentLoginToasts";
import { SettingsLinkToasts } from "@/components/settings/SettingsLinkToasts";
import { ShortcutSaveToasts } from "@/components/settings/ShortcutSaveToasts";
import { copyText } from "@/lib/clipboard";
import { dismissAttachmentNotice, useAttachmentNotices, type AttachmentNotice } from "@/lib/attachmentNotices";
import { dismissError, errorToastText, runErrorAction, useErrorToasts, type ErrorToast, type ErrorToastAction } from "@/lib/errorToasts";

const ACTION_ICONS = { retry: RotateCw, branch: GitBranch, "branch-plus": GitBranchPlus, external: ExternalLink, bot: Bot, copy: Copy } as const;

/** In-app notices, bottom right; clicking one goes to the session. */
export function Toasts() {
  const notices = useNotices();
  const errors = useErrorToasts();
  const attachmentNotices = useAttachmentNotices();
  const store = useSessionStore();
  return (
    <>
      <WorkspaceSetupToasts />
      <AgentLoginToasts />
      <SettingsLinkToasts />
      <ShortcutSaveToasts />
      <MachineToasts />
      {notices.map((n) => {
        if (n.action === "open") return <MachineNoticeCard key={n.id} notice={n} />;
        const session = store.sessions.find((s) => s.id === n.sessionId);
        // One card for one tab, whichever of its notices raised it: an answer on its way is not lost with the next request.
        if (n.asks) return <AskNotice key={`ask:${n.sessionId}:${n.tabId}`} notice={n} session={session} onScreen={store.selectedSessionId === n.sessionId} />;
        const tab = session?.tabs.find((t) => t.id === n.tabId);
        const Icon = n.kind === "started" ? Play : n.kind === "waiting" ? MessageCircleQuestion : n.kind === "failed" ? AlertCircle : CheckCircle2;
        return (
          <CornerNotice
            key={n.id}
            icon={Icon}
            tone={n.kind === "waiting" ? "attention" : n.kind === "failed" ? "failed" : n.kind === "started" ? "working" : "done"}
            title={<span className="flex min-w-0 items-center gap-1.5">
              {(tab?.harness ?? n.harness) && <AgentMark id={(tab?.harness ?? n.harness)!} className="size-3.5 shrink-0" />}
              <span className="truncate">{n.title}</span>
            </span>}
            onOpen={() => openNotice(n)}
            onDismiss={() => dismissNotice(n.id)}
          >
            <span className="block truncate">{n.body}</span>
          </CornerNotice>
        );
      })}
      {attachmentNotices.map((notice) => <AttachmentNoticeCard key={notice.id} notice={notice} />)}
      {errors.map((toast) => <ErrorToastCard key={toast.id} toast={toast} />)}
    </>
  );
}

/**
 * A failed action (PRO-326): it stays until closed, since a failure the
 * reader did not see is the one they repeat, and its text copies whole for
 * a bug report. Escape on it closes it, as its close button does.
 */
function ErrorToastCard({ toast }: { toast: ErrorToast }) {
  const [copy, setCopy] = useState<"idle" | "copied" | "failed">("idle");
  const [running, setRunning] = useState<string | null>(null);
  const reset = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(reset.current), []);
  const onCopy = () => {
    window.clearTimeout(reset.current);
    copyText(errorToastText(toast)).then(() => setCopy("copied"), () => setCopy("failed"));
    reset.current = window.setTimeout(() => setCopy("idle"), 2000);
  };
  const onAction = (action: ErrorToastAction) => {
    if (running) return;
    setRunning(action.label);
    void runErrorAction(toast.id, action).finally(() => setRunning(null));
  };
  const success = toast.tone === "success";
  const Icon = success ? CheckCircle2
    : toast.icon === "branch" ? GitBranch
    : toast.icon === "link-off" ? Link2Off
    : toast.icon === "globe-lock" ? GlobeLock
    // Not a failure: a goal sent where goals do not work, said in the colour of a warning.
    : toast.icon === "target" ? Target
    : CircleX;
  const warning = toast.tone === "warning" || toast.icon === "globe-lock" || toast.icon === "target";
  return (
    <CornerNotice
      role={success ? "status" : "alert"}
      data-error-toast=""
      data-toast-tone={toast.tone}
      data-tone={toast.tone}
      icon={Icon}
      tone={success ? "done" : warning ? "attention" : "failed"}
      title={<>
        {toast.title ?? toast.action}
        {toast.count > 1 && <span className="ms-1.5 text-support font-normal text-faint" aria-label={`${toast.count} times`}>×{toast.count}</span>}
      </>}
      onDismiss={() => dismissError(toast.id)}
      dismissLabel="Close"
      actions={!!(toast.actions?.length || (!success && toast.copy !== false)) && <>
        {toast.actions?.map((action) => {
          const Glyph = action.icon && ACTION_ICONS[action.icon];
          return (
            <Button key={action.label} size="sm" variant={action.primary ? "secondary" : "ghost"} disabled={!!running} aria-busy={running === action.label || undefined} onClick={() => onAction(action)}>
              {action.icon === "retry" && running === action.label ? <ProcessingMark size="icon" tone="current" decorative /> : Glyph ? <Glyph /> : null}
              {action.label}
            </Button>
          );
        })}
        {!success && toast.copy !== false && (
          <Button size="sm" variant="ghost" onClick={onCopy}>
            <CopySwap copied={copy === "copied"} />
            {copy === "copied" ? "Copied" : copy === "failed" ? "Couldn't copy" : "Copy error"}
          </Button>
        )}
      </>}
    >
      {/* What failed is the heading; the error itself is under it, on a line of its own (17.09). */}
      {((toast.title && toast.action) || toast.cause) && (
        <div className="max-h-40 overflow-y-auto scrollbar-thin">
          {toast.title && toast.action ? <div>{toast.action}.</div> : null}
          {toast.cause && (toast.title && toast.detail === "line"
            ? <div className="mt-1 truncate font-mono text-foreground" title={toast.cause} data-error-detail="">{toast.cause}</div>
            : <div className="font-mono text-foreground" data-error-detail="">{toast.cause}</div>)}
        </div>
      )}
      <span className="sr-only" aria-live="polite">{copy === "copied" ? "Error copied to the clipboard" : ""}</span>
    </CornerNotice>
  );
}

/**
 * Files offered to a message that were not all attached (PRO-290, screen
 * 03.23): the message was full (a warning), or a file was refused (its name,
 * its size). The composer's line above the draft keeps the counts.
 */
function AttachmentNoticeCard({ notice }: { notice: AttachmentNotice }) {
  return (
    <CornerNotice
      data-attachment-notice={notice.kind}
      icon={notice.kind === "limit" ? TriangleAlert : FileX}
      tone={notice.kind === "limit" ? "attention" : "failed"}
      title={notice.title}
      onDismiss={() => dismissAttachmentNotice(notice.id)}
    >
      {notice.body}
    </CornerNotice>
  );
}
