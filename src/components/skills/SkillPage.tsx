import { useEffect, useState } from "react";
import { ChevronRight } from "@/icons";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { AgentMark, agentName } from "@/components/AgentMark";
import { Markdown } from "@/components/chat/Markdown";
import { FileTypeIcon } from "@/components/files/FileTypeIcon";
import { Button } from "@/components/ui/button";
import { Facts, Notice, Page, PageHeader, Section } from "@/components/ui/page";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { errorMessage, fs, skills } from "@/lib/api";
import { revealInFileManager } from "@/lib/platform";
import type { DiscoveredSkill, SkillDetail, SkillSource } from "@/types/skills";

const SOURCE_LABEL: Record<SkillSource, string> = { personal: "Yours", repo: "This project", plugin: "A plugin", bundled: "Built in" };

/** Where a skill comes from. What is not one of the known places is said in its own words. */
export function skillSourceLabel(skill: DiscoveredSkill): string | null {
  const known = SOURCE_LABEL[skill.source];
  const plugin = skill.source === "plugin" ? skill.sourceLabel?.trim() : "";
  if (plugin) return `The ${plugin} plugin`;
  if (known) return known;
  const said = skill.sourceLabel?.trim() || (typeof skill.source === "string" ? skill.source.trim() : "");
  return said ? said.charAt(0).toUpperCase() + said.slice(1) : null;
}

/** A skill found on this computer: what it tells the agent, who reads it, and where its files are. */
export function SkillPage({ skill, onBack }: { skill: DiscoveredSkill; onBack: () => void }) {
  const [detail, setDetail] = useState<SkillDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    setDetail(null);
    setError(null);
    skills.detail(skill.dirPath).then((value) => live && setDetail(value), (reason) => live && setError(errorMessage(reason)));
    return () => {
      live = false;
    };
  }, [skill.dirPath]);

  return (
    <div data-testid="skill-page" className="contents">
      <Page width="reading">
        <PageHeader
          back={{ label: "Plugins", onBack }}
          title={skill.name}
          lead={skill.description}
          actions={<>
            <Button variant="ghost" onClick={() => void revealItemInDir(skill.dirPath).catch(() => {})}>{revealInFileManager}</Button>
            <Button variant="secondary" onClick={() => void fs.openPath(skill.skillFilePath).catch(() => {})}>Open in editor</Button>
          </>}
        />
        {!!detail?.executableFiles.length && (
          <Notice tone="attention" title="It holds files an agent can run">
            <span className="break-all font-mono">{detail.executableFiles.join(", ")}</span>
          </Notice>
        )}
        <Facts
          facts={[
            { label: "Read by", value: <span className="flex flex-wrap gap-x-4 gap-y-1">{skill.agents.map((id) => <span key={id} className="inline-flex items-center gap-1.5"><AgentMark id={id} className="size-4" decorative /> {agentName(id)}</span>)}</span> },
            { label: "From", value: skillSourceLabel(skill) ?? "Not known" },
            { label: "Folder", value: <span className="break-all font-mono text-code">{skill.dirPath}</span> },
          ]}
        />
        <Section title="What it tells the agent">
          {error ? <Notice tone="failed" title="Couldn’t read this skill">{error}</Notice>
            : !detail ? <p role="status" className="flex items-center gap-2 text-body text-muted-foreground"><ProcessingMark tone="current" decorative className="size-3.5" /> Reading SKILL.md…</p>
              : <div className="text-body"><Markdown text={detail.markdown} webLinksOnly remoteImages={false} /></div>}
        </Section>
        {!!detail?.files.length && (
          <Section fold title="Files" count={detail.files.length}>
            <ul className="flex flex-col">
              {detail.files.map((file) => (
                <li key={file.path} className="flex h-6 min-w-0 items-center gap-1 text-support text-muted-foreground" style={{ paddingInlineStart: (file.path.split("/").length - 1) * 12 }} title={file.path}>
                  {file.isDir ? <ChevronRight aria-hidden className="size-3 shrink-0 rotate-90 text-faint" /> : <span className="w-3 shrink-0" />}
                  <FileTypeIcon name={file.name} isDir={file.isDir} isOpen={file.isDir} size={15} className="shrink-0" />
                  <span className="min-w-0 truncate">{file.name}</span>
                  {file.executable && <span className="shrink-0 text-warning">can be run</span>}
                </li>
              ))}
            </ul>
          </Section>
        )}
      </Page>
    </div>
  );
}
