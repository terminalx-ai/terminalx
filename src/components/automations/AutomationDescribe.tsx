import { useMemo, useRef, useState } from "react";
import { ArrowUp, CalendarClock, MessageSquare } from "@/icons";
import { Button } from "@/components/ui/button";
import { describeSchedule } from "@/lib/automationSchedule";
import { automationChatPrompt, readAutomationSentence, type AutomationSentence } from "@/lib/automationSentence";
import { openNewSessionWithPrompt } from "@/lib/sessions";

/** What the form would show for a sentence's timing, in the words the list uses. */
const whenOf = (sentence: AutomationSentence) => describeSchedule({ ...sentence.schedule, timezone: "UTC", dtstart: "" });

/**
 * The one main way to set an automation up: say it. A sentence whose timing reads plainly opens the form filled in, to
 * be read once more and turned on. Everything else goes to a chat, where an agent asks for what is missing. What will
 * happen stands under the field before it is sent.
 */
export function AutomationDescribe({ onReview }: { onReview: (sentence: AutomationSentence) => void }) {
  const [text, setText] = useState("");
  const field = useRef<HTMLTextAreaElement>(null);
  const sentence = useMemo(() => readAutomationSentence(text), [text]);
  const said = text.trim().length > 0;

  const chat = () => openNewSessionWithPrompt(automationChatPrompt(text));
  const send = () => {
    if (!said) field.current?.focus();
    else if (sentence) onReview(sentence);
    else chat();
  };

  return (
    <form
      aria-label="Describe an automation"
      data-testid="automation-describe"
      className="tx-field rounded-2xl p-2"
      onSubmit={(event) => {
        event.preventDefault();
        send();
      }}
    >
      <textarea
        ref={field}
        rows={2}
        aria-label="What should run by itself, and when?"
        aria-describedby="automation-describe-next"
        placeholder="Describe what should run and when, like “every weekday at 9, summarize yesterday’s commits”"
        value={text}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
            event.preventDefault();
            send();
          } else if (event.key === "Escape" && text) {
            event.stopPropagation();
            setText("");
          }
        }}
        className="field-sizing-content block max-h-40 min-h-[calc(2lh+1rem)] w-full resize-none bg-transparent px-2.5 py-2 text-body leading-relaxed text-foreground outline-none placeholder:text-faint scrollbar-thin"
      />
      <div className="flex min-h-8 flex-wrap items-center gap-2 ps-2.5">
        <p id="automation-describe-next" role="status" className="flex min-w-0 flex-1 basis-48 items-center gap-1.5 text-support text-muted-foreground">
          {sentence ? (
            <><CalendarClock aria-hidden className="size-3.5 shrink-0 text-faint" /><span className="min-w-0 truncate"><span className="text-foreground">{whenOf(sentence)}</span>. You check it before it is turned on.</span></>
          ) : said ? (
            <><MessageSquare aria-hidden className="size-3.5 shrink-0 text-faint" /><span className="min-w-0">An agent asks for what is missing and sets it up with you.</span></>
          ) : (
            <span className="min-w-0">Runs on a schedule, for a ticket or on a pull request.</span>
          )}
        </p>
        {sentence && <Button variant="ghost" size="sm" onClick={chat}>Ask an agent instead</Button>}
        <Button type="submit" variant={said ? "accent" : "secondary"} size="sm" disabled={!said}>
          {sentence ? "Check and turn on" : <>Set up in chat <ArrowUp aria-hidden /></>}
        </Button>
      </div>
    </form>
  );
}
