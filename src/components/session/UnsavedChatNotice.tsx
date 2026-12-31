import { Notice } from "@/components/ui/page";
import { useUnsavedChat } from "@/lib/unsavedChats";

/** Above the message field for as long as entries of the chat can't be saved: they are only in memory until then. */
export function UnsavedChatNotice({ sessionId, tabId }: { sessionId: string; tabId: string }) {
  const unsaved = useUnsavedChat(sessionId, tabId);
  if (!unsaved) return null;
  return (
    <section aria-label="Chat not saved" data-testid="chat-unsaved" className="mx-auto w-full max-w-[var(--conversation-max-width,780px)] shrink-0 bg-chat px-6 pb-2 @max-[520px]:px-3.5">
      <Notice tone="attention" title="This chat can't be saved right now.">
        {unsaved.full
          ? "Free some disk space and keep TerminalX open. What is missing is saved as soon as there is room."
          : "TerminalX keeps trying. Keep it open until this message is gone."}
        {unsaved.cut && " Some of it can no longer be kept."}
      </Notice>
    </section>
  );
}
