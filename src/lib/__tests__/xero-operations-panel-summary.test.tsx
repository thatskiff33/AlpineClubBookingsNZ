// @vitest-environment jsdom

import { fireEvent, render, screen } from "@/lib/__tests__/support/club-time-render";
import { describe, expect, it, vi } from "vitest";
import { OperationItem } from "@/app/(admin)/admin/finance/xero/_components/operations-panel";
import { resolveDialogDescription } from "@/app/(admin)/admin/finance/xero/_components/resolve-dialog-copy";
import type { XeroOperation } from "@/app/(admin)/admin/finance/xero/_components/types";

function makeOperation(overrides: Partial<XeroOperation> = {}): XeroOperation {
  return {
    id: "op-1",
    direction: "OUTBOUND",
    entityType: "INVOICE",
    operationType: "CREATE",
    localModel: null,
    localId: null,
    localUrl: null,
    status: "SUCCEEDED",
    idempotencyKey: null,
    correlationKey: null,
    attemptCount: 1,
    replayable: false,
    lastErrorCode: null,
    lastErrorMessage: null,
    requestPayload: null,
    responsePayload: null,
    xeroObjectType: null,
    xeroObjectId: null,
    xeroObjectNumber: null,
    xeroObjectUrl: null,
    createdByMemberId: null,
    startedAt: null,
    completedAt: null,
    manuallyResolvedAt: null,
    manuallyResolvedReason: null,
    manuallyResolvedById: null,
    createdAt: "2026-07-06T00:00:00.000Z",
    updatedAt: "2026-07-06T00:00:00.000Z",
    supported: false,
    reason: null,
    awaitsRefundNoteAnswer: false,
    failureState: null,
    failureStateReason: null,
    failureRootKey: null,
    staleRunning: false,
    resolveAsksCreditNoteNumber: false,
    resolveCreditNoteAmountCents: null,
    resolveCreditNoteBacksCredit: false,
    resolveRefusal: null,
    resolveReversalInvoiceAmountCents: null,
    resolveInvoiceAsk: null,
    resolveInvoiceAmountCents: null,
    replaceReversalInvoiceAmountCents: null,
    reversalReplacedByInvoiceNumber: null,
    reversalSaidNoneMade: false,
    ...overrides,
  };
}

const noop = () => {};

function renderItem(
  operation: XeroOperation,
  { canEdit = true, onMarkFailed = noop, onResolve = noop, onRecordReplacement = noop }: { canEdit?: boolean; onMarkFailed?: () => void; onResolve?: () => void; onRecordReplacement?: () => void } = {},
) {
  return render(
    <OperationItem
      operation={operation}
      canEdit={canEdit}
      retrying={false}
      markingNonReplayable={false}
      resolving={false}
      markingFailed={false}
      onRetry={noop}
      onMarkNonReplayable={noop}
      onResolve={onResolve}
      onMarkFailed={onMarkFailed}
      onRecordReplacement={onRecordReplacement}
    />,
  );
}

describe("OperationItem summary + raw toggle", () => {
  it("offers receipt recovery actions instead of archive or resolve", () => {
    renderItem(makeOperation({ status: "PARTIAL", replayable: true, requestPayload: {
      queueType: "OWN_MONEY_OVERPAYMENT", memberCreditId: "lot", amountCents: 30000,
      receiptAccount: "MEMBER_RECEIPTS_BANK", bankAccountCode: "091", receivedOn: "2026-07-01", approvedContactId: null,
    } }));
    expect(screen.getByRole("button", { name: "Record the receipt again" })).toBeDefined();
    expect(screen.getByRole("button", { name: "Withdraw this credit" })).toBeDefined();
    expect(screen.queryByRole("button", { name: "Mark non-replayable" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Resolve (fixed in Xero)" })).toBeNull();
  });
  // #6010 (`INV-ADDPAY-069`): held back by a voided note is neither finished nor failed.
  it.each(["CANCELLED", "FAILED"] as const)("a %s card note waiting on an officer's answer says so, with the reason and no Retry", (status) => {
    renderItem(makeOperation({ status, entityType: "CREDIT_NOTE", replayable: status === "FAILED", awaitsRefundNoteAnswer: true, reason: "Not sent: the app asks an officer." }));
    expect(screen.getByText("Waiting for an officer")).toBeDefined();
    expect(screen.getByText(/Not sent: the app asks an officer\./)).toBeDefined();
    expect(screen.queryByRole("button", { name: /retry/i })).toBeNull();
  });
  // ALP-1102 (`INV-INT-054`): "resolved" alone does not say whether a reversal's invoice was made in Xero.
  it("MUTATION: a reversal resolved by hand without saying asks, one said not to have been made takes a number found since, and any other resolved row asks nothing", () => {
    const resolved = { status: "FAILED", manuallyResolvedAt: "2026-06-30T00:00:00.000Z", manuallyResolvedReason: "Done in Xero" } as const;
    const onResolve = vi.fn();
    const { unmount } = renderItem(makeOperation({ ...resolved, resolveReversalInvoiceAmountCents: 3_000 }), { onResolve });
    expect(screen.getByText("Needs an answer")).toBeDefined();
    expect(screen.getByText(/nobody has said whether its invoice was made in Xero/)).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "Say if it was made" }));
    expect(onResolve).toHaveBeenCalledTimes(1);
    unmount();

    const none = renderItem(makeOperation({ ...resolved, resolveReversalInvoiceAmountCents: 3_000, reversalSaidNoneMade: true }));
    expect(screen.queryByText("Needs an answer")).toBeNull();
    expect(screen.getByText("An officer said no invoice was made in Xero.")).toBeDefined();
    expect(screen.getByRole("button", { name: "Record its invoice" })).toBeDefined();
    none.unmount();

    renderItem(makeOperation(resolved));
    expect(screen.queryByRole("button", { name: /Say if it was made|Record its invoice/ })).toBeNull();
  });
  // ALP-1198 (`INV-INT-028`): the credit still waits for its note's number.
  it("a member credit's note resolved without its number asks for it, and only for that row", () => {
    const resolved = { status: "FAILED", entityType: "CREDIT_NOTE", manuallyResolvedAt: "2026-06-30T00:00:00.000Z" } as const;
    const onResolve = vi.fn();
    const asked = renderItem(makeOperation({ ...resolved, resolveCreditNoteBacksCredit: true }), { onResolve });
    expect(screen.getByText("Needs an answer")).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "Give its credit note number" }));
    expect(onResolve).toHaveBeenCalledTimes(1);
    asked.unmount();
    renderItem(makeOperation(resolved));
    expect(screen.queryByRole("button", { name: "Give its credit note number" })).toBeNull();
  });
  it("a view-only officer cannot answer a resolved reversal's question", () => {
    renderItem(makeOperation({ status: "FAILED", manuallyResolvedAt: "2026-06-30T00:00:00.000Z", resolveReversalInvoiceAmountCents: 3_000 }), { canEdit: false });
    expect(screen.getByRole("button", { name: "Say if it was made" })).toHaveProperty("disabled", true);
  });
  // ALP-1160 (`INV-INT-054`): made again in Xero after it was voided there.
  it.each([
    ["finished", { status: "SUCCEEDED" }],
    ["failed", { status: "FAILED" }],
    ["part-finished", { status: "PARTIAL" }],
    ["resolved", { status: "PARTIAL", manuallyResolvedAt: "2026-06-30T00:00:00.000Z" }],
  ] as const)("MUTATION: a %s reversal whose invoice was voided offers to record its replacement, and one whose invoice is live does not", (_state, row) => {
    const onResolve = vi.fn();
    const onRecordReplacement = vi.fn();
    const { unmount } = renderItem(makeOperation({ ...row, replaceReversalInvoiceAmountCents: 3_000 }), { onResolve, onRecordReplacement });
    expect(screen.getByText(/Its invoice was voided or deleted in Xero/)).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "Record its replacement" }));
    expect(onRecordReplacement).toHaveBeenCalledTimes(1);
    expect(onResolve).not.toHaveBeenCalled();
    // An unresolved one can still be resolved with no replacement.
    expect(screen.queryAllByRole("button", { name: "Resolve (fixed in Xero)" })).toHaveLength(["failed", "part-finished"].includes(_state) ? 1 : 0);
    unmount();

    renderItem(makeOperation(row));
    expect(screen.queryByRole("button", { name: "Record its replacement" })).toBeNull();
  });
  it("a view-only officer sees the replacement button disabled", () => {
    renderItem(makeOperation({ status: "SUCCEEDED", replaceReversalInvoiceAmountCents: 3_000 }), { canEdit: false });
    expect(screen.getByRole("button", { name: "Record its replacement" })).toHaveProperty("disabled", true);
  });
  it.each(["SUCCEEDED", "PARTIAL"] as const)("MUTATION: a %s reversal whose voided invoice was replaced names the live one beside it", (status) => {
    const made = { status, xeroObjectId: "inv-1", xeroObjectNumber: "INV-1" };
    const { unmount } = renderItem(makeOperation({ ...made, reversalReplacedByInvoiceNumber: "INV-2" }));
    expect(screen.getByText("Replaced by INV-2")).toBeDefined();
    expect(screen.getByText(/INV-1/)).toBeDefined();
    unmount();
    renderItem(makeOperation(made));
    expect(screen.queryByText(/Replaced by/)).toBeNull();
  });
  it("shows the plain-English summary by default and reveals raw JSON on toggle", () => {
    renderItem(
      makeOperation({
        requestPayload: { queueType: "BOOKING_INVOICE", bookingId: "booking-1" },
      }),
    );

    // Summary is the default view.
    expect(screen.getByText("Queued: create booking invoice")).toBeDefined();
    // Raw JSON is hidden until toggled.
    expect(screen.queryByText("Request")).toBeNull();
    expect(screen.queryByText("Response")).toBeNull();

    fireEvent.click(screen.getByText("Show raw JSON"));

    // Raw request/response blocks are now visible.
    expect(screen.getByText("Request")).toBeDefined();
    expect(screen.getByText("Response")).toBeDefined();
    expect(screen.getByText("Hide raw JSON")).toBeDefined();
  });

  it("keeps the raw-only details view for unmapped operations", () => {
    renderItem(
      makeOperation({
        entityType: "PAYMENT",
        requestPayload: { anything: "unmapped" },
      }),
    );

    expect(screen.getByText("View request / response payloads")).toBeDefined();
    expect(screen.queryByText("Show raw JSON")).toBeNull();
    expect(screen.queryByText("Queued: create booking invoice")).toBeNull();
  });
});

describe("OperationItem failure explanation (#4278)", () => {
  const overAllocation =
    "Credit Note cannot be allocated as the allocation amount is greater than the amount remaining on the Credit Note";

  it("explains a failed row in plain English, with the stored text behind a disclosure", () => {
    const { container } = renderItem(
      makeOperation({ status: "FAILED", entityType: "ALLOCATION", lastErrorCode: "400", lastErrorMessage: overAllocation }),
    );

    expect(screen.getByText(/less credit left than the app expected/)).toBeDefined();
    expect(screen.getByText("What to do:")).toBeDefined();
    expect(container.querySelector("[data-xero-failure-kind='CREDIT_TOO_LOW']")).not.toBeNull();

    const details = container.querySelector("details");
    expect(details?.open).toBe(false);
    expect(details?.textContent).toContain("Show technical details");
    expect(details?.textContent).toContain("allocation amount is greater than the amount remaining");
  });

  it.each([
    ["an extra invoice for a booking change", { localModel: "BookingModification", localId: "mod_1" }, /mark every failed operation for this booking change resolved/, /press Retry in background/],
    ["a booking's own invoice", { localModel: "Payment", localId: "pay_1" }, /press Retry in background/, /mark every failed operation/],
  ])("ALP-1125: %s the app lost track of gets its own next step", (_label, anchor, shown, absent) => {
    renderItem(makeOperation({ ...anchor, status: "FAILED", replayable: true, lastErrorCode: "ORPHANED_STALE_RUNNING", lastErrorMessage: "Stuck running." }));
    expect(screen.getByText(shown)).toBeDefined();
    expect(screen.queryByText(absent)).toBeNull();
  });

  it.each([
    ["holds a send Xero never answered", { createSending: { claimStartedAt: "2026-06-30T23:59:00.000Z", sentAt: "2026-06-30T23:59:00.000Z", firstSentAt: "2026-06-30T23:59:00.000Z", keyFirstUsedAt: null, earlierSendUnanswered: false, key: "k", cents: 9000, billedChangeIds: ["mod_1"] } }, 1],
    ["is a Retry of one that does", { supplementaryRetry: { sourceId: "op_0", cents: 9000, billedChangeIds: ["mod_1"], repeatsUnansweredSend: true } }, 1],
    ["holds none", { invoices: [{}] }, 0],
  ])("MUTATION ALP-1154: an extra invoice Xero refused, whose row %s, says the earlier one may be in Xero", (_label, requestPayload, times) => {
    renderItem(makeOperation({ localModel: "BookingModification", localId: "mod_1", status: "FAILED", lastErrorCode: "400", lastErrorMessage: "Contact name is required", requestPayload }));
    expect(screen.queryAllByText(/Xero never answered an earlier try of this invoice.*mark every failed operation for this booking change resolved/)).toHaveLength(times);
  });

  it.each([
    ["is a Retry of one it never answered", { supplementaryRetry: { sourceId: "op_0", cents: 9000, billedChangeIds: ["mod_1"], repeatsUnansweredSend: true } }, /raise by hand only what is missing/, /Retry is safe/],
    ["sent nothing", { supplementaryRetry: { sourceId: "op_0", cents: 9000, billedChangeIds: ["mod_1"], repeatsUnansweredSend: false } }, /Retry is safe\. Press Retry in background/, /Raise by hand/],
  ])("MUTATION ALP-1154: an extra invoice whose connection never opened, on a row that %s, says what may be done", (_label, requestPayload, shown, absent) => {
    renderItem(makeOperation({ localModel: "BookingModification", localId: "mod_1", status: "FAILED", lastErrorCode: null, lastErrorMessage: JSON.stringify({ response: { statusCode: 0, body: "connect ECONNREFUSED 203.0.113.7:443" }, body: {} }), requestPayload }));
    expect(screen.getByText("The app could not connect to Xero.")).toBeTruthy();
    expect(screen.getByText(shown)).toBeTruthy();
    expect(screen.queryByText(absent)).toBeNull();
  });

  it("MUTATION ALP-1154: an extra invoice that reached Xero, its payment still to record, is said to be there though its row holds the send", () => {
    renderItem(makeOperation({ localModel: "BookingModification", localId: "mod_1", status: "PARTIAL", xeroObjectId: "inv_1", lastErrorCode: null, lastErrorMessage: "socket hang up", requestPayload: { createSending: { claimStartedAt: "2026-06-30T23:59:00.000Z", sentAt: "2026-06-30T23:59:00.000Z", firstSentAt: "2026-06-30T23:59:00.000Z", keyFirstUsedAt: null, earlierSendUnanswered: false, key: "k", cents: 9000, billedChangeIds: ["mod_1"] } } }));
    expect(screen.getByText(/This invoice is already in Xero\..*recording its payment/)).toBeDefined();
    expect(screen.queryByText(/never answered|Raise by hand/)).toBeNull();
  });

  it("still shows something useful when the stored detail is hidden", () => {
    const { container } = renderItem(
      makeOperation({ status: "FAILED", lastErrorCode: "400", lastErrorMessage: "[REDACTED]" }),
    );
    expect(container.querySelector("[data-xero-failure-kind='DETAIL_HIDDEN']")).not.toBeNull();
  });
});

describe("OperationItem credit-used-outside-the-app chip (#4220)", () => {
  const spent = { status: "FAILED" as const, entityType: "ALLOCATION", lastErrorCode: "CREDIT_NOTE_SPENT_OUTSIDE_APP", lastErrorMessage: "spent in Xero" };

  it("names an Active failure the converge left open and says where the amount is chased", () => {
    renderItem(makeOperation({ ...spent, failureState: "ACTIVE" }));
    expect(screen.getByText("Credit used outside the app")).toBeDefined();
    expect(screen.getByText(/chased from Xero/)).toBeDefined();
  });

  it("is absent for another error code, a repaired row and a resolved row", () => {
    const cases = [
      makeOperation({ ...spent, lastErrorCode: "400", failureState: "ACTIVE" }),
      makeOperation({ ...spent, failureState: "REPAIRED" }),
      makeOperation({ ...spent, failureState: "ACTIVE", manuallyResolvedAt: "2026-06-30T00:00:00.000Z" }),
    ];
    for (const operation of cases) {
      const { unmount } = renderItem(operation);
      expect(screen.queryByText("Credit used outside the app")).toBeNull();
      expect(screen.queryByText(/chased from Xero/)).toBeNull();
      unmount();
    }
  });
});

describe("OperationItem for a card note a voided note holds back (#6010)", () => {
  const reason = "Not sent: a refund credit note on this payment was voided or retired, and the app asks an officer before making another.";

  it("reads as waiting for an officer, not as failed or finished, and offers no Retry", () => {
    for (const operation of [
      makeOperation({ status: "FAILED", entityType: "CREDIT_NOTE", replayable: true, failureState: "ACTIVE", awaitsRefundNoteAnswer: true, reason }),
      makeOperation({ status: "CANCELLED", entityType: "CREDIT_NOTE", awaitsRefundNoteAnswer: true, reason }),
    ]) {
      const { unmount } = renderItem(operation);
      expect(screen.getByText("Waiting for an officer")).toBeDefined();
      expect(screen.getByText(reason)).toBeDefined();
      expect(screen.queryByText("Active")).toBeNull();
      expect(screen.queryByRole("button", { name: /retry/i })).toBeNull();
      unmount();
    }
  });

  it.each([["REPAIRED", "Repaired"], ["SUPERSEDED", "Superseded"]] as const)("a %s row keeps its own chip, and still offers no Retry", (failureState, label) => {
    // As `readHeldCardNoteRows` hands it over: held, but waiting for nobody.
    renderItem(makeOperation({ status: "FAILED", entityType: "CREDIT_NOTE", failureState, supported: false, awaitsRefundNoteAnswer: false, reason }));
    expect(screen.getByText(label)).toBeDefined();
    expect(screen.queryByText("Waiting for an officer")).toBeNull();
    expect(screen.queryByRole("button", { name: /retry/i })).toBeNull();
  });

  it("is not said of any other failed or cancelled row", () => {
    for (const status of ["FAILED", "CANCELLED"]) {
      const { unmount } = renderItem(makeOperation({ status, entityType: "CREDIT_NOTE" }));
      expect(screen.queryByText("Waiting for an officer")).toBeNull();
      unmount();
    }
  });
});

describe("OperationItem Mark failed (#3462)", () => {
  it("offers Mark failed on a stale running operation and calls it", () => {
    const onMarkFailed = vi.fn();
    renderItem(
      makeOperation({ status: "RUNNING", staleRunning: true }),
      { onMarkFailed },
    );
    fireEvent.click(screen.getByRole("button", { name: "Mark failed" }));
    expect(onMarkFailed).toHaveBeenCalledTimes(1);
  });

  it("offers nothing on a running operation that is not stale", () => {
    renderItem(makeOperation({ status: "RUNNING", staleRunning: false }));
    expect(screen.queryByRole("button", { name: "Mark failed" })).toBeNull();
  });

  it("keeps the button inert for a view-only finance admin", () => {
    const onMarkFailed = vi.fn();
    renderItem(
      makeOperation({ status: "RUNNING", staleRunning: true }),
      { canEdit: false, onMarkFailed },
    );
    fireEvent.click(screen.getByRole("button", { name: "Mark failed" }));
    expect(onMarkFailed).not.toHaveBeenCalled();
  });

  it("MUTATION: shows the operation's whole id, which a refused retry of another one names (ALP-1119)", () => {
    const id = "cmwholeoperationidnevershortened";
    renderItem(makeOperation({ id }));
    expect(screen.getByText(`Operation: ${id}`)).toBeDefined();
  });
});

describe("the resolve dialog's text (#4250, owner decision 21 Oct 2026)", () => {
  it("tells an officer resolving a credit note not to replace a voided card refund note by hand", () => {
    expect(resolveDialogDescription("CREDIT_NOTE")).toContain(
      "If you later void a card refund's credit note in Xero, the app does not make another by itself: the refund goes on Stuck States for an officer to answer.",
    );
  });

  it("says nothing about credit notes when resolving anything else", () => {
    expect(resolveDialogDescription("INVOICE")).toBe("How was this resolved in Xero? This drops it off the active failure list.");
  });
});

/** ALP-1179: the $90.00 asked for again so that a $30.00 share could be billed. */
describe("a repeat that ended with a settled share waiting on it", () => {
  const repeat = (over: Partial<XeroOperation> = {}, waitingShare: unknown = { reviewTaskId: "task-30", cents: 3000 }) =>
    makeOperation({ localModel: "BookingModification", localId: "mod-1", requestPayload: { supplementaryRetry: { sourceId: "op-0", cents: 9000, billedChangeIds: ["mod-1"], repeatsUnansweredSend: true, waitingShare } }, ...over });

  it.each([
    ["stuck, beside Mark failed", { status: "RUNNING", staleRunning: true }],
    ["marked failed", { status: "FAILED", lastErrorCode: "ORPHANED_STALE_RUNNING", lastErrorMessage: "stuck" }],
    ["with its payment still to record", { status: "PARTIAL" }],
  ])("MUTATION: names the $30.00 where it is %s", (_which, over) => {
    renderItem(repeat(over));
    expect(screen.getByText(/settled share of \$30\.00/).textContent).toContain("booking's history");
  });

  it.each([
    ["it is still on its way", { status: "RUNNING" }, undefined],
    ["it finished", { status: "SUCCEEDED" }, undefined],
    ["an officer resolved it", { status: "FAILED", manuallyResolvedAt: "2026-07-06T00:00:00.000Z" }, undefined],
    ["no share waited on it", { status: "FAILED" }, null],
  ])("says nothing where %s", (_which, over, share) => {
    renderItem(repeat(over, share));
    expect(screen.queryByText(/settled share of/)).toBeNull();
  });
});
