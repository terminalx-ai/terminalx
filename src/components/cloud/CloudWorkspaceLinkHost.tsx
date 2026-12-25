import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { getAccount, refreshAccount, signIn, useAccount } from "@/lib/account";
import { findCloudWorkspace, getCloudCatalog, refreshCloudWorkspaces } from "@/lib/cloudCatalog";
import { errorCode } from "@/lib/cloudTerminals";
import {
  copyWorkspaceLink,
  workspaceWebUrl,
  type WorkspaceLink,
  type ResolvedWorkspaceLink,
} from "@/lib/cloudWorkspaceLinks";
import { getSessionStore, selectCloudSession, selectCloudWorkspace } from "@/lib/sessions";
import { activatePeer } from "@/lib/sessionTabs";
import { registerShortcut } from "@/lib/hotkeys";
import { cloudSessionKey, cloudWorkspaceKey, parseCloudWorkspaceKey } from "@/types/target";

type LinkFailure = {
  title: string;
  description: string;
};

function describeLinkFailure(error: unknown): LinkFailure {
  const code = errorCode(error);
  if (code === "cloud_workspace_access_denied") {
    return {
      title: "This workspace hasn't been shared with you",
      description:
        "This workspace hasn't been shared with you yet. Ask the workspace owner or an organization admin for access.",
    };
  }
  if (code === "cloud_workspace_wrong_organization") {
    return {
      title: "You can't open this workspace",
      description:
        "This workspace belongs to an organization your current account is not a member of.",
    };
  }
  if (code === "cloud_workspace_not_found") {
    return {
      title: "Workspace not found",
      description:
        "This workspace may have been deleted or the link may be incorrect.",
    };
  }
  return {
    title: "Could not open workspace",
    description:
      "This workspace could not be reached right now. Try opening the link again.",
  };
}

let externalListener: ((link: WorkspaceLink) => void) | null = null;
let queuedExternalLink: WorkspaceLink | null = null;

/** Forward a validated workspace link from the shared desktop-link router. */
export function requestWorkspaceLink(link: WorkspaceLink): void {
  if (externalListener) {
    externalListener(link);
  } else {
    queuedExternalLink = link;
  }
}

/** Retains cold-start links through sign-in. Resolving and selecting are read-only;
 * a stopped machine still needs the workspace's ordinary Resume action. */
export function CloudWorkspaceLinkHost() {
  const { status } = useAccount();
  const [link, setLink] = useState<WorkspaceLink | null>(() => {
    const queued = queuedExternalLink;
    queuedExternalLink = null;
    return queued;
  });
  const [failure, setFailure] = useState<LinkFailure | null>(null);

  useEffect(() => {
    externalListener = (incoming) => {
      setLink(incoming);
      setFailure(null);
    };
    if (queuedExternalLink) {
      const queued = queuedExternalLink;
      queuedExternalLink = null;
      setLink(queued);
      setFailure(null);
    }
    return () => {
      externalListener = null;
    };
  }, []);

  useEffect(() => {
    let live = true;
    let request = 0;
    const read = () => {
      const version = ++request;
      void invoke<WorkspaceLink | null>("cloud_workspace_link_pending")
        .then((pending) => {
          if (live && version === request && pending) {
            setLink(pending);
            setFailure(null);
          }
        })
        .catch(() => undefined);
    };
    const subscription = listen("cloud_workspace_link_requested", read);
    read();
    return () => {
      live = false;
      void subscription.then((unlisten) => unlisten()).catch(() => undefined);
    };
  }, []);

  useEffect(() => {
    const copy = () => {
      const store = getSessionStore();
      const selected = store.selectedCloudWorkspace ?? store.selectedSessionId;
      const target = selected ? parseCloudWorkspaceKey(selected) : null;
      const item = target ? findCloudWorkspace(getCloudCatalog(), target.orgId, target.workspaceId) : null;
      if (!item) return false;
      const orgSlug = getAccount().status.organizations?.find((org) => org.id === item.workspace.orgId)?.slug;
      if (!workspaceWebUrl(item.workspace, orgSlug)) return false;
      void copyWorkspaceLink(item.workspace, orgSlug).catch(() =>
        setFailure({
          title: "Could not copy link",
          description: "Could not copy the workspace link to your clipboard.",
        }),
      );
    };
    return registerShortcut("workspace.copyLink", copy);
  }, []);

  const signedIn = status.state === "signed-in";
  const account = status.context?.account;

  useEffect(() => {
    if (!link || !signedIn) return;
    let active = true;
    setFailure(null);
    const open = async () => {
      await refreshAccount();
      const result = await invoke<ResolvedWorkspaceLink>("cloud_workspace_link_resolve", { link });
      await refreshCloudWorkspaces(result.orgId);
      if (!active || getAccount().status.context?.account !== account) return;
      if (link.session) {
        const sessionKey = cloudSessionKey(result.orgId, result.workspaceId, link.session);
        selectCloudSession(sessionKey);
        if (link.tab) activatePeer(sessionKey, { kind: "agent", id: link.tab });
        if (link.turn && typeof window !== "undefined") {
          window.location.hash = `turn=${encodeURIComponent(link.turn)}`;
        }
      } else {
        selectCloudWorkspace(cloudWorkspaceKey(result.orgId, result.workspaceId));
      }
      await invoke("cloud_workspace_link_clear", { link });
      if (active) setLink(null);
    };
    void open().catch((error: unknown) => {
      if (active) setFailure(describeLinkFailure(error));
    });
    return () => {
      active = false;
    };
  }, [link, signedIn, account]);

  const close = () => {
    if (link) void invoke("cloud_workspace_link_clear", { link }).catch(() => undefined);
    setLink(null);
    setFailure(null);
  };

  if (!link && !failure) return null;

  return (
    <Dialog open onOpenChange={(open) => { if (!open) close(); }}>
      <DialogContent data-testid="cloud-workspace-link-dialog">
        <DialogTitle>{failure ? failure.title : "Open cloud workspace"}</DialogTitle>
        <DialogDescription>
          {failure
            ? failure.description
            : signedIn
              ? "Checking workspace access…"
              : "Sign in to open this workspace."}
        </DialogDescription>
        <div className="flex items-center justify-end gap-2">
          {!signedIn && !failure && (
            <Button
              onClick={() =>
                void signIn().catch(() =>
                  setFailure({
                    title: "Could not start sign-in",
                    description: "Try signing in again to open this workspace.",
                  }),
                )
              }
            >
              Sign in
            </Button>
          )}
          {failure && (
            <Button variant="outline" onClick={close}>
              Close
            </Button>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
