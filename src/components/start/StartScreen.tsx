import { useCallback, useEffect, useRef, useState } from "react";
import { ListChecks } from "@/icons";
import { NewSessionView } from "@/components/session/NewSessionView";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { errorMessage, type FileInput, type ImageInput } from "@/lib/api";
import { onAppResume } from "@/lib/appResume";
import { cn } from "@/lib/cn";
import { registerFileDropTarget } from "@/lib/fileDrop";
import { attachProject, projectStartDialogOpen } from "@/lib/projectStart";
import { preloadChatChunks } from "@/lib/preloadChunks";
import { sendHeldFirstMessage } from "@/lib/sessionBackend";
import { refreshHarnesses, useSessionStore } from "@/lib/sessions";
import { openQuickSetup } from "@/lib/quickSetup";
import { HomeProjects } from "./HomeProjects";
import { OnboardingChecklist } from "./OnboardingChecklist";

/**
 * Unified Home / Start screen: renders the same calm centered emblem, heading,
 * and bottom-pinned 2-layer composer as New Session. When no projects exist yet,
 * the project pill in the composer tray offers Add project (open local folder,
 * clone from GitHub, or quick start). Dropping a folder anywhere on the screen
 * attaches it directly as a project. Under the composer, quietly, the recent projects and (while there are few) the
 * repositories the agents already work in, each a click from its new-session view.
 */
export function StartScreen({ onOpenSettings }: { onOpenSettings: (tab?: "agents" | "shortcuts") => void }) {
  const store = useSessionStore();
  const root = useRef<HTMLDivElement>(null);
  const [dragging, setDragging] = useState(false);
  const [dropError, setDropError] = useState<string | null>(null);
  const [setupOpen, setSetupOpen] = useState(false);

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

  return (
    <div ref={root} data-testid="start-screen" className="relative flex h-full min-h-0 flex-col overflow-hidden">
      <div className="pointer-events-none absolute right-5 top-3 z-10 flex items-center gap-1.5">
        <Button
          type="button"
          size="xs"
          variant="outline"
          data-testid="start-setup-guide-btn"
          className="pointer-events-auto rounded-full bg-card/80 text-xs text-muted-foreground backdrop-blur-sm hover:bg-surface-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40"
          onClick={() => setSetupOpen(true)}
        >
          <ListChecks className="size-3.5" />
          Setup guide
        </Button>
      </div>
      <NewSessionView
        onCreated={onCreated}
        onOpenSettings={onOpenSettings}
        externalError={dropError}
        footer={<HomeProjects onError={setDropError} />}
      />
      <Dialog open={setupOpen} onOpenChange={setSetupOpen}>
        <DialogContent
          width="max-w-[34rem]"
          data-testid="start-setup-guide-dialog"
          className="space-y-4 rounded-[24px]"
        >
          <div className="space-y-1 pr-6">
            <DialogTitle className="text-base font-semibold">Set up TerminalX</DialogTitle>
            <DialogDescription className="text-xs leading-relaxed text-muted-foreground">
              Check your coding agents, pick a first project, import browser logins, and grant optional desktop permissions.
            </DialogDescription>
          </div>
          <OnboardingChecklist
            onProjectChosen={() => setSetupOpen(false)}
            onOpenAgentsSettings={() => {
              setSetupOpen(false);
              onOpenSettings("agents");
            }}
            onLaunchQuickSetup={() => {
              setSetupOpen(false);
              openQuickSetup();
            }}
          />
        </DialogContent>
      </Dialog>
      <div
        aria-hidden
        className={cn(
          "pointer-events-none absolute inset-3 flex items-center justify-center rounded-2xl border-2 border-dashed border-accent/70 bg-background/90 text-sm font-medium transition-opacity",
          dragging ? "opacity-100" : "opacity-0",
        )}
      >
        Drop a folder to open it as a project
      </div>
    </div>
  );
}
