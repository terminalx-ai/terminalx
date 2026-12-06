import type { FirstMessagePreview } from "@/lib/agentEvents";
import type { WorkspaceSetup } from "@/lib/workspaceSetup";
import type { SessionEntry } from "@/types/session";
import { SendingMessage } from "./TurnBlock";

/** The reader's Create prompt stays visible until the tab log has a real prompt. */
export function FirstMessage({ message, session }: {
  message: FirstMessagePreview;
  session: SessionEntry;
  agent: string;
  setup?: WorkspaceSetup;
}) {
  const failed = message.error !== null;

  return (
    <div data-testid="first-message">
      <SendingMessage message={message} cwd={session.cwd} failed={failed} />
      {failed ? (
        <p role="alert" className="mb-4 px-1 text-xs text-warning">Couldn't send the first message: {message.error}</p>
      ) : (
        <div role="status" className="mb-3.5 inline-flex items-center gap-1.5 text-xs font-medium text-muted-foreground" data-testid="working-line">
          <span className="text-shimmer">Working</span>
        </div>
      )}
    </div>
  );
}
