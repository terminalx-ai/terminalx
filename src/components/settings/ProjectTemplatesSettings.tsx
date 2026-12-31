import { useEffect, useState } from "react";
import type { LucideIcon } from "lucide-react";
import { Atom, Bot, CircleAlert, File, Folder, FolderPlus } from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { Button } from "@/components/ui/button";
import { Row, Rows, Section } from "@/components/ui/page";
import { chooseTemplateFolder, projectStart, startFailure, type ProjectTemplate } from "@/lib/projectStart";
import { RegisteredSetting } from "./settingsRegistry";

const ICONS: Record<string, LucideIcon> = { empty: File, "vite-react": Atom, "agent-starter": Bot };

/**
 * Settings → Projects: the templates "Create a project" offers. The built-in
 * ones are listed for reference; the reader's own are folders on this
 * computer, added here and read each time a project is made from them.
 */
export function ProjectTemplatesSettings() {
  const [templates, setTemplates] = useState<ProjectTemplate[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState("");

  const load = async () => {
    try {
      setTemplates(await projectStart.templates());
    } catch (cause) {
      setError(startFailure(cause).message);
    }
  };
  useEffect(() => {
    void load();
  }, []);

  const add = async () => {
    setError(null);
    setNotice("");
    const folder = await chooseTemplateFolder().catch(() => null);
    if (!folder) return;
    setBusy("add");
    try {
      const added = await projectStart.addTemplate(folder);
      await load();
      setNotice(`${added.name} is now a template in Create a project.`);
    } catch (cause) {
      setError(startFailure(cause).message);
    } finally {
      setBusy(null);
    }
  };

  const remove = async (template: ProjectTemplate) => {
    setError(null);
    setNotice("");
    setBusy(template.id);
    try {
      await projectStart.removeTemplate(template.id);
      await load();
      setNotice(`${template.name} was removed from the templates. Its folder was not changed.`);
    } catch (cause) {
      setError(startFailure(cause).message);
    } finally {
      setBusy(null);
    }
  };

  const builtIn = templates?.filter((template) => template.builtIn) ?? [];
  const own = templates?.filter((template) => !template.builtIn) ?? [];

  return (
    <RegisteredSetting setting="projects.templates">
      <div className="space-y-8">
        <Section
          title="Project templates"
          note="What Create a project can start from. Its files become the first commit on main."
          actions={<Button size="sm" variant="secondary" disabled={busy !== null} onClick={() => void add()}>
            {busy === "add" ? <ProcessingMark size="icon" tone="current" decorative /> : <FolderPlus />}
            Add a template from a folder…
          </Button>}
        >
          {error && <p role="alert" className="mb-2 text-body text-destructive">{error}</p>}
          {notice && <p role="status" className="mb-2 text-support text-muted-foreground">{notice}</p>}
          {templates === null && !error ? (
            <p role="status" className="tx-late flex items-center gap-2 text-support text-muted-foreground"><ProcessingMark decorative /> Loading templates…</p>
          ) : own.length ? (
            <Rows label="Your templates">
              {own.map((template) => (
                <Row
                  key={template.id}
                  lead={template.problem ? <CircleAlert className="text-warning" aria-hidden /> : <Folder aria-hidden />}
                  title={template.name}
                  note={template.problem ? <span className="text-warning">{template.problem}</span> : <span className="font-mono" title={template.path}>{template.path}</span>}
                  actions={<Button size="xs" variant="ghost" aria-label={`Remove ${template.name}`} disabled={busy !== null} data-busy={busy === template.id ? "true" : undefined} onClick={() => void remove(template)}>
                    {busy === template.id ? <ProcessingMark size="icon" tone="current" decorative /> : null}Remove
                  </Button>}
                />
              ))}
            </Rows>
          ) : <p className="text-support text-muted-foreground">None of your own yet. Add a folder to start new projects with its files.</p>}
        </Section>
        {builtIn.length > 0 && (
          <Section title="Built in">
            <Rows label="Built-in templates">
              {builtIn.map((template) => {
                const Icon = ICONS[template.id] ?? File;
                return <Row key={template.id} lead={<Icon aria-hidden />} title={template.name} note={template.description} />;
              })}
            </Rows>
          </Section>
        )}
        <Section fold title="What is copied from a folder">
          <ul className="max-w-[70ch] list-disc space-y-1 ps-4 text-support text-muted-foreground">
            <li>The folder is read each time, so changing it changes what the next project gets.</li>
            <li>In a Git repository, only the files Git would commit there, without submodules or nested repositories.</li>
            <li>Anywhere else, everything except .git, node_modules, .venv, target and dist.</li>
            <li>Never secret files such as .env, .npmrc, .netrc and private keys.</li>
          </ul>
        </Section>
      </div>
    </RegisteredSetting>
  );
}
