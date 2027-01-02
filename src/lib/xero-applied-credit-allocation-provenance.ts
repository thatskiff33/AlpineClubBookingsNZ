/**
 * The record that Xero holds an applied-credit allocation (`INV-PAY-198`,
 * `INV-MOD-017`), per credit note and invoice, in one of two shapes and never both:
 *
 * - ONE ANCHOR on the Payment (`APPLIED_CREDIT_REMAINDER_ALLOCATION`), where the app
 *   made the note for that booking and allocated it as a whole. It equals the sum of
 *   the note's slices.
 * - A LINK ON EACH SLICE (`APPLIED_CREDIT_ALLOCATION`), everywhere else.
 *
 * The app's own give-back adds up whatever is active and compares it with Xero
 * (`linkedCurrentCents`), so both shapes at once would count the note twice.
 *
 * A change ends the active record and writes its successor under a new id, so the
 * history stays; at nothing it only ends it. The caller holds the member's credit key.
 */
import type { Prisma } from "@prisma/client";
import { buildSyntheticAllocationLinkId, getJsonRecord } from "@/lib/xero-inbound/amounts";
import { APPLIED_CREDIT_ALLOCATION_ROLE, APPLIED_CREDIT_REMAINDER_ALLOCATION_ROLE } from "@/lib/xero-applied-credit-link-roles";

type ProvenanceDb = Pick<Prisma.TransactionClient, "xeroObjectLink">;

/** Where one record hangs: the Payment for the whole note, or one slice. */
interface Anchor {
  localModel: "Payment" | "MemberCreditNoteAllocation";
  localId: string;
  role: typeof APPLIED_CREDIT_ALLOCATION_ROLE | typeof APPLIED_CREDIT_REMAINDER_ALLOCATION_ROLE;
}

type ActiveLink = { id: string; localId: string; metadata: Prisma.JsonValue };

/** One note's allocation to one invoice, as the slices now stand. */
export interface NoteAllocationRecord {
  xeroCreditNoteId: string;
  invoiceId: string;
  /**
   * Other invoices of the same payment that Xero's reading totals into `invoiceId`,
   * with its cents on each: a record on one of them moves here. Left out by a caller
   * with no reading, which only checks.
   */
  otherInvoices?: ReadonlyArray<{ invoiceId: string; amountCents: number }>;
  /**
   * The note's slices on the booking, a deleted one at 0, and whether this call's caller has just changed each.
   * `created`: the caller has just made the slice, so nothing can have recorded it yet and it is recorded now.
   */
  slices: ReadonlyArray<{ id: string; amountCents: number; changed: boolean; created?: boolean }>;
  /** Whether a slice that was there before and Xero has never been recorded as holding may be recorded now. */
  allowMissing: boolean;
}

/** The cents a link records: its row's whole amount where one Xero allocation is only part of it. */
export function recordedAllocationCents(metadata: Record<string, unknown> | null): number | null {
  if (typeof metadata?.rowTargetCents === "number") return metadata.rowTargetCents;
  return typeof metadata?.amountCents === "number" ? metadata.amountCents : null;
}

/** The other invoices of the payment some of the recorded cents are on. */
function alsoOnInvoiceIds(metadata: Record<string, unknown> | null): string[] {
  const ids = metadata?.alsoOnInvoiceIds;
  return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : [];
}

/** Check, or bring up to date, the record that Xero holds this note's slices on this invoice. */
export async function ensureNoteAllocationProvenance(db: ProvenanceDb, record: NoteAllocationRecord): Promise<void> {
  const { xeroCreditNoteId, invoiceId, otherInvoices = [], slices, allowMissing } = record;
  const activeAnchors = (
    await db.xeroObjectLink.findMany({
      where: {
        localModel: "Payment",
        xeroObjectType: "ALLOCATION",
        role: APPLIED_CREDIT_REMAINDER_ALLOCATION_ROLE,
        active: true,
        metadata: { path: ["creditNoteId"], equals: xeroCreditNoteId },
      },
      select: { id: true, localId: true, metadata: true },
    })
  ).filter((link) => {
    const linkedInvoiceId = getJsonRecord(link.metadata)?.invoiceId;
    return linkedInvoiceId === invoiceId || otherInvoices.some((other) => other.invoiceId === linkedInvoiceId);
  });
  const [anchor, ...moreAnchors] = activeAnchors;
  if (anchor !== undefined) {
    // One Payment may carry a link per Xero allocation, each stating the note's whole amount.
    if (moreAnchors.some((link) => link.localId !== anchor.localId)) {
      throw new Error(`Applied credit note ${xeroCreditNoteId} has mismatched active Xero provenance`);
    }
    return settleAnchor(db, record, {
      anchor: { localModel: "Payment", localId: anchor.localId, role: APPLIED_CREDIT_REMAINDER_ALLOCATION_ROLE },
      activeLinks: activeAnchors,
      amountCents: slices.reduce((sum, slice) => sum + slice.amountCents, 0),
      changed: slices.some((slice) => slice.changed),
      subject: `credit note ${xeroCreditNoteId}`,
    });
  }

  for (const slice of slices) {
    const activeLinks = await db.xeroObjectLink.findMany({
      where: { localModel: "MemberCreditNoteAllocation", localId: slice.id, xeroObjectType: "ALLOCATION", role: APPLIED_CREDIT_ALLOCATION_ROLE, active: true },
      select: { id: true, localId: true, metadata: true },
    });
    if (activeLinks.length === 0 && !allowMissing && !slice.created) {
      // `busyWhileCardAllocationUnfinished` reads these words: a card booking's allocation may still be running.
      throw new Error(`Applied-credit allocation slice ${slice.id} has no active Xero provenance`);
    }
    await settleAnchor(db, record, {
      anchor: { localModel: "MemberCreditNoteAllocation", localId: slice.id, role: APPLIED_CREDIT_ALLOCATION_ROLE },
      activeLinks,
      amountCents: slice.amountCents,
      changed: slice.changed,
      subject: `allocation slice ${slice.id}`,
    });
  }
}

/** One anchor's active links agree with `amountCents`, or are ended and followed by one that does. */
async function settleAnchor(
  db: ProvenanceDb,
  { xeroCreditNoteId, invoiceId, otherInvoices }: NoteAllocationRecord,
  state: { anchor: Anchor; activeLinks: readonly ActiveLink[]; amountCents: number; changed: boolean; subject: string },
): Promise<void> {
  const { anchor, activeLinks, amountCents } = state;
  const recorded = activeLinks.map((link) => {
    const metadata = getJsonRecord(link.metadata);
    return { creditNoteId: metadata?.creditNoteId, invoiceId: metadata?.invoiceId, cents: recordedAllocationCents(metadata), alsoOn: alsoOnInvoiceIds(metadata) };
  });
  // The app's own give-back takes a note off one invoice only, so it is refused here, before any credit moves.
  if (otherInvoices === undefined && recorded.some((link) => link.alsoOn.length > 0)) {
    throw new Error(
      `Credit note ${xeroCreditNoteId} pays more than one invoice of this booking. In Xero, leave it on the booking's own invoice only, then sync the note and try again`,
    );
  }
  const alsoOn = (otherInvoices ?? []).filter((other) => other.amountCents > 0).map((other) => other.invoiceId).sort();
  const changed =
    state.changed ||
    recorded.some((link) => otherInvoices?.some((other) => other.invoiceId === link.invoiceId) || link.alsoOn.join() !== alsoOn.join());
  if (!changed && activeLinks.length > 0) {
    if (recorded.some((link) => link.creditNoteId !== xeroCreditNoteId || link.invoiceId !== invoiceId || link.cents !== amountCents)) {
      throw new Error(`Applied-credit ${state.subject} has mismatched active Xero provenance`);
    }
    return;
  }

  if (activeLinks.length > 0) {
    await db.xeroObjectLink.updateMany({ where: { id: { in: activeLinks.map((link) => link.id) } }, data: { active: false } });
  }
  if (amountCents <= 0) return;

  const syntheticBaseId = buildSyntheticAllocationLinkId(xeroCreditNoteId, invoiceId, amountCents);
  // Never reactivate a superseded synthetic link when a later manual edit
  // returns to an old amount: include the immediately superseded anchors in
  // the replacement identity so inactive provenance remains immutable history.
  const xeroObjectId = changed && activeLinks.length > 0 ? `${syntheticBaseId}:after:${activeLinks.map((link) => link.id).sort().join(",")}` : syntheticBaseId;
  const metadata = {
    creditNoteId: xeroCreditNoteId,
    invoiceId,
    amountCents,
    rowTargetCents: amountCents,
    repairedFromStampedMemberCredit: true,
    providerTargetReconciled: changed,
    ...(alsoOn.length > 0 ? { alsoOnInvoiceIds: alsoOn } : {}),
  };
  await db.xeroObjectLink.upsert({
    where: { localModel_localId_xeroObjectType_xeroObjectId_role: { ...anchor, xeroObjectType: "ALLOCATION", xeroObjectId } },
    create: { ...anchor, xeroObjectType: "ALLOCATION", xeroObjectId, active: true, metadata },
    update: { active: true, metadata },
  });
}
