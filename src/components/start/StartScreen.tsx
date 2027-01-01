import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { NewSessionView } from "@/components/session/NewSessionView";
import { Button } from "@/components/ui/button";
import { errorMessage, type FileInput, type ImageInput } from "@/lib/api";
import { onAppResume } from "@/lib/appResume";
import { cn } from "@/lib/cn";
import { registerFileDropTarget } from "@/lib/fileDrop";
import { attachProject, projectStartDialogOpen } from "@/lib/projectStart";
import { preloadChatChunks } from "@/lib/preloadChunks";
import { sendHeldFirstMessage } from "@/lib/sessionBackend";
import { refreshHarnesses, useSessionStore } from "@/lib/sessions";
import { openQuickSetup, shouldPromptQuickSetup, useSetupGuideHeld } from "@/lib/quickSetup";
import { usePrefs } from "@/lib/prefs";
import { FrontDesk, type DeskBox } from "@/components/desk/FrontDesk";
import { HomeProjects } from "./HomeProjects";
import { SetupGuidePage } from "./SetupGuide";

/**
 * Home: the front desk (`FrontDesk`), what waits for this person and what is finished, over the same composer as New
 * Session. The composer stands at the bottom and stays there, whatever the desk has to show. When no projects exist
 * yet, the project pill in the composer tray offers Add project (open local folder, clone from GitHub, or quick
 * start). Dropping a folder anywhere on the screen attaches it directly as a project. At the end of the desk, quietly,
 * the recent projects and (while there are few) the repositories the agents already work in, each a click from its
 * new-session view.
 *
 * On a first run the setup guide takes its place until it is finished or skipped. Skipped, one quiet line leads back
 * to it while there is nothing here to work on.
 */
export function StartScreen({ onOpenSettings, hasCloud = false }: {
  onOpenSettings: (tab?: "agents" | "machines" | "shortcuts") => void;
  /** An organization's cloud workspaces are there to work in: nothing on this computer has to be set up first. */
  hasCloud?: boolean;
}) {
  const store = useSessionStore();
  const root = useRef<HTMLDivElement>(null);
  const [dragging, setDragging] = useState(false);
  const [dropError, setDropError] = useState<string | null>(null);
  const prefs = usePrefs();
  const held = useSetupGuideHeld();
  const guide = !hasCloud && (held || shouldPromptQuickSetup(prefs, store.projects)) && prefs.onboardingStatus === "pending";

  const onCreated = useCallback(
    (sessionId: string, tabId: string, text: string, images?: ImageInput[], files?: FileInput[]) => {
      void sendHeldFirstMessage(sessionId, tabId, text, images, files).catch((e) =>
        console.error("first send failed", e),
      );
    },
    [],
  );

  useEffect(() => {
    preloadChatChunks();
  }, []);

  useEffect(
    () =>
      registerFileDropTarget({
        element: () => root.current,
        anywhere: true,
        onDragChange: (over, kind) => setDragging(over && kind === "files"),
        onDrop: async (paths) => {
          // A dialog over the screen is its own task: a drop on it adds nothing behind it.
          if (!paths.length || projectStartDialogOpen()) return;
          setDropError(null);
          try {
            await attachProject(paths[0]);
          } catch (cause) {
            const message = errorMessage(cause);
            setDropError(message.startsWith("Not a directory") ? "Drop a folder to open it as a project." : message);
          }
        },
      }),
    [],
  );

  const known = store.harnesses.length > 0;
  const noAgent = known && !store.harnesses.some((harness) => harness.available);
  useEffect(() => {
    if (!noAgent) return;
    return onAppResume(() => {
      void refreshHarnesses().catch(() => {});
    });
  }, [noAgent]);

  const setUpMore = prefs.onboardingStatus === "dismissed" && store.loaded && store.projects.length === 0 && !hasCloud;
  const desk = useCallback((greeting: ReactNode, box: DeskBox) => (
    <FrontDesk greeting={greeting} box={box}>
      <HomeProjects onError={setDropError} />
      {setUpMore && (
        <div className="mt-6 flex justify-center">
          <Button variant="ghost" size="sm" data-testid="start-setup-guide-btn" onClick={openQuickSetup}>Continue setting up</Button>
        </div>
      )}
    </FrontDesk>
  ), [setUpMore]);

  return (
    <div ref={root} data-testid="start-screen" className="relative flex h-full min-h-0 flex-col overflow-hidden">
      {guide ? <SetupGuidePage onOpenSettings={onOpenSettings} /> : (
        <NewSessionView
          onCreated={onCreated}
          onOpenSettings={onOpenSettings}
          externalError={dropError}
          desk={desk}
        />
      )}
      <div
        aria-hidden
        className={cn(
          "pointer-events-none absolute inset-3 flex items-center justify-center rounded-2xl border-2 border-dashed border-accent/70 bg-background/90 text-body font-medium transition-opacity",
          dragging ? "opacity-100" : "opacity-0",
        )}
      >
        Drop a folder to open it as a project
      </div>
    </div>
  );
}
