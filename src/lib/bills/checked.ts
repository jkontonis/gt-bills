/**
 * "Checked in Reckon": a person saying that what is recorded against a bill already in Reckon has been dealt with.
 *
 * A bill can be in Reckon and still not be right there (lib/bills/inReckon): Reckon's total differs from the bill's,
 * the bill is there twice, or it went in before it was changed here. Such a bill is kept in front of staff, in the
 * inbox and on its own screen, until someone has looked at it in Reckon and says so here. This is the only thing that
 * takes it off the list.
 *
 *   * It only ever applies to a bill that is in Reckon ("posted"). The reason a send failed is never cleared this way.
 *   * It clears exactly the words the person was shown. If something else has been recorded since (Repo.clearPostedNote
 *     compares in the same step as it clears), nothing is cleared and the person is asked to read it again.
 *   * Who did it, when, and what the note said are written into the bill's history.
 *   * The figures stay: Reckon's total and the bill's total are both still on the bill afterwards.
 */
import type { SaveBillResponse } from "@/lib/api/types";
import type { Ctx } from "@/lib/app/ctx";
import { CHECKED_IN_RECKON_EVENT, reckonCheckNote } from "./inReckon";
import { billAnswer, Refusal } from "./service";

const NOT_FOUND = "That bill could not be found. It may have been removed. Refresh the page.";
const NOT_IN_RECKON = "This bill is not in Reckon, so there is nothing to mark as checked there.";
const SAYS_SOMETHING_ELSE = "What is recorded against this bill has changed since you opened it. Read it again, then mark it as checked.";

/**
 * POST /api/bills/[id]/checked  { seen }: marks what is recorded against a posted bill as dealt with.
 * `seen` is the note as the person was shown it. Answers the bill as it now stands, with its checks.
 * Marking a bill that someone has already marked is not an error and writes no second history entry.
 */
export async function markCheckedInReckon(ctx: Ctx, id: string, seen: string, staffId: string): Promise<SaveBillResponse> {
  const { repo } = ctx;
  const before = await repo.getBill(id);
  if (!before) throw new Refusal(NOT_FOUND, "not_found");
  if (before.status !== "posted") throw new Refusal(NOT_IN_RECKON, "conflict", "wrong_state");
  const note = reckonCheckNote(before);
  if (note === null) return billAnswer(ctx, id); // somebody already has: there is nothing left to mark
  if (note !== seen) throw new Refusal(SAYS_SOMETHING_ELSE, "conflict", "stale");

  const cleared = await repo.clearPostedNote(id, seen);
  if (!cleared) {
    // it changed between the look and the write: say where it stands now
    const now = await repo.getBill(id);
    if (!now) throw new Refusal(NOT_FOUND, "not_found");
    if (now.status !== "posted") throw new Refusal(NOT_IN_RECKON, "conflict", "wrong_state");
    if (reckonCheckNote(now) === null) return billAnswer(ctx, id); // someone else marked it at the same moment
    throw new Refusal(SAYS_SOMETHING_ELSE, "conflict", "stale");
  }
  await repo.addEvent({ bill_id: cleared.id, document_id: null, actor_id: staffId, type: CHECKED_IN_RECKON_EVENT, detail: `Marked as checked in Reckon. What it said: ${seen}` });
  return billAnswer(ctx, id);
}
