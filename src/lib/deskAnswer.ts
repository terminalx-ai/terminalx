import { deliverHere, type AskChoice } from "@/components/dashboard/askInPlace";
import { answerBotItem, refreshNeedsYou } from "@/lib/botItems";
import { answerRemote, type RemoteSession } from "@/lib/remoteWaits";
import { botRequestKey, giveAnswer, requestKey, useAnsweredTo, type Answered, type Delivered } from "@/lib/requestAnswers";

/** Answers given on the front desk, to what waits here, on another computer, in a VM or with a bot. See `requestAnswers`. */

/** Where an answer goes: the agent of a chat here, one on another computer or in a VM, or a bot's question. */
export type AnswerTo =
  | { at: "here"; sessionId: string; tabId: string; requestId: string; seq?: number }
  | { at: "remote"; session: RemoteSession; tabId: string; requestId: string; seq?: number }
  | { at: "bot"; botId: string; number: number; requestId: string };

export function answerKey(to: AnswerTo): string {
  return to.at === "bot" ? botRequestKey(to.botId, to.number, to.requestId) : requestKey(to.at === "here" ? to.sessionId : to.session.key, to.tabId, to.requestId);
}

const seqOf = (to: AnswerTo | null): number | undefined => (to && to.at !== "bot" ? to.seq : undefined);

export const useAnswered = (to: AnswerTo | null): Answered | null => useAnsweredTo(to && answerKey(to), seqOf(to));

async function deliver(to: AnswerTo, choice: AskChoice): Promise<Delivered> {
  const { answer } = choice;
  if (to.at === "bot") {
    if (!("text" in answer)) throw new Error("A bot's question is answered with one of its answers.");
    await answerBotItem(to.botId, to.number, { answer: Number(choice.id) }, to.requestId);
    return "sent";
  }
  const { tabId, requestId } = to;
  if (to.at === "here") return deliverHere(to, answer);
  // Both this row and the remote chat card guard through `giveAnswer` using the host-scoped `session.key`,
  // avoiding cross-host collisions in the raw `sessionId/tabId` event log.
  const became = await answerRemote(to.session, tabId, requestId, "option" in answer ? answer : { answers: { [answer.question]: answer.text } });
  return became === "earlier" ? "already_answered" : became;
}

/** Sends one answer to one request. Whether it arrived; `useAnswered` says what became of it otherwise. */
export async function answerOnce(to: AnswerTo, choice: AskChoice, again = false): Promise<boolean> {
  try {
    const outcome = await giveAnswer(answerKey(to), choice, () => deliver(to, choice), again, seqOf(to));
    // A bot's question is also in the bots' own list, which hears of a session's answer only by reading again.
    if (outcome !== "sending") refreshNeedsYou();
    return outcome === "sent";
  } catch {
    return false;
  }
}
