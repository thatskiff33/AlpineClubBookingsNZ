/**
 * An allocation Xero holds that the app never recorded: the app stopped, or its
 * time limit passed, between Xero making it and the record. Sending it again
 * would take the same cents twice wherever the document still holds enough, so
 * each sender looks here first (ALP-1198, `INV-INT-058`; #5204 for cash).
 */
import { prisma } from "@/lib/prisma";
import { callXeroApi, getAuthenticatedXeroClient } from "@/lib/xero-api-client";
import { xeroAllocationsOf } from "@/lib/xero-credit-note-outside-spend";
import { buildSyntheticAllocationId } from "@/lib/xero-invoice-helpers";

/** The first of `held` to `invoiceId` for exactly `cents` that `unrecorded` leaves over, or null. It is asked only when there is a match. */
export async function findUnrecordedAllocation<Held extends { invoiceId: string | null; cents: number }>(
  held: readonly Held[],
  sought: { invoiceId: string; cents: number },
  unrecorded: (matches: Held[]) => Promise<readonly Held[]>,
): Promise<Held | null> {
  const matches = held.filter((allocation) => allocation.invoiceId === sought.invoiceId && allocation.cents === sought.cents);
  return matches.length === 0 ? null : ((await unrecorded(matches))[0] ?? null);
}

/**
 * Whether Xero already holds this allocation of a credit note, unrecorded. Xero
 * gives a note's allocations no lasting id, so they are counted: one belongs to
 * each OTHER credit slice whose own allocation of the same note, invoice and
 * cents is recorded. Links under other owners are not counted: the inbound sync
 * writes those for any allocation it reads, this one included.
 */
export async function creditNoteAllocationAlreadyInXero(sought: { creditNoteId: string; invoiceId: string; cents: number; localId: string | null }): Promise<boolean> {
  const { creditNoteId, invoiceId, cents } = sought;
  const { xero, tenantId } = await getAuthenticatedXeroClient();
  const response = await callXeroApi(() => xero.accountingApi.getCreditNote(tenantId, creditNoteId), {
    operation: "getCreditNote",
    resourceType: "CREDIT_NOTE",
    workflow: "findUnrecordedAllocation",
    context: `getCreditNote(${creditNoteId}) before allocating it again`,
  });
  const note = response.body.creditNotes?.[0];
  if (!note) throw new Error(`Xero did not return credit note ${creditNoteId}, so whether it was already allocated is not known. Nothing was sent.`);
  const found = await findUnrecordedAllocation(xeroAllocationsOf(note.allocations), sought, async (matches) =>
    matches.slice(
      await prisma.xeroObjectLink.count({
        where: {
          localModel: "MemberCreditNoteAllocation",
          ...(sought.localId ? { localId: { not: sought.localId } } : {}),
          xeroObjectType: "ALLOCATION",
          xeroObjectId: buildSyntheticAllocationId(creditNoteId, invoiceId, cents),
          active: true,
        },
      }),
    ),
  );
  return found !== null;
}

/** An earlier send of this allocation, under the same key, that did not finish. */
export async function allocationWasSentBefore(correlationKey: string, ownOperationId: string): Promise<boolean> {
  const earlier = await prisma.xeroSyncOperation.findFirst({
    where: { correlationKey, operationType: "ALLOCATE", id: { not: ownOperationId }, status: { notIn: ["SUCCEEDED", "CANCELLED"] } },
    select: { id: true },
  });
  return earlier !== null;
}
