import { describe, expect, it } from "vitest";
import { buildAdminGrantCreditNotePayload } from "@/lib/admin-grant-credit-note-payload";
import { remainderNoteKey } from "@/lib/xero-remainder-note";
import { memberCreditNoteRecord } from "@/lib/xero-resolve-member-credit-note";
import { resolveCreditNotePrompt } from "@/lib/xero-resolve-refund-note";
import { GROUP_INVOICE_RESOLVE_REFUSAL } from "@/lib/xero-unanswered-exit";

/**
 * ALP-1198 (`INV-INT-028`): which failed operations ask an officer for the number
 * of the note behind a member's credit, for how many cents, and where the answer
 * is recorded. What the answer writes is proved on a real database in
 * `xero-unanswered-answers.realdb.test.ts` and the table beside it.
 */
type Row = Parameters<typeof memberCreditNoteRecord>[0];
const row = (overrides: Partial<Row>): Row => ({
  entityType: "CREDIT_NOTE", operationType: "CREATE", status: "FAILED", localModel: "Payment", localId: "pay_1",
  queueType: null, requestPayload: null, correlationKey: null, xeroObjectId: null, ...overrides,
});
const grant = row({
  localModel: "MemberCredit", localId: "credit_1", queueType: "ADMIN_GRANT_CREDIT_NOTE",
  requestPayload: buildAdminGrantCreditNotePayload({ amountCents: 4_000, mappingKey: "hutFeeRefunds", memberCreditId: "credit_1" }),
});
const remainder = row({ correlationKey: remainderNoteKey("pay_1", 2_550) });
const cancellation = row({ queueType: "ACCOUNT_CREDIT_NOTE", requestPayload: { queueType: "ACCOUNT_CREDIT_NOTE", refundAmountCents: 20_000, memberCreditId: "credit_2" } });
const edit = row({ queueType: "MODIFICATION_ACCOUNT_CREDIT_NOTE", localModel: "BookingModification", localId: "edit_1", requestPayload: { queueType: "MODIFICATION_ACCOUNT_CREDIT_NOTE", refundAmountCents: 3_000, paymentId: "pay_1" } });

type PromptRow = Parameters<typeof resolveCreditNotePrompt>[0];

describe("which rows ask for the number of the note behind a member's credit", () => {
  it.each([
    { name: "an approved grant", asked: grant, record: { backs: "grant", localModel: "MemberCredit", localId: "credit_1", amountCents: 4_000, paymentId: null } },
    { name: "a booking's credit with no note of its own", asked: remainder, record: { backs: "remainder", localId: "pay_1", role: "APPLIED_CREDIT_REMAINDER_NOTE", amountCents: 2_550, paymentId: "pay_1" } },
    { name: "a cancellation", asked: cancellation, record: { backs: "cancellation", localId: "pay_1", amountCents: 20_000, paymentId: "pay_1", memberCreditId: "credit_2" } },
    { name: "an edit's Retry from before ALP-1270, whose key alone says what it is", asked: row({ localModel: "BookingModification", localId: "edit_1", correlationKey: "booking-mod:edit_1:mod-unapplied-credit-note:3000:v1", requestPayload: { creditNotes: [{}], refundAmountCents: 3_000 } }), record: { backs: "edit", localId: "edit_1", amountCents: 3_000, paymentId: null, ownForReview: false } },
    { name: "an edit", asked: edit, record: { backs: "edit", localId: "edit_1", amountCents: 3_000, paymentId: "pay_1", ownForReview: false } },
  ])("$name: asked for its own cents, and the screen says it backs a credit", ({ asked, record }) => {
    expect(memberCreditNoteRecord(asked)).toMatchObject(record);
    expect(resolveCreditNotePrompt(asked as unknown as PromptRow)).toEqual({
      resolveAsksCreditNoteNumber: true, resolveCreditNoteAmountCents: record.amountCents, resolveCreditNoteBacksCredit: true, resolveRefusal: null,
    });
    // It names its note, it finished, or it is not the note's create: nothing is asked.
    for (const other of [{ xeroObjectId: "cn-1" }, { status: "PARTIAL" }, { status: "SUCCEEDED" }, { operationType: "UPDATE" }, { entityType: "INVOICE" }, { localId: null }]) {
      expect(memberCreditNoteRecord({ ...asked, ...other })).toBeNull();
    }
  });

  it("asks nothing where the row is a refund's note, or its amount cannot be read", () => {
    expect(memberCreditNoteRecord(row({ queueType: "REFUND_CREDIT_NOTE", requestPayload: { queueType: "REFUND_CREDIT_NOTE", refundAmountCents: 5_000 } }))).toBeNull();
    expect(memberCreditNoteRecord({ ...cancellation, requestPayload: { queueType: "ACCOUNT_CREDIT_NOTE" } })).toBeNull();
    expect(memberCreditNoteRecord(row({ correlationKey: "payment:pay_1:applied-credit-remainder-note:none:v1" }))).toBeNull();
  });

  it("says before anything is typed that an unanswered group invoice is never resolved", () => {
    const invoice = { ...row({ entityType: "INVOICE", localModel: "GroupBookingSettlement", localId: "settlement_1" }), direction: "OUTBOUND", manuallyResolvedAt: null, lastErrorCode: "XERO_WRITE_UNANSWERED" };
    expect(resolveCreditNotePrompt(invoice as unknown as PromptRow).resolveRefusal).toBe(GROUP_INVOICE_RESOLVE_REFUSAL);
    expect(resolveCreditNotePrompt({ ...invoice, lastErrorCode: null } as unknown as PromptRow).resolveRefusal).toBeNull();
  });
});
