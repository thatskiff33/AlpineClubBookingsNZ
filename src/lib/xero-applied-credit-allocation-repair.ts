import { CreditType, Prisma } from "@prisma/client";
import { APPLIED_CREDIT_ALLOCATION_ROLES } from "./xero-applied-credit-link-roles";
import type { ClubFormat } from "@/lib/club-format";
import { formatCents } from "@/lib/utils";
import { loadCashCoveredAppliedCents } from "@/lib/invoice-clearing-amount";
import { writtenDownCentsByCreditNote } from "@/lib/xero-credit-note-write-down";
import { getJsonRecord } from "@/lib/xero-inbound/amounts";
import { ensureNoteAllocationProvenance, type NoteAllocationRecord } from "@/lib/xero-applied-credit-allocation-provenance";
import { type CreditNoteSlice, findUniqueFundingLot, shareNoteTarget } from "@/lib/xero-applied-credit-note-share";
import { bookingOfMembersRemainderNote } from "@/lib/xero-remainder-note";

type RepairDb = Prisma.TransactionClient;

export interface ProviderAppliedCreditTarget {
  xeroCreditNoteId: string;
  amountCents: number;
  /** Other invoices of the same payment whose cents of this note `amountCents` already counts. */
  otherInvoices?: NoteAllocationRecord["otherInvoices"];
}

interface AppliedCreditRepairOptions {
  providerTarget?: ProviderAppliedCreditTarget;
  /**
   * The member whose credit ledger the caller holds locked. It says whose credit
   * a provider target is only where the booking has no applied row to say so: a
   * cancelled booking takes none (ALP-1408). The note must still be that
   * member's one funding lot, or one the app made from that member's lots.
   */
  creditLedgerMemberId?: string;
}

async function assertSliceFitsFundingLot(params: {
  db: RepairDb;
  memberId: string;
  memberCreditId: string;
  fundingCents: number;
  targetCents: number;
  bookingId: string;
  xeroCreditNoteId: string;
  format: ClubFormat;
}) {
  const allocated = await params.db.memberCreditNoteAllocation.aggregate({
    where: { memberCreditId: params.memberCreditId },
    _sum: { amountCents: true },
  });
  // #4219: credit written down because its note was used outside the app is gone.
  // The write-down is per note, not per lot. The converge only writes one for a
  // note with a single funding lot, so on this path it is exact; a note that
  // later grew a second lot could only be refused here, never over-allocated.
  const writtenDown = await writtenDownCentsByCreditNote(params.db, params.memberId, [params.xeroCreditNoteId]);
  const remainingCents = Math.max(
    0,
    params.fundingCents - (allocated._sum.amountCents ?? 0) - (writtenDown.get(params.xeroCreditNoteId) ?? 0),
  );
  if (params.targetCents > remainingCents) {
    throw new Error(
      `Cannot repair applied credit note ${params.xeroCreditNoteId} for booking ${params.bookingId}: applied ${formatCents(params.targetCents, params.format)} exceeds remaining funding lot ${formatCents(remainingCents, params.format)}`,
    );
  }
}

/**
 * One credit note's slices on the booking brought to the amount Xero shows, with
 * their record in Xero. `shareNoteTarget` says which credit gives what. Superseded
 * records are ended, never erased. Returns how many slices were created.
 */
async function recordProviderTarget(
  db: RepairDb,
  format: ClubFormat,
  input: { bookingId: string; invoiceId: string; memberId: string | undefined; slices: readonly CreditNoteSlice[]; target: ProviderAppliedCreditTarget },
): Promise<number> {
  const { bookingId, invoiceId, memberId, target } = input;
  const { xeroCreditNoteId } = target;
  if (!Number.isInteger(target.amountCents) || target.amountCents < 0) {
    throw new Error("Provider applied-credit target must be non-negative integer cents");
  }
  if (target.amountCents === 0 && !input.slices.some((slice) => slice.xeroCreditNoteId === xeroCreditNoteId)) return 0;
  if (!memberId) {
    throw new Error(`Cannot repair applied credit note ${xeroCreditNoteId}: no member ledger row proves ownership`);
  }
  const mintedForBookingId = await bookingOfMembersRemainderNote(db, xeroCreditNoteId, memberId);
  const shares = await shareNoteTarget(db, {
    bookingId, memberId, xeroCreditNoteId, targetCents: target.amountCents, bookingSlices: input.slices, minted: mintedForBookingId !== null, format,
  });

  let created = 0;
  const written: NoteAllocationRecord["slices"][number][] = [];
  for (const { memberCreditId, current, amountCents } of shares) {
    if (current === null) {
      const { id } = await db.memberCreditNoteAllocation.create({
        data: { memberCreditId, xeroCreditNoteId, appliedToBookingId: bookingId, amountCents },
        select: { id: true, createdAt: true },
      });
      written.push({ id, amountCents, changed: true, created: true });
      created += 1;
      continue;
    }
    const changed = current.amountCents !== amountCents;
    if (changed && amountCents === 0) await db.memberCreditNoteAllocation.delete({ where: { id: current.id } });
    else if (changed) await db.memberCreditNoteAllocation.update({ where: { id: current.id }, data: { amountCents } });
    written.push({ id: current.id, amountCents, changed });
  }
  await ensureNoteAllocationProvenance(db, {
    xeroCreditNoteId, invoiceId, otherInvoices: target.otherInvoices, slices: written,
    // The app writes a minted note's slices before it allocates the note. A slice of its own booking with no
    // record yet means that allocation is still running and writes its own: one made here would stand beside it.
    // A slice this call has just made is always recorded (`created`).
    allowMissing: mintedForBookingId !== bookingId,
  });
  return created;
}

/**
 * Compatibility repair for inbound/legacy applied-credit rows that predate the
 * precise per-note slice ledger. Callers already hold the member-credit lock.
 *
 * Without a provider target this validates existing working slices against the
 * signed historical ledger. A positive clamp offset permits the still-provider-
 * allocated total to sit between the new net target and the historical negative
 * total until the durable deallocation converges. Any other mismatch fails
 * closed. Cents an overpayment or prepayment covers (#5204) are in the ledger
 * rows but never in a note slice, so the slices answer for the rest. With a
 * provider target (only the inbound Xero path), the note's slices are brought to
 * that observed amount (`recordProviderTarget`, `INV-PAY-198`), preserving both
 * ledger history and allocation-link history.
 */
export async function repairLegacyAppliedCreditNoteAllocationsForBooking(
  bookingId: string,
  invoiceId: string,
  db: RepairDb,
  format: ClubFormat,
  options?: AppliedCreditRepairOptions,
): Promise<number> {
  const appliedRows = await db.memberCredit.findMany({
    where: {
      appliedToBookingId: bookingId,
      type: CreditType.BOOKING_APPLIED,
    },
    select: {
      memberId: true,
      amountCents: true,
      xeroCreditNoteId: true,
    },
  });
  const memberIds = [...new Set(appliedRows.map((row) => row.memberId))];
  if (memberIds.length > 1) {
    throw new Error(`Applied credit for booking ${bookingId} spans multiple members`);
  }

  const negativeByNote = new Map<string, number>();
  for (const row of appliedRows) {
    if (row.amountCents >= 0 || !row.xeroCreditNoteId) continue;
    negativeByNote.set(
      row.xeroCreditNoteId,
      (negativeByNote.get(row.xeroCreditNoteId) ?? 0) + Math.abs(row.amountCents),
    );
  }
  const historicalNegativeCents = [...negativeByNote.values()].reduce(
    (sum, cents) => sum + cents,
    0,
  );
  const positiveOffsetCents = appliedRows
    .filter((row) => row.amountCents > 0)
    .reduce((sum, row) => sum + row.amountCents, 0);
  const desiredAppliedCents = Math.max(
    0,
    -appliedRows.reduce((sum, row) => sum + row.amountCents, 0),
  );

  const slices: CreditNoteSlice[] = await db.memberCreditNoteAllocation.findMany({
    where: { appliedToBookingId: bookingId },
    select: {
      id: true,
      memberCreditId: true,
      xeroCreditNoteId: true,
      amountCents: true,
      createdAt: true,
    },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });

  if (options?.providerTarget) {
    return recordProviderTarget(db, format, {
      bookingId, invoiceId, memberId: memberIds[0] ?? options.creditLedgerMemberId, slices, target: options.providerTarget,
    });
  }

  // #5204: the applied rows count overpayment-backed cents too. Those are
  // allocated from their own document, so the note slices owe only the rest.
  const cashCoveredCents = await loadCashCoveredAppliedCents(db, bookingId);
  const desiredNoteCents = Math.max(0, desiredAppliedCents - cashCoveredCents);
  const existingTotal = slices.reduce((sum, slice) => sum + slice.amountCents, 0);
  if (slices.length > 0) {
    const upperBound = Math.max(historicalNegativeCents, desiredNoteCents);
    if (
      existingTotal < desiredNoteCents ||
      existingTotal > upperBound ||
      (positiveOffsetCents === 0 && existingTotal !== desiredNoteCents)
    ) {
      throw new Error(
        `Existing applied-credit slices for booking ${bookingId} total ${formatCents(existingTotal, format)} but ledger permits ${formatCents(desiredNoteCents, format)}..${formatCents(upperBound, format)}`,
      );
    }
    for (const xeroCreditNoteId of new Set(slices.map((slice) => slice.xeroCreditNoteId))) {
      const held = slices.filter((slice) => slice.xeroCreditNoteId === xeroCreditNoteId);
      await ensureNoteAllocationProvenance(db, {
        xeroCreditNoteId, invoiceId, allowMissing: false, slices: held.map(({ id, amountCents }) => ({ id, amountCents, changed: false })),
      });
    }
    return 0;
  }

  // A fully deallocated booking retains its historical negative rows, positive
  // clamp offset, and inactive link/checkpoint history. Net zero is definitive:
  // recreating a working slice here would resurrect provider-released credit.
  if (desiredNoteCents === 0) return 0;
  // A booking with overpayment slices is on the precise ledger: a note share
  // with no slice is not legacy data to rebuild from the rows' stamps, which
  // carry the backed cents as well.
  if (cashCoveredCents > 0) {
    throw new Error(
      `Applied credit for booking ${bookingId} has ${formatCents(desiredNoteCents, format)} beyond its overpayment cover and no credit-note slice for it`,
    );
  }
  // One note, and one member that owns it: both are read here, so the
  // reconstruction below works from values rather than from counts (#2800).
  const [soleNote, ...extraNotes] = negativeByNote.entries();
  const owningMemberId = memberIds[0];
  if (soleNote === undefined || extraNotes.length > 0 || !owningMemberId) {
    throw new Error(
      `Cannot repair applied credit for booking ${bookingId}: precise note provenance is ambiguous`,
    );
  }
  const [xeroCreditNoteId, amountCents] = soleNote;
  const historicalLinks = await db.xeroObjectLink.findMany({
    where: {
      xeroObjectType: "ALLOCATION",
      role: { in: [...APPLIED_CREDIT_ALLOCATION_ROLES] },
      metadata: { path: ["invoiceId"], equals: invoiceId },
    },
    select: { id: true, active: true, metadata: true },
  });
  const matchingHistory = historicalLinks.filter((link) => {
    const metadata = getJsonRecord(link.metadata);
    return metadata?.creditNoteId === xeroCreditNoteId;
  });
  if (matchingHistory.length > 0) {
    throw new Error(
      `Cannot reconstruct applied credit note ${xeroCreditNoteId} for booking ${bookingId}: ${matchingHistory.length} active/inactive allocation-history tombstone(s) prove prior provider handling; require provider-observed repair`,
    );
  }
  const lot = await findUniqueFundingLot(db, owningMemberId, xeroCreditNoteId);
  await assertSliceFitsFundingLot({
    db,
    memberId: owningMemberId,
    memberCreditId: lot.id,
    fundingCents: lot.amountCents,
    targetCents: amountCents,
    bookingId,
    xeroCreditNoteId,
    format,
  });
  const allocation = await db.memberCreditNoteAllocation.create({
    data: {
      memberCreditId: lot.id,
      xeroCreditNoteId,
      appliedToBookingId: bookingId,
      amountCents,
    },
    select: { id: true, createdAt: true },
  });
  await ensureNoteAllocationProvenance(db, {
    xeroCreditNoteId, invoiceId, allowMissing: true, slices: [{ id: allocation.id, amountCents, changed: false }],
  });
  return 1;
}
