import { useMemo, useState, type ReactNode } from "react";
import { ArrowRight, EllipsisVertical, ExternalLink, Github } from "@/icons";
import { Markdown } from "@/components/chat/Markdown";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { FoldBody } from "@/components/ui/Fold";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/menu";
import { Facts, Notice, Page, PageHeader, Row, Rows, Section, StateWord } from "@/components/ui/page";
import type { GooglePluginAccount, PluginApiKeyAccount } from "@/lib/googlePluginAuth";
import type { McpServerRow, McpStatus } from "@/lib/mcpServers";
import {
  CONTEXT_TOKEN_BUDGET,
  GOOGLE_WORKSPACE_PLUGIN_NAMES,
  SCIENCE_PLUGIN_NAMES,
  resolvePluginDetail,
  type CatalogItem,
  type PluginCommand,
  type PluginOverviewDoc,
  type ResolvedPluginDetail,
} from "@/lib/pluginCatalog";
import { resolveCommandModalDoc } from "@/lib/pluginCommandDocs";
import { mcpStanding, PluginApiKeyCard, PluginAuthCard, PluginMcpCard } from "./PluginAccounts";
import { openExternalLink, PluginDocContent } from "./PluginDoc";
import { PluginGlyph } from "./PluginLogo";

/** How many of a kind stand on the page before one asks for the rest. */
const SHOWN = 6;

/** Off and on again, and taken out. The same menu on a row and on the plugin's page. */
export function PluginActionsMenu({ title, disabled, onToggleDisable, onRemove, children, size = "icon-xs" }: {
  title: string;
  disabled: boolean;
  onToggleDisable: () => void;
  onRemove: () => void;
  children?: ReactNode;
  size?: "icon-xs" | "icon";
}) {
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild><Button variant="ghost" size={size} aria-label={`More options for ${title}`}><EllipsisVertical aria-hidden /></Button></DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {children}
        <DropdownMenuItem onSelect={onToggleDisable}>{disabled ? "Turn on" : "Turn off"}</DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem destructive onSelect={onRemove}>Remove</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** What a command tells the agent, word for word. */
function PluginCommandModal({ item, detail, cmd, onClose }: { item: CatalogItem; detail: ResolvedPluginDetail; cmd: PluginCommand; onClose: () => void }) {
  const doc = useMemo(() => resolveCommandModalDoc(item, detail, cmd), [item, detail, cmd]);
  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent layout="pinned" width="max-w-[44rem]" data-testid="plugin-command-modal" className="flex max-h-[82vh] flex-col overflow-hidden p-0">
        <header className="shrink-0 border-b border-hairline px-6 pt-5 pb-4 pe-14">
          <DialogTitle className="font-mono text-base font-semibold">{cmd.command}</DialogTitle>
          <DialogDescription className="mt-1 text-sm text-muted-foreground">{doc.description ?? cmd.description}</DialogDescription>
        </header>
        <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5 text-sm scrollbar-thin"><PluginDocContent text={doc.markdown} /></div>
      </DialogContent>
    </Dialog>
  );
}

/** One kind of thing a plugin brings: its first few as rows, the rest on request. */
function Brought<T extends { name: string }>({ title, note, items, testId, row }: { title: string; note: string; items: readonly T[]; testId: string; row: (item: T) => ReactNode }) {
  const [all, setAll] = useState(false);
  if (items.length === 0) return null;
  const shown = all || items.length <= SHOWN + 1 ? items : items.slice(0, SHOWN);
  return (
    <Section title={title} count={items.length} note={note} data-testid={testId}>
      <Rows label={title}>{shown.map(row)}</Rows>
      {shown.length < items.length && <Button variant="ghost" size="sm" className="mt-1" onClick={() => setAll(true)}>Show {items.length - shown.length} more {title.toLowerCase()}</Button>}
    </Section>
  );
}

const code = (text: string) => <span className="font-mono">{text}</span>;

/**
 * One plugin on one page, in the order a person asks: what is it and is it in use, does it need an account, what can I
 * ask it, what does it bring, and only then its papers.
 */
export function PluginDetailPage({
  item, accountsFirst, added, adding, disabled, accounts, signingIn, authError, apiKeyAccounts, apiKeyBusyProvider, apiKeyError,
  mcpRow, mcpStatus, mcpBusy, mcpError, onBack, onAdd, onToggleDisable, onRemove, onSignIn, onSetAccountLabel, onSignOutAccount,
  onSaveApiKey, onRemoveApiKey, onMcpSignIn, onMcpSignOut, onMcpCheck, onConfigureMcp, onSelectPrompt,
}: {
  item: CatalogItem;
  /** Opened because an account is needed. */
  accountsFirst: boolean;
  added: boolean;
  adding: boolean;
  disabled: boolean;
  accounts: readonly GooglePluginAccount[];
  signingIn: boolean;
  authError: string | null;
  apiKeyAccounts: readonly PluginApiKeyAccount[];
  apiKeyBusyProvider: string | null;
  apiKeyError: string | null;
  mcpRow: McpServerRow | null;
  mcpStatus?: McpStatus | "checking";
  mcpBusy: boolean;
  mcpError: string | null;
  onBack: () => void;
  onAdd: () => void;
  onToggleDisable: () => void;
  onRemove: () => void;
  onSignIn: () => void;
  onSetAccountLabel: (email: string, label: string) => void;
  onSignOutAccount: (email: string) => void;
  onSaveApiKey: (providerId: string, apiKey: string) => Promise<boolean>;
  onRemoveApiKey: (providerId: string) => void;
  onMcpSignIn: () => void;
  onMcpSignOut: () => void;
  onMcpCheck: () => void;
  onConfigureMcp: () => void;
  onSelectPrompt: (prompt: string) => void;
}) {
  const [command, setCommand] = useState<PluginCommand | null>(null);
  const [openServers, setOpenServers] = useState<Record<string, boolean>>({});
  const [openRule, setOpenRule] = useState<string | null>(null);
  const detail = useMemo(() => resolvePluginDetail(item), [item]);

  const openCommandByName = (rawName: string, description: string) => {
    const name = rawName.trim().replace(/^\//, "");
    setCommand(detail.commands.find((entry) => entry.command.replace(/^\//, "").toLowerCase() === name.toLowerCase()) ?? { command: `/${name}`, description, tokens: 180 });
  };

  const hasMcpCard = !detail.auth && !!(item.mcp || mcpRow);
  const hasKeys = !detail.auth && detail.apiKeys.length > 0 && (added || accountsFirst);
  const hasAccounts = !!detail.auth || hasMcpCard || hasKeys;
  const remote = detail.mcpServers.some((server) => /^https?:\/\//.test(server.url));
  const asks = !!detail.auth || item.name === "gemini-api" || (added && (detail.mcpServers.length > 0 || !!mcpRow || detail.apiKeys.length > 0));
  const showDeveloper = !GOOGLE_WORKSPACE_PLUGIN_NAMES.has(item.name) && !SCIENCE_PLUGIN_NAMES.has(item.name) && !!detail.developer;
  const standing = mcpStanding(mcpRow, mcpStatus);
  const link = (label: string, url: string) => (
    <button type="button" onClick={() => openExternalLink(url)} className="inline-flex items-center gap-1 text-link underline-offset-4 outline-none hover:underline focus-visible:underline">{label} <ExternalLink aria-hidden className="size-3" /></button>
  );

  return (
    <div data-testid="plugin-detail-page" className="contents">
      <Page width="reading">
        <PageHeader
          back={{ label: "Plugins", onBack }}
          icon={<PluginGlyph name={item.name} icon={item.icon} tint={item.tint} className={disabled ? "size-10 opacity-50" : "size-10"} />}
          title={item.title}
          accessory={added && <span data-testid="plugin-detail-status"><StateWord tone={disabled ? "neutral" : "done"}>{disabled ? "Off" : "In use"}</StateWord></span>}
          lead={item.description}
          actions={added ? (
            <PluginActionsMenu title={item.title} disabled={disabled} onToggleDisable={onToggleDisable} onRemove={onRemove} size="icon">
              {!hasMcpCard && !detail.auth && remote && <DropdownMenuItem onSelect={onConfigureMcp}>Set up its MCP server by hand…</DropdownMenuItem>}
            </PluginActionsMenu>
          ) : <Button variant="accent" busy={adding} onClick={onAdd}>Add</Button>}
        />

        {mcpError && !hasMcpCard && <Notice tone="failed">{mcpError}</Notice>}

        {hasAccounts && (
          <Section title={hasKeys && !hasMcpCard ? "Keys" : "Account"} note="Kept on this computer and sent only to the service itself." data-testid="plugin-accounts">
            {detail.auth ? (
              <PluginAuthCard auth={detail.auth} pluginTitle={item.title} added={added} accounts={accounts} signingIn={signingIn} authError={authError} onAdd={onAdd} onSignIn={onSignIn} onSetAccountLabel={onSetAccountLabel} onSignOutAccount={onSignOutAccount} />
            ) : (
              <div className="divide-y divide-hairline">
                {hasMcpCard && <PluginMcpCard item={item} mcpRow={mcpRow} mcpStatus={mcpStatus} busy={mcpBusy} error={mcpError} onAdd={onAdd} onSignIn={onMcpSignIn} onSignOut={onMcpSignOut} onCheck={onMcpCheck} onConfigureMcp={onConfigureMcp} />}
                {hasKeys && (
                  <div className="divide-y divide-hairline" data-testid="plugin-apikey-accounts">
                    {detail.apiKeys.map((spec) => (
                      <PluginApiKeyCard key={spec.providerId} spec={spec} saved={apiKeyAccounts.find((entry) => entry.providerId === spec.providerId)} busy={apiKeyBusyProvider === spec.providerId} onSave={onSaveApiKey} onRemove={onRemoveApiKey} />
                    ))}
                    {apiKeyError && <p role="alert" className="pt-3 text-xs text-destructive">{apiKeyError}</p>}
                  </div>
                )}
              </div>
            )}
          </Section>
        )}

        {detail.prompts.length > 0 && (
          <Section title="Try asking" note="Opens a new session with the words filled in.">
            <Rows label="Try asking">
              {detail.prompts.map((prompt) => <Row key={prompt} title={<span className="whitespace-normal font-normal">{prompt}</span>} onOpen={() => onSelectPrompt(prompt)} meta={<ArrowRight aria-hidden className="size-4" />} />)}
            </Rows>
          </Section>
        )}

        <Brought title="Skills" note="Commands an agent knows with this plugin." testId="plugin-skills" items={detail.commands.map((cmd) => ({ name: cmd.command, cmd }))}
          row={({ name, cmd }) => <Row key={name} title={code(name)} note={<span title={cmd.description}>{plain(cmd.description)}</span>} onOpen={() => setCommand(cmd)} />} />
        <Brought title="Tools" note="From MCP servers the agent can call." testId="plugin-mcp" items={detail.mcpServers}
          row={(server) => {
            // A server that a person has to set up brings its tools only once it is there.
            const live = (item.mcp ? !!mcpRow && !mcpRow.off && !disabled : added || (!!mcpRow && !mcpRow.off && !disabled) || item.name === "gemini-api") && server.tools.length > 0;
            const open = live && !!openServers[server.name];
            const state = !added && !mcpRow ? null : disabled || mcpRow?.off ? { tone: "neutral" as const, label: "Off" } : mcpRow ? standing : null;
            return (
              <Row
                key={server.name}
                title={server.name}
                note={live ? `${server.tools.length} ${server.tools.length === 1 ? "tool" : "tools"} · ${server.url}` : server.url}
                state={state && <StateWord tone={state.tone}>{state.label}</StateWord>}
                expanded={live ? open : undefined}
                onOpen={live ? () => setOpenServers((now) => ({ ...now, [server.name]: !now[server.name] })) : undefined}
              >
                {live && (
                  <FoldBody open={open} lazy>
                    <ul className="flex flex-col gap-2 pb-1">
                      {server.tools.map((tool) => <li key={tool.name} className="text-xs"><span className="font-mono text-foreground">{tool.name}</span><p className="text-muted-foreground">{tool.description}</p></li>)}
                    </ul>
                  </FoldBody>
                )}
              </Row>
            );
          }} />
        <Brought title="Agents" note="Specialists a session can hand work to." testId="plugin-agents" items={detail.agents}
          row={(agent) => <Row key={agent.name} title={code(agent.name)} note={<span className="whitespace-normal">{agent.description}</span>} />} />
        <Brought title="Rules" note="Read by the agent without being asked." testId="plugin-rules" items={detail.rules}
          row={(rule) => (
            <Row key={rule.name} title={code(rule.name)} meta={rule.trigger} expanded={openRule === rule.name} onOpen={() => setOpenRule(openRule === rule.name ? null : rule.name)}
              note={<span className={openRule === rule.name ? "whitespace-normal" : undefined}>{rule.description}</span>} />
          )} />
        <Brought title="Hooks" note="Commands that run by themselves at a moment of a session." testId="plugin-hooks" items={detail.hooks}
          row={(hook) => <Row key={hook.name} title={code(hook.name)} note={<span className="font-mono" title={hook.command}>{hook.command}</span>} meta={hook.event} />} />
        <Brought title="Panels" note="Views the plugin adds." testId="plugin-ui-plugins" items={detail.uiPlugins}
          row={(panel) => <Row key={panel.name} title={panel.name} note={<span className="whitespace-normal">{panel.description}</span>} />} />

        {detail.overviewDoc && (
          <Section fold title="About" note="From its own page" data-testid="plugin-overview-doc">
            <PluginAbout doc={detail.overviewDoc} known={detail.commands.length > 0} hasPrompts={detail.prompts.length > 0} onOpenCommand={openCommandByName} />
          </Section>
        )}
        {(added || item.name === "gemini-api") && detail.totalTokens > 0 && <ContextUse detail={detail} />}

        <Section title="Details">
          <Facts
            facts={[
              !hasAccounts && { label: "Sign-in", value: <span data-testid="plugin-no-signin">Not needed</span> },
              asks && { label: "Changes", value: "It asks you before it changes anything" },
              item.capabilities.length > 0 && { label: "Good for", value: item.capabilities.join(", ") },
              showDeveloper && { label: "Developer", value: detail.developerUrl ? link(detail.developer!, detail.developerUrl) : detail.developer },
              { label: "Version", value: <span className="tabular-nums">{detail.version}</span> },
              !!(detail.websiteUrl || detail.repositoryUrl) && {
                label: "Links",
                value: <span className="flex flex-wrap gap-x-4 gap-y-1">{detail.websiteUrl && link("Website", detail.websiteUrl)}{detail.repositoryUrl && link("Repository", detail.repositoryUrl)}</span>,
              },
            ]}
          />
        </Section>
      </Page>
      {command && <PluginCommandModal item={item} detail={detail} cmd={command} onClose={() => setCommand(null)} />}
    </div>
  );
}

/** What the plugin costs every session it is on in: said in one line, with the parts behind it. */
function ContextUse({ detail }: { detail: ResolvedPluginDetail }) {
  const parts = [
    ...detail.commands.map((cmd) => ({ key: `skill:${cmd.command}`, name: cmd.command, tokens: cmd.tokens })),
    ...detail.rules.map((rule) => ({ key: `rule:${rule.name}`, name: rule.name, tokens: rule.tokens })),
    ...detail.mcpServers.map((server) => ({ key: `mcp:${server.name}`, name: server.name, tokens: server.tokens })),
  ].filter((part) => part.tokens > 0).sort((a, b) => b.tokens - a.tokens);
  return (
    <Section fold title="Room it takes in the context" note={`${detail.totalTokens.toLocaleString()} tokens, ${((detail.totalTokens / CONTEXT_TOKEN_BUDGET) * 100).toFixed(1)}% of the ${CONTEXT_TOKEN_BUDGET.toLocaleString()} for plugins`} data-testid="plugin-context">
      <ul className="flex flex-col gap-1 text-xs">
        {parts.map((part) => <li key={part.key} className="flex items-baseline justify-between gap-4"><span className="min-w-0 truncate font-mono text-foreground">{part.name}</span><span className="shrink-0 tabular-nums text-muted-foreground">{part.tokens.toLocaleString()} tokens</span></li>)}
      </ul>
    </Section>
  );
}

/** A skill describes itself in Markdown; in one line its marks are only noise. */
const plain = (text: string) => text.replace(/\*\*|`/g, "");

/** The plugin's own text, without what the page says already: its skills when they are listed, its prompts when they are offered. */
function PluginAbout({ doc, known, hasPrompts, onOpenCommand }: { doc: PluginOverviewDoc; known: boolean; hasPrompts: boolean; onOpenCommand: (name: string, description: string) => void }) {
  const table = known ? [] : [...(doc.commandRefTable ?? []).map((row) => ({ name: row.command, description: row.description })), ...(doc.skillsTable ?? []).map((row) => ({ name: row.skill, description: row.description }))];
  const part = (title: string, body: ReactNode) => <section key={title}><h3 className="mb-1.5 text-sm font-medium text-foreground">{title}</h3>{body}</section>;
  const markdown = (text: string) => <Markdown text={text} webLinksOnly remoteImages={false} />;
  return (
    <div className="flex flex-col gap-6 text-sm leading-relaxed text-foreground">
      <section>
        <h3 className="mb-1.5 text-sm font-medium text-foreground">{doc.heading}</h3>
        {markdown(doc.lead)}
      </section>
      {doc.sections?.map((section) => part(section.heading, section.variant && section.variant !== "default"
        ? <div className="tx-notice rounded-xl px-4 py-3" data-tone={section.variant === "warning" ? "attention" : undefined}><PluginDocContent text={section.body} /></div>
        : <PluginDocContent text={section.body} />))}
      {table.length > 0 && part("Skills", (
        <Rows>{table.map((row) => <Row key={row.name} title={code(row.name)} note={row.description} onOpen={() => onOpenCommand(row.name, row.description)} />)}</Rows>
      ))}
      {doc.mcpServerSummary && part("MCP server", markdown(doc.mcpServerSummary))}
      {doc.prerequisites && part("What it needs first", markdown(doc.prerequisites))}
      {!hasPrompts && !!doc.examplePrompts?.length && part("Example prompts", <ul className="flex list-disc flex-col gap-1.5 ps-5">{doc.examplePrompts.map((prompt) => <li key={prompt}>{markdown(prompt)}</li>)}</ul>)}
      {!!doc.resources?.length && part("More to read", (
        <ul className="flex flex-col gap-1.5">
          {doc.resources.map((resource) => (
            <li key={resource.url}>
              <button type="button" onClick={() => openExternalLink(resource.url)} className="inline-flex items-center gap-1.5 text-start text-link underline-offset-4 outline-none hover:underline focus-visible:underline">
                {resource.kind === "github" && <Github aria-hidden className="size-4 shrink-0 text-muted-foreground" />}{resource.label}<ExternalLink aria-hidden className="size-3 shrink-0" />
              </button>
            </li>
          ))}
        </ul>
      ))}
      {doc.footerNote && <div className="text-muted-foreground">{markdown(doc.footerNote)}</div>}
    </div>
  );
}
