import { useEffect, useState } from "react";
import { Search } from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { Button } from "@/components/ui/button";
import { Segmented, TextField } from "@/components/ui/controls";
import { OnyxSelect } from "@/components/ui/select";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { IssueListItem } from "@/components/issues/IssueListItem";
import { errorMessage, issues as issuesApi, type Issue, type IssueTeam } from "@/lib/api";
import { issueFilterKey } from "@/lib/issueListFilter";
import { usePrefs } from "@/lib/prefs";
import { linkSessionIssue } from "@/lib/sessions";
import type { IssueRef, SessionEntry } from "@/types/session";
import { isRemotePath } from "@/types/target";

type Provider = "github" | "linear" | "jira";

/**
 * "Link to issue…" (#441): pick, from the session's project, the issue it
 * works on. The link is the reader's own, shown as made by hand; it can be
 * unlinked again from the same menu.
 */
export function LinkIssueDialog({
  session,
  onLink,
  onClose,
}: {
  session: SessionEntry;
  onLink?: (issue: IssueRef) => Promise<void>;
  onClose: () => void;
}) {
  const prefs = usePrefs();
  const remoteProject = isRemotePath(session.projectPath);
  const [provider, setProvider] = useState<Provider>(() => {
    if (prefs.issueProvider === "linear" || prefs.issueProvider === "jira") return prefs.issueProvider;
    return remoteProject ? "linear" : "github";
  });
  const savedJiraKey = prefs.issueFilters?.[issueFilterKey(session.projectPath, "jira")]?.teamId ?? "";
  const [jiraProject, setJiraProject] = useState(savedJiraKey);
  const [jiraProjects, setJiraProjects] = useState<IssueTeam[]>([]);
  const [search, setSearch] = useState("");
  const [list, setList] = useState<Issue[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [linking, setLinking] = useState<string | null>(null);

  useEffect(() => {
    if (provider !== "jira") return;
    let live = true;
    issuesApi
      .jiraProjects()
      .then((projects) => {
        if (!live || !Array.isArray(projects)) return;
        setJiraProjects(projects);
        if (projects.length > 0) {
          setJiraProject((prev) => (prev.trim() ? prev : projects[0].key || projects[0].id));
        }
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [provider]);

  useEffect(() => {
    if (provider === "github" && remoteProject) {
      setList([]);
      setLoading(false);
      setError(`GitHub issue search requires a local repository checkout. Choose Linear or Jira to link an issue to a ${session.projectPath.startsWith("machine:") ? "session on another machine" : "cloud session"}.`);
      return;
    }
    if (provider === "jira" && !jiraProject.trim()) {
      setList([]);
      setLoading(false);
      setError(null);
      return;
    }
    let live = true;
    const timer = window.setTimeout(() => {
      setLoading(true);
      setError(null);
      issuesApi
        .list(remoteProject ? "" : session.projectPath, provider, { search, ...(provider === "jira" ? { teamId: jiraProject.trim().toUpperCase() } : {}) })
        .then((found) => live && setList(found))
        .catch((e) => {
          if (!live) return;
          setList([]);
          setError(errorMessage(e));
        })
        .finally(() => live && setLoading(false));
    }, provider === "github" ? 250 : 0);
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
  }, [session.projectPath, remoteProject, provider, jiraProject, search]);

  const link = async (issue: Issue) => {
    if (linking) return;
    setLinking(`${issue.provider}:${issue.id}`);
    setError(null);
    try {
      const ref: IssueRef = { provider: issue.provider, id: issue.id, identifier: issue.identifier, title: issue.title, url: issue.url };
      if (onLink) await onLink(ref);
      else await linkSessionIssue(session.id, ref);
      onClose();
    } catch (e) {
      setError(errorMessage(e));
      setLinking(null);
    }
  };

  return (
    <Dialog open onOpenChange={(open) => !open && !linking && onClose()}>
      <DialogContent width="max-w-[32rem]" className="max-h-[calc(100vh-2rem)]" onEscapeKeyDown={(e) => e.stopPropagation()}>
        <DialogHeader>
          <DialogTitle>Link to issue</DialogTitle>
          <DialogDescription>
            “{session.title}” works on the issue you pick. Your other machines, and teammates who can see the repository, are shown it in their Issues list.
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-wrap items-center gap-2">
          <Segmented<Provider>
            aria-label="Provider"
            value={provider}
            onChange={setProvider}
            options={[
              { value: "github", label: "GitHub" },
              { value: "linear", label: "Linear" },
              { value: "jira", label: "Jira" },
            ]}
          />
          {provider === "jira" && (
            jiraProjects.length > 0 ? (
              <OnyxSelect
                aria-label="Jira project"
                variant="compact"
                className="max-w-40"
                value={jiraProject}
                onValueChange={setJiraProject}
                options={jiraProjects.map((p) => ({ value: p.key || p.id, label: `${p.key} · ${p.name}` }))}
              />
            ) : (
              <TextField
                aria-label="Jira project key"
                value={jiraProject}
                onChange={(e) => setJiraProject(e.target.value.toUpperCase())}
                placeholder="ENG"
                spellCheck={false}
                className="h-8 w-20 rounded-[10px] font-mono text-code"
              />
            )
          )}
          <label className="tx-field flex h-8 min-w-0 flex-1 basis-40 items-center gap-2 rounded-[10px] px-3">
            <Search aria-hidden className="size-4 shrink-0 text-faint" />
            <input
              autoFocus
              aria-label="Search issues"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search issues"
              className="min-w-0 flex-1 bg-transparent text-body outline-none placeholder:text-faint"
            />
            {loading && <ProcessingMark decorative className="size-3.5 shrink-0 text-faint" />}
          </label>
        </div>
        <ul className="-mx-2 mt-3 max-h-80 min-h-24 overflow-y-auto scrollbar-thin" aria-label="Issues">
          {list.map((issue) => (
            <li key={`${issue.provider}:${issue.id}`} className={linking === `${issue.provider}:${issue.id}` ? "opacity-60" : undefined}>
              <IssueListItem issue={issue} onSelect={() => void link(issue)} />
            </li>
          ))}
          {!loading && !error && list.length === 0 && <li className="px-2 py-6 text-center text-body text-muted-foreground">{search.trim() ? `No open issue matches “${search.trim()}”.` : "No open issues here."}</li>}
        </ul>
        {error && <p role="alert" className="mt-2 text-body text-destructive">{error}</p>}
        <DialogFooter>
          <Button variant="ghost" onClick={onClose} disabled={!!linking}>Cancel</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
