import { useCallback, useState } from "react";
import { Sparkles, X } from "@/icons";
import { NewSessionView } from "@/components/session/NewSessionView";
import { Button } from "@/components/ui/button";
import { sendHeldFirstMessage } from "@/lib/sessionBackend";
import { usePrefs } from "@/lib/prefs";
import { dismissQuickSetup, shouldPromptQuickSetup } from "@/lib/quickSetup";
import { useSessionStore } from "@/lib/sessions";
import type { FileInput, ImageInput } from "@/lib/api";
import { QuickSetupFlow } from "./QuickSetupFlow";

export interface WelcomeScreenProps {
  /**
   * Optional callback provided by AppShell to open the shared Quick Setup modal.
   * When omitted (e.g. standalone rendering), WelcomeScreen hosts QuickSetupFlow locally.
   */
  onOpenQuickSetup?: () => void;
  /** Optional shortcut into Settings tabs from Quick Setup. */
  onOpenSettings?: (tab?: "agents" | "machines" | "shortcuts") => void;
}

/**
 * Everyday welcome view: unified calm Home / New Session composer.
 * For brand-new users (`onboardingStatus === "pending"` with no projects yet),
 * shows a lightweight, skippable 60-second Quick Setup prompt without blocking the composer.
 * Returning users (completed/dismissed or already having projects) are never nagged.
 */
export function WelcomeScreen({ onOpenQuickSetup, onOpenSettings }: WelcomeScreenProps = {}) {
  const store = useSessionStore();
  const prefs = usePrefs();
  const [localQuickSetupOpen, setLocalQuickSetupOpen] = useState(false);

  const onCreated = useCallback(
    (sessionId: string, tabId: string, text: string, images?: ImageInput[], files?: FileInput[]) => {
      void sendHeldFirstMessage(sessionId, tabId, text, images, files).catch((e) =>
        console.error("first send failed", e),
      );
    },
    [],
  );

  const showPrompt = shouldPromptQuickSetup(
    prefs,
    Array.isArray(store.projects) ? store.projects : [],
  );

  const handleOpenQuickSetup = useCallback(() => {
    if (onOpenQuickSetup) {
      onOpenQuickSetup();
    } else {
      setLocalQuickSetupOpen(true);
    }
  }, [onOpenQuickSetup]);

  const handleDismiss = useCallback(() => {
    dismissQuickSetup();
  }, []);

  return (
    <div className="relative flex h-full min-h-0 flex-col overflow-hidden">
      {showPrompt && (
        <div
          data-testid="welcome-quick-setup-banner"
          className="pointer-events-none absolute inset-x-4 top-3 z-10 flex justify-center"
        >
          <div className="pointer-events-auto flex flex-wrap items-center gap-2 rounded-full border border-hairline bg-card/90 px-3.5 py-1.5 text-xs shadow-sm backdrop-blur-sm">
            <Sparkles aria-hidden className="size-3.5 shrink-0 text-accent" />
            <span className="text-foreground/90">New to TerminalX?</span>
            <span className="hidden text-muted-foreground sm:inline">
              Check agents, SSH hosts, and starter defaults in 60 seconds.
            </span>
            <Button
              type="button"
              size="xs"
              variant="default"
              className="rounded-full text-xs"
              data-testid="welcome-open-quick-setup"
              onClick={handleOpenQuickSetup}
            >
              Quick setup
            </Button>
            <Button
              type="button"
              size="xs"
              variant="ghost"
              className="size-6 rounded-full p-0 text-muted-foreground hover:text-foreground"
              aria-label="Dismiss quick setup prompt"
              data-testid="welcome-dismiss-quick-setup"
              onClick={handleDismiss}
            >
              <X className="size-3.5" />
            </Button>
          </div>
        </div>
      )}
      <NewSessionView onCreated={onCreated} />
      {!onOpenQuickSetup && (
        <QuickSetupFlow
          open={localQuickSetupOpen}
          onOpenChange={setLocalQuickSetupOpen}
          onOpenSettings={onOpenSettings}
        />
      )}
    </div>
  );
}
