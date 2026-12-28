/**
 * Creates the Xero credit note for one approved manual grant and stamps that
 * credit row (#4431). The outbox calls this. Approval only queues the row.
 */
import { CreditType, type Prisma } from "@prisma/client";
import { CreditNote } from "xero-node";
import { ADMIN_GRANT_CREDIT_NOTE_ROLE } from "@/lib/admin-grant-credit-note";
import { buildAdminGrantCreditNotePayload, type AdminGrantCreditNotePayload } from "@/lib/admin-grant-credit-note-payload";
import { readClubTimeZoneOutsideRequest } from "@/lib/club-time-zone-runtime";
import { prisma } from "@/lib/prisma";
import { callXeroApi, getAuthenticatedXeroClient } from "@/lib/xero-api-client";
import { MINT_LINE_CATEGORY_KEYS, mintLineItems } from "@/lib/xero-applied-credit-mint-accounts";
import { findOrCreateXeroContact, retryXeroWriteWithContactRepair } from "@/lib/xero-contacts";
import { getResolvedAccountMappingWithFallback } from "@/lib/xero-mappings";
import { assertMintLinesSentToJudgedOrganisation, resolveMintLines } from "@/lib/xero-mint-line-resolution";
import type { XeroOperationClaim } from "@/lib/xero-operation-outcome-guard";
import { xeroDocumentDateForClubToday } from "@/lib/xero-provider-dates";
import { xeroOutboxWaitOf } from "@/lib/xero-tax-category-hold";
import { completeXeroSyncOperation, failXeroSyncOperation, upsertXeroObjectLink } from "@/lib/xero-sync";

/**
 * Stamp this credit with this note, and no other row. A second note id does
 * not overwrite. The same id is success, so a replay after a crash between
 * the stamp and the link finishes the link.
 */
export async function stampAdminGrantCreditNote(
  creditId: string,
  amountCents: number,
  noteId: string,
  db: Pick<Prisma.TransactionClient, "memberCredit"> = prisma,
): Promise<void> {
  const stamped = await db.memberCredit.updateMany({
    where: {
      id: creditId,
      type: CreditType.ADMIN_ADJUSTMENT,
      amountCents,
      xeroCreditNoteId: null,
    },
    data: { xeroCreditNoteId: noteId },
  });
  if (stamped.count === 1) return;
  const row = await db.memberCredit.findUnique({
    where: { id: creditId },
    select: { type: true, amountCents: true, xeroCreditNoteId: true },
  });
  if (
    row?.type === CreditType.ADMIN_ADJUSTMENT &&
    row.amountCents === amountCents &&
    row.xeroCreditNoteId === noteId
  ) {
    return;
  }
  throw new Error("This credit already has a different Xero credit note, so the grant note was not stamped.");
}

async function finishGrantNote(
  claim: XeroOperationClaim,
  creditId: string,
  noteId: string,
  noteNumber: string | null,
): Promise<void> {
  await upsertXeroObjectLink({
    localModel: "MemberCredit",
    localId: creditId,
    xeroObjectType: "CREDIT_NOTE",
    xeroObjectId: noteId,
    xeroObjectNumber: noteNumber,
    role: ADMIN_GRANT_CREDIT_NOTE_ROLE,
  });
  await completeXeroSyncOperation(claim, {
    xeroObjectType: "CREDIT_NOTE",
    xeroObjectId: noteId,
    xeroObjectNumber: noteNumber,
    extraLinks: [
      {
        localModel: "MemberCredit",
        localId: creditId,
        xeroObjectType: "CREDIT_NOTE",
        xeroObjectId: noteId,
        xeroObjectNumber: noteNumber,
        role: ADMIN_GRANT_CREDIT_NOTE_ROLE,
      },
    ],
  });
}

export async function createAdminGrantCreditNote(input: {
  syncOperation: XeroOperationClaim;
  payload: AdminGrantCreditNotePayload;
}): Promise<void> {
  const { syncOperation, payload } = input;
  try {
    const credit = await prisma.memberCredit.findUnique({
      where: { id: payload.memberCreditId },
      select: {
        id: true,
        memberId: true,
        amountCents: true,
        type: true,
        description: true,
        xeroCreditNoteId: true,
      },
    });
    if (
      !credit ||
      credit.type !== CreditType.ADMIN_ADJUSTMENT ||
      credit.amountCents !== payload.amountCents ||
      credit.amountCents <= 0
    ) {
      throw new Error("Admin grant credit note does not match a positive admin adjustment for that amount.");
    }

    const operation = await prisma.xeroSyncOperation.findUnique({
      where: { id: syncOperation.id },
      select: { idempotencyKey: true, createdByMemberId: true },
    });
    if (!operation?.idempotencyKey) {
      throw new Error("Admin grant credit note has no idempotency key.");
    }

    const existing = await prisma.xeroObjectLink.findFirst({
      where: {
        localModel: "MemberCredit",
        localId: credit.id,
        xeroObjectType: "CREDIT_NOTE",
        role: ADMIN_GRANT_CREDIT_NOTE_ROLE,
        active: true,
      },
      select: { xeroObjectId: true, xeroObjectNumber: true },
    });
    // ALP-1198: a credit that already names its note, whose link was never written, gets no second one.
    const madeNoteId = existing?.xeroObjectId ?? credit.xeroCreditNoteId;
    if (madeNoteId) {
      await stampAdminGrantCreditNote(credit.id, payload.amountCents, madeNoteId);
      await finishGrantNote(syncOperation, credit.id, madeNoteId, existing?.xeroObjectNumber ?? null);
      return;
    }

    // #5917: a goodwill mapping that could not be read fails, as the remainder
    // note's does, rather than falling back to the refund account's income code.
    const mapping = await getResolvedAccountMappingWithFallback(payload.mappingKey, prisma, {
      throwOnReadError: MINT_LINE_CATEGORY_KEYS.has(payload.mappingKey),
    });
    const description = `Account credit granted: ${credit.description}`;
    // #4632: a grant has no charge behind it, so its anchor is its operation's creation.
    // #5917: before the contact lookup, which can create a Xero contact, so a
    // goodwill line on an expense account whose tax Xero cannot carry, or whose
    // account the chart cannot class, is refused with nothing written.
    const lines = await resolveMintLines({ kind: "xero-operation", operationId: syncOperation.id }, [
      { mappingKey: payload.mappingKey, mapping, amountCents: payload.amountCents },
    ]);
    const { taxRendering } = lines;
    const lineItems = mintLineItems(lines.codings, description, taxRendering, lines.categoryTaxes);
    const { xero, tenantId } = await getAuthenticatedXeroClient();
    // #5368: a reconnect since a category's code was judged sends nothing.
    assertMintLinesSentToJudgedOrganisation(lines, tenantId);
    // The member the credit belongs to now, not an id frozen when it was approved.
    const contactId = await findOrCreateXeroContact(credit.memberId, {
      createdByMemberId: operation.createdByMemberId ?? undefined,
    });
    const noteDate = xeroDocumentDateForClubToday(await readClubTimeZoneOutsideRequest());
    const reference = `Admin credit ${credit.id.slice(0, 8)}`;
    const buildCreditNote = (resolvedContactId: string): CreditNote => ({
      type: CreditNote.TypeEnum.ACCRECCREDIT,
      contact: { contactID: resolvedContactId },
      date: noteDate,
      lineAmountTypes: taxRendering.lineAmountTypes,
      lineItems,
      reference,
      status: CreditNote.StatusEnum.AUTHORISED,
    });

    const response = await retryXeroWriteWithContactRepair({
      memberId: credit.memberId,
      currentContactId: contactId,
      workflow: "createAdminGrantCreditNote",
      operationId: syncOperation.id,
      createdByMemberId: operation.createdByMemberId ?? undefined,
      // A contact repair replaces the stored payload with this object (#3791).
      // The queued request rides on it, built by its one builder (#5221): the
      // outbox routes and claims the row by its `queueType`, and a row given
      // back to PENDING without it is skipped on every pass.
      buildRequestPayload: (resolvedContactId) => ({
        ...buildAdminGrantCreditNotePayload(payload),
        creditNotes: [buildCreditNote(resolvedContactId)],
      }),
      run: ({ contactId: resolvedContactId }) =>
        callXeroApi(
          () =>
            xero.accountingApi.createCreditNotes(
              tenantId,
              { creditNotes: [buildCreditNote(resolvedContactId)] },
              undefined,
              undefined,
              operation.idempotencyKey ?? undefined,
            ),
          {
            operation: "createCreditNotes",
            resourceType: "CREDIT_NOTE",
            workflow: "createAdminGrantCreditNote",
            context: `createCreditNotes(admin grant ${credit.id})`,
          },
        ),
    });

    const created = response.body.creditNotes?.[0];
    if (!created?.creditNoteID) {
      throw new Error("Xero did not return a credit note for this admin grant.");
    }
    await stampAdminGrantCreditNote(credit.id, payload.amountCents, created.creditNoteID);
    await finishGrantNote(
      syncOperation,
      credit.id,
      created.creditNoteID,
      created.creditNoteNumber ?? null,
    );
  } catch (error) {
    // #5917: a wait the outbox recognises, such as a tax category Xero cannot
    // carry yet, leaves the row RUNNING under its claim, so the outbox gives it
    // back to PENDING and asks again on its recheck (`xeroOutboxWaitOf`), as it
    // does an applied-credit allocation's. Nothing was sent: the refusals come
    // before the first provider write.
    if (xeroOutboxWaitOf(error)) throw error;
    await failXeroSyncOperation(syncOperation, error);
    throw error;
  }
}
