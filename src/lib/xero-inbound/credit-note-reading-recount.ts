import type { CreditNote as XeroCreditNote } from "xero-node";
import { type XeroObjectLinkInput } from "@/lib/xero-sync";
import { isIncludedRefundCreditNoteStatus } from "@/lib/xero-refund-note-status";
import { directRecountPaymentIds, type NoteReading, retireUnlistedCreditNoteAllocations, withHeldFloorAlerts, writeCurrentCreditNoteAllocations } from "./retire-unlisted-credit-note-allocations";
import { findPaymentIdsWithCancelledRefundNoteMirror } from "./object-links";
import { repairRefundedPaymentBusinessState } from "./credit-note-repairs";
import { resolveModificationRefundAmountsByPaymentId } from "./modification-note-refunds";
import type { BankTransferFloorAlert } from "./credit-note-bank-transfer-floor";
import type { AccountCreditAllocationTarget, RefundedPaymentBusinessStateRepairResult } from "./types";

/**
 * What a credit-note reading does after its link writes (`writeCreditNoteLinks`), in one place for every caller:
 * the inbound sync (`reconcileXeroCreditNote`) and the operator's retirement of a note Xero cannot find (#5233),
 * which records a DELETED reading through this same path so its recount is a void's.
 *
 * Under held floor alerts (#4449, seeded with the status writes' own, #5251): the reading's allocation writes, the
 * removal of the invoices it no longer lists (#4447; #5289 A: every one for a cancelled modification note), each
 * payment decided under its row, the booking the note was raised for among them (#5685), then the recount (`repairRefundedPaymentBusinessState`) of the linked payments,
 * those whose mirror a void turned off (#4291), and those the removal decided, and
 * the card payments its allocations reached (#5562); and (#3911) every payment a status
 * write, an allocation write or a removal left with no proof of capture, live reading or not.
 */
export async function recountAfterCreditNoteReading(input: {
  creditNoteId: string;
  creditNote: Pick<XeroCreditNote, "status" | "total" | "appliedAmount" | "remainingCredit" | "creditNoteNumber">;
  /** The reading's snapshot (`xeroCreditNoteSnapshotMetadata`); a stored newer one refuses the removal. */
  readingMetadata: unknown;
  /** The note's snapshots as stored before this reading's writes (`readStoredCreditNoteSnapshots`). */
  priorSnapshots: readonly unknown[];
  isModificationNote: boolean;
  allocationTargets: AccountCreditAllocationTarget[];
  allocationLinks: readonly XeroObjectLinkInput[];
  linkedPaymentIds: readonly string[];
  /** The floor alerts `writeCreditNoteLinks` held for this reading. */
  statusFloorAlerts: BankTransferFloorAlert[];
  /** #3911: the payments `writeCreditNoteLinks` left with no proof of capture, whose status only the recount decides. */
  statusUnprovenPaymentIds?: readonly string[];
}): Promise<{ refundedPaymentRepair: RefundedPaymentBusinessStateRepairResult; voidedMirrorPaymentIds: string[]; recountedPaymentIds: string[] }> {
  const { creditNoteId, creditNote, isModificationNote, allocationTargets } = input;
  return withHeldFloorAlerts(async (held) => {
    const unprovenPaymentIds = [...(input.statusUnprovenPaymentIds ?? [])];
    const reading: NoteReading = {
      status: creditNote.status,
      readingMetadata: input.readingMetadata,
      priorSnapshots: input.priorSnapshots,
      listedInvoiceIds: new Set(allocationTargets.map((target) => target.invoiceId)),
    };
    // #5685: an edit note moved from one invoice to another is turned on and off in this one write.
    await writeCurrentCreditNoteAllocations(input.allocationLinks, { creditNoteId, isModificationNote, reading, unprovenPaymentIds, heldFloorAlerts: held.alerts });
    // A refusing snapshot turns nothing off.
    const removal = await retireUnlistedCreditNoteAllocations({ ...reading, creditNoteId, isModificationNote, heldFloorAlerts: held.alerts });

    const resolveCurrentModificationRefunds = () => resolveModificationRefundAmountsByPaymentId({ creditNoteId, isModificationNote, allocationTargets });
    const modificationRefundAmountsByPaymentId = await resolveCurrentModificationRefunds();

    // #4291: a cancelled note still recounts the payments whose mirror its void
    // turned off (the pointer released with it), and only them: a live read
    // never resolves a voided mirror. Read AFTER the reading's link writes, so a
    // concurrent event's void that committed meanwhile is seen here.
    const voidedMirrorPaymentIds = isIncludedRefundCreditNoteStatus(creditNote.status) ? [] : await findPaymentIdsWithCancelledRefundNoteMirror(creditNoteId);

    // #5289 A: a cancelled reading's removed payments are found nowhere else; the recount decides them again,
    // #5562: and the card payments its allocations reached; #3911: and, live or not, those left with no proof of capture.
    const directPaymentIds = directRecountPaymentIds({
      linkedPaymentIds: input.linkedPaymentIds, voidedMirrorPaymentIds, status: creditNote.status,
      removedPaymentIds: [...removal.decidedPaymentIds, ...removal.cardPaymentIds], unprovenPaymentIds: [...unprovenPaymentIds, ...removal.unprovenPaymentIds],
    });
    held.recountedPaymentIds = new Set([...directPaymentIds, ...modificationRefundAmountsByPaymentId.keys()]);
    const refundedPaymentRepair = await repairRefundedPaymentBusinessState({
      creditNoteId,
      creditNote,
      directPaymentIds,
      modificationRefundAmountsByPaymentId,
      recomputeModificationRefundAmounts: resolveCurrentModificationRefunds,
      // #4449: an edit note's anchor the recount adds is decided there, so the alert a removal held for it is dropped too.
      onRecount: (paymentIds) => {
        held.recountedPaymentIds = new Set([...held.recountedPaymentIds, ...paymentIds]);
      },
    });
    return { refundedPaymentRepair, voidedMirrorPaymentIds, recountedPaymentIds: [...held.recountedPaymentIds] };
  }, input.statusFloorAlerts);
}
