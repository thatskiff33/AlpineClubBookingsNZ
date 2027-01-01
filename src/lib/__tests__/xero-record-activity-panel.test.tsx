// @vitest-environment jsdom

import { render, screen } from "@/lib/__tests__/support/club-time-render";
import { describe, expect, it, vi } from "vitest";

// #1940: the panel reads the session permission matrix for view-only gating of
// its retry/replay controls; provide an edit-level admin session so the render
// case is unchanged.
vi.mock("next-auth/react", () => ({
  useSession: () => ({
    data: {
      user: {
        id: "admin-1",
        adminPermissionMatrix: {
          overview: "edit",
          bookings: "edit",
          membership: "edit",
          finance: "edit",
          lodge: "edit",
          content: "edit",
          support: "edit",
        },
      },
    },
  }),
}));

import { XeroRecordActivityPanel } from "@/components/admin/xero-record-activity-panel";
import type { XeroRecordActivityData } from "@/lib/xero-record-types";

function makeActivityData(): XeroRecordActivityData {
  return {
    rootRecord: {
      localModel: "Payment",
      localId: "pay_1",
      label: "Payment $50.00",
      relation: "Payment",
      url: "/admin/xero/records/Payment/pay_1",
    },
    scopeRecords: [],
    relatedRecords: [],
    summary: {
      totalOperations: 5,
      failedOperations: 1,
      pendingOperations: 1,
      partialOperations: 2,
      activeLinks: 1,
    },
    operations: [],
    links: [],
    inboundEvents: [],
    backLink: null,
  };
}

const failedOperation: XeroRecordActivityData["operations"][number] = {
  id: "op-1",
  direction: "OUTBOUND",
  entityType: "INVOICE",
  operationType: "CREATE",
  localModel: "Payment",
  localId: "pay_1",
  localUrl: null,
  localLabel: null,
  status: "FAILED",
  idempotencyKey: null,
  correlationKey: null,
  attemptCount: 1,
  replayable: false,
  lastErrorCode: "429",
  lastErrorMessage: "Xero daily API limit reached. Retry after 4140 seconds.",
  requestPayload: null,
  responsePayload: null,
  xeroObjectType: null,
  xeroObjectId: null,
  xeroObjectNumber: null,
  xeroObjectUrl: null,
  createdByMemberId: null,
  startedAt: null,
  completedAt: null,
  createdAt: "2026-07-06T00:00:00.000Z",
  updatedAt: "2026-07-06T00:00:00.000Z",
  supported: false,
  reason: null,
  awaitsRefundNoteAnswer: false,
  staleRunning: false,
  manuallyResolvedAt: null,
};

describe("XeroRecordActivityPanel", () => {
  it("renders partial operation summary counts", () => {
    render(
      <XeroRecordActivityPanel
        localModel="Payment"
        localId="pay_1"
        initialData={makeActivityData()}
      />
    );

    expect(screen.getByText("Partial")).toBeTruthy();
    expect(screen.getByText("2")).toBeTruthy();
  });

  it("explains a failed operation in plain English, with the stored text behind a disclosure (#4278)", () => {
    const data = makeActivityData();
    data.operations = [failedOperation];

    const { container } = render(
      <XeroRecordActivityPanel localModel="Payment" localId="pay_1" initialData={data} />,
    );

    expect(screen.getByText(/limiting how many requests the club can make today/)).toBeTruthy();
    expect(screen.getByText(/about 69 minutes/)).toBeTruthy();
    expect(container.querySelector("[data-xero-failure-kind='DAILY_LIMIT']")).not.toBeNull();
    expect(container.querySelector("details")?.textContent).toContain("Retry after 4140 seconds");
  });

  // #6010 (`INV-ADDPAY-069`): a card note held back by a voided note reads as waiting, with the reason.
  it.each([[true, 1], [false, 0]])("a cancelled card note that waits for an officer (%s) says so", (awaitsRefundNoteAnswer, labels) => {
    const data = makeActivityData();
    data.operations = [{ ...failedOperation, id: "op-held", entityType: "CREDIT_NOTE", status: "CANCELLED", lastErrorCode: null, lastErrorMessage: null, reason: "Not sent: the app asks an officer.", awaitsRefundNoteAnswer }];

    render(<XeroRecordActivityPanel localModel="Payment" localId="pay_1" initialData={data} />);

    expect(screen.queryAllByText("Waiting for an officer")).toHaveLength(labels);
    expect(screen.queryAllByText(/Not sent: the app asks an officer\./)).toHaveLength(labels);
  });

  it.each([
    ["an extra invoice for a booking change", { localModel: "BookingModification", localId: "mod_1" }, /mark every failed operation for this booking change resolved/, /press Retry in background/],
    ["a booking's own invoice", { localModel: "Payment", localId: "pay_1" }, /press Retry in background/, /mark every failed operation/],
  ])("ALP-1125: %s the app lost track of gets its own next step", (_label, anchor, shown, absent) => {
    const data = makeActivityData();
    data.operations = [{ ...failedOperation, ...anchor, replayable: true, lastErrorCode: "ORPHANED_STALE_RUNNING", lastErrorMessage: "Stuck running." }];

    render(<XeroRecordActivityPanel localModel="Payment" localId="pay_1" initialData={data} />);

    expect(screen.getByText(shown)).toBeTruthy();
    expect(screen.queryByText(absent)).toBeNull();
  });

  it.each([
    ["holds a send Xero never answered", { createSending: { claimStartedAt: "2026-06-30T23:59:00.000Z", sentAt: "2026-06-30T23:59:00.000Z", firstSentAt: "2026-06-30T23:59:00.000Z", keyFirstUsedAt: null, earlierSendUnanswered: false, key: "k", cents: 9000, billedChangeIds: ["mod_1"] } }, 1],
    ["is a Retry of one that does", { supplementaryRetry: { sourceId: "op_0", cents: 9000, billedChangeIds: ["mod_1"], repeatsUnansweredSend: true } }, 1],
    ["holds none", { invoices: [{}] }, 0],
  ])("MUTATION ALP-1154: an extra invoice Xero refused, whose row %s, says the earlier one may be in Xero", (_label, requestPayload, times) => {
    const data = makeActivityData();
    data.operations = [{ ...failedOperation, localModel: "BookingModification", localId: "mod_1", lastErrorCode: "400", lastErrorMessage: "Contact name is required", requestPayload }];

    render(<XeroRecordActivityPanel localModel="Payment" localId="pay_1" initialData={data} />);

    expect(screen.queryAllByText(/Xero never answered an earlier try of this invoice.*mark every failed operation for this booking change resolved/)).toHaveLength(times);
  });

  it.each([
    ["is a Retry of one it never answered", { supplementaryRetry: { sourceId: "op_0", cents: 9000, billedChangeIds: ["mod_1"], repeatsUnansweredSend: true } }, /raise by hand only what is missing/, /Retry is safe/],
    ["sent nothing", { supplementaryRetry: { sourceId: "op_0", cents: 9000, billedChangeIds: ["mod_1"], repeatsUnansweredSend: false } }, /Retry is safe\. Press Retry in background/, /Raise by hand/],
  ])("MUTATION ALP-1154: an extra invoice whose connection never opened, on a row that %s, says what may be done", (_label, requestPayload, shown, absent) => {
    const data = makeActivityData();
    data.operations = [{ ...failedOperation, localModel: "BookingModification", localId: "mod_1", lastErrorCode: null, lastErrorMessage: JSON.stringify({ response: { statusCode: 0, body: "connect ECONNREFUSED 203.0.113.7:443" }, body: {} }), requestPayload }];

    render(<XeroRecordActivityPanel localModel="Payment" localId="pay_1" initialData={data} />);

    expect(screen.getByText("The app could not connect to Xero.")).toBeTruthy();
    expect(screen.getByText(shown)).toBeTruthy();
    expect(screen.queryByText(absent)).toBeNull();
  });

  it("MUTATION ALP-1154: an extra invoice that reached Xero, its payment still to record, is said to be there though its row holds the send", () => {
    const data = makeActivityData();
    data.operations = [{ ...failedOperation, localModel: "BookingModification", localId: "mod_1", status: "PARTIAL", xeroObjectId: "inv_1", lastErrorCode: null, lastErrorMessage: "socket hang up", requestPayload: { createSending: { claimStartedAt: "2026-06-30T23:59:00.000Z", sentAt: "2026-06-30T23:59:00.000Z", firstSentAt: "2026-06-30T23:59:00.000Z", keyFirstUsedAt: null, earlierSendUnanswered: false, key: "k", cents: 9000, billedChangeIds: ["mod_1"] } } }];

    render(<XeroRecordActivityPanel localModel="Payment" localId="pay_1" initialData={data} />);

    expect(screen.getByText(/This invoice is already in Xero\..*recording its payment/)).toBeTruthy();
    expect(screen.queryByText(/never answered|Raise by hand/)).toBeNull();
  });

  it.each([
    ["PARTIAL", /This invoice is already in Xero\. What did not finish is a later step/],
    ["FAILED", /Check Xero for the invoice first/],
  ])("MUTATION ALP-1198: a %s booking invoice Xero did not answer in time says what to look for there", (status, shown) => {
    const data = makeActivityData();
    data.operations = [{ ...failedOperation, status, replayable: true, lastErrorCode: "XERO_WRITE_UNANSWERED", lastErrorMessage: "The request to Xero timed out: no answer within 60 seconds, so it was ended." }];

    render(<XeroRecordActivityPanel localModel="Payment" localId="pay_1" initialData={data} />);

    expect(screen.getByText(shown)).toBeTruthy();
  });

  it.each([
    ["failed", { status: "FAILED", staleRunning: false }, 1],
    ["stuck", { status: "RUNNING", staleRunning: true }, 1],
    ["resolved", { status: "FAILED", staleRunning: false, manuallyResolvedAt: "2026-07-06T01:00:00.000Z" }, 0],
    ["going", { status: "RUNNING", staleRunning: false }, 0],
  ])("MUTATION: a repeat that is %s names the settled share that waited on it, unless it is still going or was resolved (ALP-1179)", (_label, state, shown) => {
    const data = makeActivityData();
    data.operations = [{ ...failedOperation, ...state, localModel: "BookingModification", localId: "mod_1", requestPayload: { supplementaryRetry: { sourceId: "op_0", cents: 9000, billedChangeIds: ["mod_1"], repeatsUnansweredSend: true, waitingShare: { reviewTaskId: "task-30", cents: 3000 } } } }];

    render(<XeroRecordActivityPanel localModel="Payment" localId="pay_1" initialData={data} />);

    expect(screen.queryAllByText(/settled share of \$30\.00/)).toHaveLength(shown);
  });
});
