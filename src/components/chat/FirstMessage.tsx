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
    <div data-testid="first-message" className="min-w-0">
      <SendingMessage message={message} cwd={session.cwd} failed={failed} />
      {failed && (
        <p role="alert" className="mb-4 px-1 text-body wrap-anywhere text-warning">Couldn't send the first message: {message.error}</p>
      )}
    </div>
  );
}
