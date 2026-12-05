import { useCallback } from "react";
import { NewSessionView } from "@/components/session/NewSessionView";
import { sendHeldFirstMessage } from "@/lib/sessionBackend";
import type { FileInput, ImageInput } from "@/lib/api";

/** Everyday welcome view: unified calm Home / New Session composer. */
export function WelcomeScreen() {
  const onCreated = useCallback(
    (sessionId: string, tabId: string, text: string, images?: ImageInput[], files?: FileInput[]) => {
      void sendHeldFirstMessage(sessionId, tabId, text, images, files).catch((e) =>
        console.error("first send failed", e),
      );
    },
    [],
  );
  return <NewSessionView onCreated={onCreated} />;
}
