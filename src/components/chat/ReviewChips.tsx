import { useState } from "react";
import { MessageSquare, X } from "@/icons";
import type { DraftReview } from "@/lib/reviewComments";
import { WithTooltip } from "@/components/ui/tooltip";

/** As many as two lines hold in a usual window. The rest are one press away. */
const SHOWN = 6;

/** Where a comment stands, without the side it was written on: "src/app.ts:12". */
const placeOf = (review: DraftReview) => (review.location ?? "Review comment").replace(/ \((?:before|after)$/, "");

/** "app.ts:12" in two pieces, so that a long name is cut in its middle: its end and its line always show. */
function pieces(place: string): [string, string] {
  const name = place.slice(place.lastIndexOf("/") + 1);
  const tail = Math.max(0, name.length - 14);
  return [name.slice(0, tail), name.slice(tail)];
}

/**
 * The review comments that wait in the message box, one chip each: a press selects its text there, × takes only that
 * one out. The box still holds every word that is sent.
 */
export function ReviewChips({ reviews, onShow, onRemove }: {
  reviews: DraftReview[];
  onShow: (review: DraftReview) => void;
  onRemove: (review: DraftReview) => void;
}) {
  const [all, setAll] = useState(false);
  const shown = all ? reviews : reviews.slice(0, SHOWN);
  const more = reviews.length - shown.length;
  return (
    <div data-testid="review-comments-ready" role="group" aria-label="Review comments in this message" className="mb-2 flex max-h-28 min-w-0 shrink-0 flex-wrap items-center gap-1.5 overflow-y-auto text-support text-muted-foreground scrollbar-thin">
      <span className="flex shrink-0 items-center gap-2 pe-1">
        <MessageSquare aria-hidden className="size-3.5 shrink-0 text-mention" />
        {reviews.length} review {reviews.length === 1 ? "comment" : "comments"} ready to send
      </span>
      {shown.map((review) => {
        const place = placeOf(review);
        const [head, tail] = pieces(place);
        return (
          <span key={`${review.workspace} ${review.id} ${review.revision}`} data-testid="review-chip" className="inline-flex h-6 min-w-0 max-w-56 items-center rounded-[7px] bg-(--control) text-foreground">
            <WithTooltip label={place}>
              <button type="button" aria-label={`Show the comment on ${place} in the message`} onClick={() => onShow(review)} className="flex h-6 min-w-0 items-center rounded-s-[7px] ps-2 pe-1 font-mono outline-none hover:bg-(--control-hover) focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40">
                {head && <span className="min-w-0 truncate">{head}</span>}
                <span className="shrink-0">{tail}</span>
              </button>
            </WithTooltip>
            <button type="button" aria-label={`Remove the comment on ${place}`} onClick={() => onRemove(review)} className="grid size-6 shrink-0 place-items-center rounded-e-[7px] text-muted-foreground outline-none hover:bg-(--control-hover) hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40">
              <X aria-hidden className="size-3" />
            </button>
          </span>
        );
      })}
      {reviews.length > SHOWN && (
        <button type="button" aria-expanded={all} onClick={() => setAll(!all)} className="h-6 shrink-0 rounded-[7px] px-2 outline-none hover:bg-surface-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40">
          {all ? "Show fewer" : `+${more} more`}
        </button>
      )}
    </div>
  );
}
