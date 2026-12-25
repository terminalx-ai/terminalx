import { invoke } from "@tauri-apps/api/core";
import { errorMessage } from "@/lib/api";
import { openExternalWebUrl } from "@/lib/externalUrl";
import { isMac } from "@/lib/platform";

export const MANUAL_DOWNLOAD_URL = "https://terminalx.ai/download";

/** What `app_update_check` answers when no feed, or none with a build for this system, was found (`updater.rs`). */
export const NO_UPDATE_FEED = "no_update_feed";

/** There is no update information for this system: whether a newer version is out is not known. */
export class NoUpdateFeed extends Error {
  constructor() {
    super(NO_UPDATE_FEED);
  }
}

export type UpdateStage = "check" | "download" | "install";

export class UpdateStageError extends Error {
  readonly stage: UpdateStage;
  readonly raw: string;

  constructor(stage: UpdateStage, cause: unknown) {
    const raw = errorMessage(cause);
    super(raw);
    this.name = "UpdateStageError";
    this.stage = stage;
    this.raw = raw;
  }
}

const INSTALL_ERROR_PATTERN = /read[- ]?only|erofs|translocat|permission denied|eacces|eperm|not writable|cannot replace|could not replace|failed to replace|install|signature|checksum|verify|corrupt|quarantine|code sign/i;

export function classifyUpdateFailure(error: unknown, downloaded: boolean): { stage: "download" | "install"; raw: string } {
  if (error instanceof UpdateStageError && (error.stage === "download" || error.stage === "install")) {
    return { stage: error.stage, raw: error.raw };
  }
  const raw = errorMessage(error);
  if (downloaded || INSTALL_ERROR_PATTERN.test(raw)) {
    return { stage: "install", raw };
  }
  return { stage: "download", raw };
}

function formatMegabytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

export function formatDownloadStopped(pct: number, receivedBytes: number, totalBytes: number): string {
  if (totalBytes > 0 && receivedBytes > 0) {
    return `The download stopped at ${pct}% (${formatMegabytes(receivedBytes)} of ${formatMegabytes(totalBytes)})`;
  }
  if (receivedBytes > 0) {
    return `The download stopped after ${formatMegabytes(receivedBytes)}`;
  }
  if (pct > 0) {
    return `The download stopped at ${pct}%`;
  }
  return "The download stopped before any update data arrived";
}

/** Translate raw OS/updater install errors into plain words for the toast and About row. */
export function plainInstallError(raw: string): string {
  if (/read[- ]?only|erofs|translocat|not writable|permission denied|eacces|eperm|cannot replace|could not replace|failed to replace/i.test(raw)) {
    return isMac
      ? "TerminalX is in a folder macOS keeps read-only (such as Downloads or a disk image). Move TerminalX to Applications and try again"
      : "TerminalX is in a folder that cannot be updated in place. Move TerminalX to a writable folder and try again";
  }
  if (/signature|checksum|verify|corrupt|code sign/i.test(raw)) {
    return "The downloaded update could not be verified. Try again or download it from terminalx.ai";
  }
  return "TerminalX could not replace the installed app";
}

export function openManualDownload(): Promise<void> {
  return openExternalWebUrl(MANUAL_DOWNLOAD_URL);
}

export function revealInstalledApp(): Promise<void> {
  return invoke<void>("reveal_app_in_finder");
}
