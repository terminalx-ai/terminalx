import { useMemo, useState } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { Markdown } from "@/components/chat/Markdown";
import { Button } from "@/components/ui/button";
import { CopySwap } from "@/components/ui/CopySwap";
import { copyText } from "@/lib/clipboard";

function PluginDocCodeBlock({ lang, code }: { lang: string; code: string }) {
  const [copied, setCopied] = useState(false);
  const copy = () => {
    void copyText(code).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    }, () => setCopied(false));
  };
  return (
    <div className="tx-notice relative my-2 rounded-xl">
      <pre className="overflow-x-auto px-3.5 py-3 pe-11 font-mono text-code leading-relaxed text-foreground scrollbar-thin"><code>{code}</code></pre>
      <Button variant="ghost" size="icon-xs" className="absolute end-2 top-2" aria-label={copied ? "Copied" : `Copy ${lang || "code"}`} onClick={copy}><CopySwap copied={copied} /></Button>
    </div>
  );
}

/**
 * Renders plugin README / SKILL.md markdown while extracting fenced code blocks into lightweight
 * copyable cards so plugin detail pages never rely on Streamdown's lazy syntax-highlighter chunk.
 */
export function PluginDocContent({ text }: { text: string }) {
  const parts = useMemo(() => {
    const out: Array<{ kind: "md"; text: string } | { kind: "code"; lang: string; code: string }> = [];
    const fence = /```([\w-]*)\r?\n([\s\S]*?)```/g;
    let cursor = 0;
    for (const match of text.matchAll(fence)) {
      const idx = match.index ?? 0;
      if (idx > cursor) {
        const chunk = text.slice(cursor, idx).trim();
        if (chunk) out.push({ kind: "md", text: chunk });
      }
      out.push({ kind: "code", lang: match[1] ?? "", code: (match[2] ?? "").replace(/\r?\n$/, "") });
      cursor = idx + match[0].length;
    }
    if (cursor < text.length) {
      const tail = text.slice(cursor).trim();
      if (tail) out.push({ kind: "md", text: tail });
    }
    return out;
  }, [text]);

  return (
    <div className="flex flex-col gap-2">
      {parts.map((part, index) =>
        part.kind === "code" ? (
          <PluginDocCodeBlock key={`code-${index}`} lang={part.lang} code={part.code} />
        ) : (
          <Markdown key={`md-${index}`} text={part.text} webLinksOnly remoteImages={false} />
        ),
      )}
    </div>
  );
}

export function openExternalLink(url: string): void {
  void Promise.resolve()
    .then(() => (typeof openUrl === "function" ? openUrl(url) : Promise.reject(new Error("no opener"))))
    .catch(() => {
      if (typeof window !== "undefined") window.open(url, "_blank", "noopener,noreferrer");
    });
}
