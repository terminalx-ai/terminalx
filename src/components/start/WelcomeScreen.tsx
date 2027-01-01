import { useCallback, type ReactNode } from "react";
import { FrontDesk, type DeskBox } from "@/components/desk/FrontDesk";
import { NewSessionView } from "@/components/session/NewSessionView";
import { sendHeldFirstMessage } from "@/lib/sessionBackend";
import { useSetupGuideHeld } from "@/lib/quickSetup";
import type { FileInput, ImageInput } from "@/lib/api";
import { SetupGuidePage } from "./SetupGuide";

const desk = (greeting: ReactNode, box: DeskBox) => <FrontDesk greeting={greeting} box={box} />;

/**
 * Home once there is a project: the front desk over the composer, ready to type. While the setup guide is under
 * way it goes on here, since adding the project is what swapped the start screen for this one.
 */
export function WelcomeScreen({ onOpenSettings }: { onOpenSettings?: (tab?: "agents" | "machines" | "shortcuts") => void } = {}) {
  const guide = useSetupGuideHeld();
  const onCreated = useCallback(
    (sessionId: string, tabId: string, text: string, images?: ImageInput[], files?: FileInput[]) => {
      void sendHeldFirstMessage(sessionId, tabId, text, images, files).catch((e) =>
        console.error("first send failed", e),
      );
    },
    [],
  );
  return (
    <div className="relative flex h-full min-h-0 flex-col overflow-hidden">
      {guide ? <SetupGuidePage onOpenSettings={onOpenSettings} /> : <NewSessionView onCreated={onCreated} desk={desk} />}
    </div>
  );
}
