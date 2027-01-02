/**
 * ALP-1430 (`INV-PAY-198`, `INV-MOD-017`): a credit note the app made itself, out
 * of credit that had no Xero note, synced back from Xero, on a real PostgreSQL.
 *
 *  1. One or two such credits pay for a booking through one note. The note
 *     unchanged, cut, removed or raised in Xero gives or takes the right cents,
 *     once, however often it is synced, and shares them over the credits.
 *  2. A rise the credit or the member's balance cannot cover changes nothing.
 *  3. The app's own price cut and cancel work before and after such a sync.
 *  4. A cancelled booking's credit stays, and officers are told once.
 *  5. A sync that failed on this before the fix puts it right when it is replayed.
 *  6. One note on two invoices of one payment counts both.
 *
 * After every case the booking's ledger and the member-money journal agree with the
 * member's balance.
 *
 * REAL: the invoice and allocation workers, the inbound sync, its stored events,
 * the give-back and the cancel. FAKED: Xero (`XeroFake`) and the officers' alert
 * email. Ordinary Vitest runs skip the file. It owns its `race-1430-` rows.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CLUB_FORMAT_TEST } from "@/lib/__tests__/support/club-format-fixture";
import { MEMBER_MONEY_TEST_TAX_ANCHOR, memberMoneyTestContext } from "./support/member-money-fixtures";
import { unansweredCreatesHarness } from "./support/unanswered-creates-harness";

/** The officers' Xero alert email. */
const syncAlert = vi.hoisted(() => vi.fn());
vi.mock("@/lib/email", async (actual) => ({ ...((await actual()) as object), sendAdminXeroSyncErrorAlert: syncAlert }));
vi.mock("@/lib/auth", async () => (await import("./support/race-session-double")).raceAuthDouble());
vi.mock("@/lib/schedule-after-response", async () => (await import("./support/after-response-double")).afterResponseDouble());
vi.mock("@/lib/xero-invoice-email", async (actual) => ({
  ...((await actual()) as object),
  resolveXeroInvoiceEmailPolicy: async () => ({ kind: "allow", clearance: {} }),
  sendXeroInvoiceEmail: async () => ({ body: {} }),
}));

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
let h: ReturnType<typeof unansweredCreatesHarness>;

(RUN ? describe : describe.skip)("a credit note the app made from a member's credit, synced from Xero - real PostgreSQL (ALP-1430)", { timeout: 90_000 }, () => {
  h = unansweredCreatesHarness("race-1430", process.env.CONCURRENCY_RACE_DATABASE_URL ?? "");
  const journal = memberMoneyTestContext();

  beforeEach(() => {
    syncAlert.mockReset();
    syncAlert.mockResolvedValue({ deliveryAllowed: true, recipients: 1, sent: 1, queuedForRetry: 0, notDelivered: 0, failedBeforeLogged: 0 });
  });

  /** The credit rows the journal has left for the later back-post, by reason. Only a case that expects one sets it. */
  let leftForBackPost: string[] = [];
  afterEach(async () => {
    const expected = leftForBackPost;
    leftForBackPost = [];
    try {
      // Before the harness removes the rows: whatever the case did, the books agree.
      await booksAgree(expected);
    } finally {
      await h.prisma.alertCooldown.deleteMany({ where: { OR: [{ key: { contains: h.BOOKING } }, { key: "xero-sync-error" }] } });
      await h.prisma.xeroInboundEvent.deleteMany({ where: { correlationKey: { startsWith: "race-1430" } } });
      await h.prisma.processedWebhookEvent.deleteMany({ where: { eventId: { startsWith: "race-1430" } } });
      await h.prisma.cancellationPolicy.deleteMany({ where: { lodgeId: h.LODGE } });
    }
  });

  const balance = async () => (await h.prisma.memberCredit.aggregate({ where: { memberId: h.MEMBER }, _sum: { amountCents: true } }))._sum.amountCents ?? 0;
  const applied = async (bookingId = h.BOOKING) => (await h.prisma.payment.findUniqueOrThrow({ where: { bookingId } })).creditAppliedCents;
  const linkedInvoice = async (bookingId = h.BOOKING) => (await h.prisma.payment.findUniqueOrThrow({ where: { bookingId } })).xeroInvoiceId!;
  const due = (invoiceId: string) => h.fake.snapshot().invoices.find((invoice) => invoice.invoiceID === invoiceId)!.amountDueCents;
  const allocationsOf = (invoiceId: string) => h.fake.snapshot().allocations.filter((allocation) => allocation.invoiceID === invoiceId);
  /** The booking's slices of a note, oldest first. */
  const slicesOf = async (note: string, bookingId = h.BOOKING) =>
    (await h.prisma.memberCreditNoteAllocation.findMany({ where: { xeroCreditNoteId: note, appliedToBookingId: bookingId }, orderBy: [{ memberCredit: { createdAt: "asc" } }] })).map((slice) => slice.amountCents);
  /** What the app holds as proof that Xero has the allocation: where it hangs, and for how much. */
  const provenance = async (note: string) =>
    (await h.prisma.xeroObjectLink.findMany({ where: { xeroObjectType: "ALLOCATION", role: { in: ["APPLIED_CREDIT_ALLOCATION", "APPLIED_CREDIT_REMAINDER_ALLOCATION"] }, active: true, metadata: { path: ["creditNoteId"], equals: note } }, orderBy: { createdAt: "asc" } }))
      .map((link) => `${link.localModel} ${(link.metadata as { rowTargetCents?: number; amountCents: number }).rowTargetCents ?? (link.metadata as { amountCents: number }).amountCents}`);
  const creditRows = () => h.prisma.memberCredit.count({ where: { memberId: h.MEMBER } });
  const refusals = () => h.prisma.auditLog.count({ where: { action: "xero.allocation.restored-booking-change-refused", entityId: h.BOOKING } });

  /** The booking's ledger, and the journal, hold what the member's credit rows hold, but for rows the journal is known to have left for later. */
  async function booksAgree(waiting: string[]) {
    const { listUnjournaledCreditRows, readCreditBalanceCensus } = await import("@/lib/member-money");
    const { withReadOnlySnapshot } = await import("@/lib/read-only-snapshot");
    const census = await withReadOnlySnapshot(h.prisma, async (tx) => readCreditBalanceCensus(tx, await listUnjournaledCreditRows(tx)));
    expect(census.differences.filter((difference) => difference.memberId === h.MEMBER)).toEqual([]);
    expect(census.waiting.filter((row) => row.memberId === h.MEMBER).map((row) => row.reason)).toEqual(waiting);
    for (const { id } of await h.prisma.booking.findMany({ where: { memberId: h.MEMBER }, select: { id: true } })) {
      const lines = await h.prisma.bookingLedgerLine.aggregate({ where: { bookingId: id, kind: { in: ["CREDIT_APPLIED"] } }, _sum: { amountCents: true } });
      const rows = await h.prisma.memberCredit.aggregate({ where: { appliedToBookingId: id, type: "BOOKING_APPLIED" }, _sum: { amountCents: true } });
      expect({ id, applied: lines._sum.amountCents ?? 0 }).toEqual({ id, applied: 0 - (rows._sum.amountCents ?? 0) });
    }
  }

  /** The booking's stay charge in both ledgers, so the journal takes the credit applied to it. */
  async function chargeStay(bookingId: string, cents: number) {
    const { planBookingChargeEvent } = await import("@/lib/member-money/internal/booking-charges");
    const { postMemberMoneyEvent } = await import("@/lib/member-money");
    const line = { id: `${bookingId}-line`, bookingId, lodgeId: h.LODGE, side: "CHARGE" as const, kind: "CHANGE_FEE" as const, quantity: 1, unitCents: cents, amountCents: cents, postingKey: `${bookingId}-charge` };
    await h.prisma.bookingLedgerLine.create({ data: { ...line, sign: 1, guestNames: [], anchorKind: "CONFIRMATION", anchorId: bookingId, narration: "Stay" } });
    const plan = planBookingChargeEvent({
      bookingId, lodgeId: h.LODGE, event: { kind: "confirmation" }, debtor: { kind: "MEMBER", memberId: h.MEMBER },
      lines: [{ ...line, reversesLineId: null, reversedPostingKey: null, bookingGuestId: null, night: null }],
      liveComponents: [], taxAnchorDate: MEMBER_MONEY_TEST_TAX_ANCHOR,
    });
    await h.prisma.$transaction((tx) => postMemberMoneyEvent(tx, journal, plan!));
  }

  /** The member is given these credits, a minute apart. One with `noted` has a Xero note of its own. */
  async function giveCredits(credits: ReadonlyArray<number | { noted: number }>) {
    const contact = h.fake.createContact("race-1430-credit", "Una Swered").contactID;
    await h.prisma.member.update({ where: { id: h.MEMBER }, data: { xeroContactId: contact } });
    const { createCancellationCredit, lockMemberCreditLedger } = await import("@/lib/member-credit");
    for (const [index, credit] of credits.entries()) {
      const earlier = `${h.BOOKING}-earlier-${index}`;
      const cents = typeof credit === "number" ? credit : credit.noted;
      const note = typeof credit === "number" ? undefined : h.fake.createCreditNote(`race-1430-lot-${index}`, contact, cents).creditNoteID;
      await h.bookingOfTwoNights(earlier, cents, { status: "CANCELLED" });
      await chargeStay(earlier, cents);
      await h.prisma.payment.create({ data: { bookingId: earlier, amountCents: cents, source: "STRIPE", status: "REFUNDED" } });
      await h.prisma.$transaction(async (tx) => {
        await lockMemberCreditLedger(h.MEMBER, tx);
        await createCancellationCredit(tx, h.MEMBER, cents, earlier, note, journal);
      });
      h.later(1);
    }
  }

  async function applyCredit(bookingId: string, cents: number) {
    const { applyCreditToBooking } = await import("@/lib/member-credit");
    await h.prisma.$transaction((tx) => applyCreditToBooking(h.MEMBER, cents, bookingId, tx, CLUB_FORMAT_TEST, { journal }));
  }

  /** A 200 dollar bank transfer booking, `cents` of it paid with credit: invoiced, and the credit allocated by the app's own worker. */
  async function paidWithCredit(credits: ReadonlyArray<number | { noted: number }>, cents = 8_000, refundPercentage = 0) {
    await h.prisma.cancellationPolicy.create({ data: { lodgeId: h.LODGE, daysBeforeStay: 0, refundPercentage, creditRefundPercentage: refundPercentage } });
    await giveCredits(credits);
    await h.internetBankingBooking(20_000);
    await chargeStay(h.BOOKING, 20_000);
    await applyCredit(h.BOOKING, cents);
    await h.prisma.payment.update({ where: { id: h.PAYMENT }, data: { amountCents: 20_000 - cents, creditAppliedCents: cents } });
    return invoicedAndAllocated(h.BOOKING);
  }
  async function invoicedAndAllocated(bookingId: string) {
    await h.outbox.enqueueXeroBookingInvoiceOperation(bookingId, { invoiceEmailDelivery: null });
    await h.runWorkers();
    await h.outbox.enqueueXeroAppliedCreditAllocationOperation(bookingId);
    await h.runWorkers();
    const invoice = await linkedInvoice(bookingId);
    // The note the app made: the last one, where the booking also used a note of the member's own.
    const note = allocationsOf(invoice).at(-1)!.creditNoteID;
    syncAlert.mockClear();
    return { invoice, note };
  }

  /** An officer changes the allocation in Xero to `cents`. Xero has no edit, so it is removed and made again. */
  function reallocate(note: string, invoiceId: string, cents: number) {
    for (const allocation of allocationsOf(invoiceId).filter((one) => one.creditNoteID === note)) h.fake.removeAllocation(allocation.allocationID);
    if (cents > 0) h.fake.allocate(`race-1430-again-${note}-${invoiceId}-${cents}-${Date.now()}`, note, invoiceId, cents);
  }
  async function sync(note: string) {
    const { reconcileXeroCreditNote } = await import("@/lib/xero-inbound/credit-note");
    h.later(1);
    await reconcileXeroCreditNote(note);
  }
  /** Synced twice: the second finds nothing to do. */
  async function syncTwice(note: string) {
    await sync(note);
    const after = { balance: await balance(), rows: await creditRows(), provenance: await provenance(note) };
    await sync(note);
    expect({ balance: await balance(), rows: await creditRows(), provenance: await provenance(note) }).toEqual(after);
  }
  /** The shared transport has no removal of an allocation, which only the app's own give-back asks for. */
  async function xeroRemovesAllocations() {
    const { setXeroClientForTests } = await import("@/lib/xero-test-client-override");
    const { xero, tenantId } = h.xero.session;
    const deleteCreditNoteAllocations = async (_tenant: string, _note: string, allocationId: string) => { h.fake.removeAllocation(allocationId); return { body: {} }; };
    const accountingApi = new Proxy(xero.accountingApi, { get: (api, name, receiver): unknown => (name === "deleteCreditNoteAllocations" ? deleteCreditNoteAllocations : Reflect.get(api, name, receiver)) });
    setXeroClientForTests({ xero: new Proxy(xero, { get: (client, name, receiver): unknown => (name === "accountingApi" ? accountingApi : Reflect.get(client, name, receiver)) }), tenantId });
  }
  async function priceCut(cents: number) {
    const { giveBackAppliedCredit } = await import("@/lib/member-credit");
    await h.prisma.$transaction(async (tx) => {
      await giveBackAppliedCredit({ memberId: h.MEMBER, bookingId: h.BOOKING, giveBackCentsOf: () => cents, description: "Price cut", format: CLUB_FORMAT_TEST, journal }, tx);
      await tx.payment.update({ where: { id: h.PAYMENT }, data: { creditAppliedCents: { decrement: cents } } });
    });
    await h.runWorkers();
  }
  async function cancel() {
    const { cancelBooking } = await import("@/lib/booking-cancel");
    expect(await cancelBooking(h.BOOKING, h.OFFICER, "ADMIN", "127.0.0.1", CLUB_FORMAT_TEST, "card")).toMatchObject({ status: 200 });
    await h.runWorkers();
  }
  const failures = async () => (await h.prisma.xeroSyncOperation.findMany({ where: { ...h.ours(), status: { in: ["FAILED", "PARTIAL"] } }, select: { lastErrorMessage: true } })).map((row) => row.lastErrorMessage);

  const CREDITS = [
    { name: "one 80 dollar credit", credits: [8_000], full: [8_000], cut60: [6_000], cut40: [4_000] },
    { name: "a 50 and then a 30 dollar credit", credits: [5_000, 3_000], full: [5_000, 3_000], cut60: [5_000, 1_000], cut40: [4_000] },
  ];

  describe.each(CREDITS)("$name paid 80 dollars of a booking through one note the app made", ({ credits, full, cut60, cut40 }) => {
    it("unchanged in Xero: nothing moves, however often it is synced", async () => {
      const { note, invoice } = await paidWithCredit(credits);
      const rows = await creditRows();
      await syncTwice(note);
      expect({ balance: await balance(), applied: await applied(), due: due(invoice), slices: await slicesOf(note), rows: await creditRows() }).toEqual({ balance: 0, applied: 8_000, due: 12_000, slices: full, rows });
      expect(await provenance(note)).toEqual(["Payment 8000"]);
      expect(syncAlert).not.toHaveBeenCalled();
    });

    it("cut to $60, then $40, then removed: the member gets each difference back once", async () => {
      const { note, invoice } = await paidWithCredit(credits);
      for (const step of [{ cents: 6_000, slices: cut60 }, { cents: 4_000, slices: cut40 }, { cents: 0, slices: [] as number[] }]) {
        reallocate(note, invoice, step.cents);
        await syncTwice(note);
        expect({ balance: await balance(), applied: await applied(), due: due(invoice), slices: await slicesOf(note) }).toEqual({ balance: 8_000 - step.cents, applied: step.cents, due: 20_000 - step.cents, slices: step.slices });
        expect(await provenance(note)).toEqual(step.cents === 0 ? [] : [`Payment ${step.cents}`]);
      }
      expect(syncAlert).not.toHaveBeenCalled();
      expect(await refusals()).toBe(0);
    });

    it("cut to $60 and raised to $80 again: back to the split it began with, and the member pays the $20 once", async () => {
      const { note, invoice } = await paidWithCredit(credits);
      reallocate(note, invoice, 6_000);
      await syncTwice(note);
      expect(await balance()).toBe(2_000);
      reallocate(note, invoice, 8_000);
      await syncTwice(note);
      expect({ balance: await balance(), applied: await applied(), due: due(invoice), slices: await slicesOf(note) }).toEqual({ balance: 0, applied: 8_000, due: 12_000, slices: full });
      expect(await provenance(note)).toEqual(["Payment 8000"]);
    });

    it.each(["before any sync", "after a sync"])("the app's own price cut of 20 dollars, %s, goes through and is not undone by the next", async (when) => {
      const { note, invoice } = await paidWithCredit(credits);
      if (when === "after a sync") await syncTwice(note);
      await xeroRemovesAllocations();
      await priceCut(2_000);
      expect(await failures()).toEqual([]);
      expect(allocationsOf(invoice).map((allocation) => allocation.amountCents)).toEqual([6_000]);
      await syncTwice(note);
      expect({ balance: await balance(), applied: await applied(), slices: await slicesOf(note) }).toEqual({ balance: 2_000, applied: 6_000, slices: cut60 });
      expect(await provenance(note)).toEqual(["Payment 6000"]);
    });

    it("the app's own price cut of $20 after a cut to $60 in Xero leaves $40", async () => {
      const { note, invoice } = await paidWithCredit(credits);
      reallocate(note, invoice, 6_000);
      await syncTwice(note);
      await xeroRemovesAllocations();
      await priceCut(2_000);
      expect(await failures()).toEqual([]);
      await syncTwice(note);
      expect({ balance: await balance(), applied: await applied(), slices: await slicesOf(note), xero: allocationsOf(invoice).map((allocation) => allocation.amountCents) }).toEqual({ balance: 4_000, applied: 4_000, slices: cut40, xero: [4_000] });
    });

    it.each(["before any sync", "after a sync"])("cancelled unpaid, %s: the member gets all 80 dollars back", async (when) => {
      const { note } = await paidWithCredit(credits, 8_000, 100);
      if (when === "after a sync") await syncTwice(note);
      await xeroRemovesAllocations();
      await cancel();
      expect(await failures()).toEqual([]);
      expect(await balance()).toBe(8_000);
      await syncTwice(note);
      expect(await balance()).toBe(8_000);
    });

    it("cancelled with nothing given back, then cut to $60, removed and put back in Xero in two steps: no balance moves, and officers hear of each cut once", async () => {
      const { note, invoice } = await paidWithCredit(credits);
      await h.memberPays(invoice, 12_000);
      await cancel();
      syncAlert.mockClear();
      const rows = await creditRows();
      const after = await balance();
      await syncTwice(note);
      expect(syncAlert).not.toHaveBeenCalled();
      reallocate(note, invoice, 6_000);
      await syncTwice(note);
      expect(await slicesOf(note)).toEqual(cut60);
      expect(syncAlert.mock.calls.map(([alert]) => (alert as { errorMessage: string }).errorMessage)).toEqual([expect.stringContaining("was reduced in Xero by $20.00")]);
      expect(await refusals()).toBe(1);
      reallocate(note, invoice, 0);
      await syncTwice(note);
      expect(await refusals()).toBe(2);
      // Put back in part, then in full: the rise keeps one slice and makes another beside it.
      reallocate(note, invoice, 4_000);
      await syncTwice(note);
      expect(await slicesOf(note)).toEqual(cut40);
      reallocate(note, invoice, 8_000);
      await syncTwice(note);
      expect(await slicesOf(note)).toEqual(full);
      expect({ balance: await balance(), rows: await creditRows(), told: await refusals() }).toEqual({ balance: after, rows, told: 2 });
    });
  });

  describe("a rise the member's credit cannot cover", () => {
    /** Another booking of the member's, paid with `cents` of what is free. */
    async function spendElsewhere(cents: number, { allocate }: { allocate: boolean }) {
      const other = `${h.BOOKING}-other`;
      await h.bookingOfTwoNights(other, 20_000);
      await chargeStay(other, 20_000);
      await h.prisma.payment.create({ data: { bookingId: other, amountCents: 20_000 - cents, creditAppliedCents: cents, source: "INTERNET_BANKING", status: "PENDING" } });
      await applyCredit(other, cents);
      return allocate ? invoicedAndAllocated(other) : null;
    }

    it("the credit was already allocated to another booking: refused whole, and the other booking keeps its own", async () => {
      const { note, invoice } = await paidWithCredit([5_000, 3_000]);
      reallocate(note, invoice, 4_000);
      await sync(note);
      const other = (await spendElsewhere(3_000, { allocate: true }))!;
      reallocate(note, invoice, 6_000);
      const before = { balance: await balance(), rows: await creditRows(), slices: await slicesOf(note), provenance: await provenance(note) };
      await expect(sync(note)).rejects.toThrow("$20.00 more of it than is recorded, which exceeds remaining funding lot $10.00");
      expect({ balance: await balance(), rows: await creditRows(), slices: await slicesOf(note), provenance: await provenance(note) }).toEqual(before);
      // The part that is free can still be taken.
      reallocate(note, invoice, 5_000);
      await syncTwice(note);
      expect({ balance: await balance(), applied: await applied() }).toEqual({ balance: 0, applied: 5_000 });
      expect((await slicesOf(other.note, `${h.BOOKING}-other`)).reduce((sum, cents) => sum + cents, 0)).toBe(3_000);
    });

    it("the credit was applied elsewhere and not allocated yet: the balance is too low, so it is refused whole with the amount", async () => {
      const { note, invoice } = await paidWithCredit([5_000, 3_000]);
      reallocate(note, invoice, 4_000);
      await sync(note);
      await spendElsewhere(3_000, { allocate: false });
      reallocate(note, invoice, 6_000);
      const rows = await creditRows();
      await expect(sync(note)).rejects.toThrow("$20.00 more account credit to it than is recorded, and the member's credit is $10.00 short of that");
      expect({ balance: await balance(), rows: await creditRows(), slices: await slicesOf(note), provenance: await provenance(note) }).toEqual({ balance: 1_000, rows, slices: [4_000], provenance: ["Payment 4000"] });
    });

    it("a credit's own note is held to the balance too", async () => {
      const { note, invoice } = await paidWithCredit([{ noted: 15_000 }], 5_000);
      await spendElsewhere(9_000, { allocate: false });
      reallocate(note, invoice, 8_000);
      await expect(sync(note)).rejects.toThrow("the member's credit is $20.00 short of that");
      expect({ balance: await balance(), applied: await applied(), slices: await slicesOf(note) }).toEqual({ balance: 1_000, applied: 5_000, slices: [5_000] });
      reallocate(note, invoice, 6_000);
      await syncTwice(note);
      expect({ balance: await balance(), applied: await applied() }).toEqual({ balance: 0, applied: 6_000 });
    });

    it("an allocation moved from one booking to another in Xero is followed, though the balance is nothing", async () => {
      const { note, invoice } = await paidWithCredit([{ noted: 15_000 }], 5_000);
      const third = `${h.BOOKING}-third`;
      await h.bookingOfTwoNights(third, 20_000);
      await chargeStay(third, 20_000);
      await h.prisma.payment.create({ data: { bookingId: third, amountCents: 10_000, creditAppliedCents: 10_000, source: "INTERNET_BANKING", status: "PENDING" } });
      await applyCredit(third, 10_000);
      expect(await balance()).toBe(0);
      const other = `${h.BOOKING}-other`;
      await h.bookingOfTwoNights(other, 20_000);
      await chargeStay(other, 20_000);
      await h.prisma.payment.create({ data: { bookingId: other, amountCents: 20_000, source: "INTERNET_BANKING", status: "PENDING" } });
      await h.outbox.enqueueXeroBookingInvoiceOperation(other, { invoiceEmailDelivery: null });
      await h.runWorkers();
      reallocate(note, invoice, 0);
      reallocate(note, await linkedInvoice(other), 5_000);
      await syncTwice(note);
      expect({ balance: await balance(), here: await applied(), there: await applied(other) }).toEqual({ balance: 0, here: 0, there: 5_000 });
      // The rise is written a moment before the fall that pays for it, so the journal leaves it for the back-post. The
      // census names it as a row the door would take now.
      leftForBackPost = ["unposted grant"];
    });
  });

  it("a booking also paid from a credit's own note: a cut and a rise of the app's note leave that note's part alone", async () => {
    const { note, invoice } = await paidWithCredit([{ noted: 2_000 }, 5_000, 3_000], 10_000);
    const own = allocationsOf(invoice)[0]!;
    expect(own).toMatchObject({ amountCents: 2_000 });
    const rows = await creditRows();
    await syncTwice(note);
    await syncTwice(own.creditNoteID);
    expect(await creditRows()).toBe(rows);
    reallocate(note, invoice, 6_000);
    await syncTwice(note);
    expect({ balance: await balance(), applied: await applied(), slices: await slicesOf(note), own: await slicesOf(own.creditNoteID) }).toEqual({ balance: 2_000, applied: 8_000, slices: [5_000, 1_000], own: [2_000] });
    reallocate(note, invoice, 8_000);
    await syncTwice(note);
    expect({ balance: await balance(), applied: await applied(), slices: await slicesOf(note), own: await slicesOf(own.creditNoteID) }).toEqual({ balance: 0, applied: 10_000, slices: [5_000, 3_000], own: [2_000] });
  });

  it("a credit whose own note is raised only after the app made one from it: the cut still gives the $20 back", async () => {
    const { note, invoice } = await paidWithCredit([5_000, 3_000]);
    const [, newest] = await h.prisma.memberCredit.findMany({ where: { memberId: h.MEMBER, amountCents: { gt: 0 } }, orderBy: { createdAt: "asc" } });
    await h.prisma.memberCredit.update({ where: { id: newest!.id }, data: { xeroCreditNoteId: h.fake.createCreditNote("race-1430-late", h.contact(), 3_000).creditNoteID } });
    reallocate(note, invoice, 6_000);
    await syncTwice(note);
    expect({ balance: await balance(), applied: await applied(), slices: await slicesOf(note) }).toEqual({ balance: 2_000, applied: 6_000, slices: [5_000, 1_000] });
  });

  it("a note cut to $60 whose sync failed as ambiguous before this release: its replay gives the $20, once", async () => {
    const { note, invoice } = await paidWithCredit([5_000, 3_000]);
    reallocate(note, invoice, 6_000);
    const event = await h.prisma.xeroInboundEvent.create({
      data: { eventCategory: "CREDITNOTE", eventType: "UPDATE", resourceId: note, correlationKey: `race-1430-stuck-${note}`, payload: {}, status: "FAILED", errorMessage: `Cannot reconcile provider target for ${note}: 2 local slices are ambiguous` },
    });
    const { replayStoredXeroInboundEvent } = await import("@/lib/xero-inbound-reconciliation");
    h.later(1);
    await replayStoredXeroInboundEvent(event.id);
    expect(await h.prisma.xeroInboundEvent.findUniqueOrThrow({ where: { id: event.id } })).toMatchObject({ status: "PROCESSED", errorMessage: null });
    expect(await balance()).toBe(2_000);
    // What the officer looks for on the member's credit.
    expect(await h.prisma.memberCredit.findFirst({ where: { appliedToBookingId: h.BOOKING, amountCents: 2_000 } })).toMatchObject({ description: expect.stringMatching(/^Xero allocation reconciliation for booking /) });
    await syncTwice(note);
    expect({ balance: await balance(), applied: await applied(), slices: await slicesOf(note) }).toEqual({ balance: 2_000, applied: 6_000, slices: [5_000, 1_000] });
  });

  it("synced after the app allocated its note and before it stamped the credit as allocated: waits, and takes nothing twice", async () => {
    const { note, invoice } = await paidWithCredit([{ noted: 2_000 }, 8_000, 9_000], 10_000);
    // As a stop at that moment leaves it: everything but the stamp, which is the last write.
    await h.prisma.memberCredit.updateMany({ where: { appliedToBookingId: h.BOOKING, type: "BOOKING_APPLIED" }, data: { xeroCreditNoteId: null } });
    const rows = await creditRows();
    await expect(sync(note)).rejects.toThrow("still being allocated in Xero");
    reallocate(note, invoice, 6_000);
    await expect(sync(note)).rejects.toThrow("still being allocated in Xero");
    expect({ balance: await balance(), rows: await creditRows(), slices: await slicesOf(note) }).toEqual({ balance: 9_000, rows, slices: [8_000] });
    // The allocation's own retry finishes it, and the cut is then followed.
    await h.outbox.enqueueXeroAppliedCreditAllocationOperation(h.BOOKING);
    await h.runWorkers();
    await syncTwice(note);
    expect({ balance: await balance(), applied: await applied(), slices: await slicesOf(note) }).toEqual({ balance: 11_000, applied: 8_000, slices: [6_000] });
  });

  it("an answer Xero gave before the app allocated its note waits for a retry", async () => {
    const { note } = await paidWithCredit([5_000, 3_000]);
    const { repairAccountCreditAllocationBusinessState } = await import("@/lib/xero-inbound/credit-note-repairs");
    const link = await h.prisma.xeroObjectLink.findFirstOrThrow({ where: { role: "APPLIED_CREDIT_REMAINDER_ALLOCATION", localId: h.PAYMENT } });
    await expect(repairAccountCreditAllocationBusinessState(note, [], undefined, { askedAt: new Date(link.createdAt.getTime() - 1_000) })).rejects.toThrow("changed while Xero was being asked");
    expect({ balance: await balance(), slices: await slicesOf(note) }).toEqual({ balance: 0, slices: [5_000, 3_000] });
  });

  it("a removal asked about before the cut commits retries and gives back all $80", async () => {
    const { note, invoice } = await paidWithCredit([{ noted: 8_000 }]);
    const { repairAccountCreditAllocationBusinessState } = await import("@/lib/xero-inbound/credit-note-repairs");
    reallocate(note, invoice, 6_000);
    const cut = [{ invoiceId: invoice, amountCents: 6_000 }];
    reallocate(note, invoice, 0);
    const askedAt = new Date();
    h.later(1);
    await repairAccountCreditAllocationBusinessState(note, cut);
    await expect(repairAccountCreditAllocationBusinessState(note, [], undefined, { askedAt })).rejects.toThrow("changed while Xero was being asked");
    expect(await balance()).toBe(2_000);
    await syncTwice(note);
    expect({ balance: await balance(), applied: await applied(), due: due(invoice), slices: await slicesOf(note) }).toEqual({ balance: 8_000, applied: 0, due: 20_000, slices: [] });
  });

  it("a removal overtaken by the app's give-back waits, then follows the replacement $60", async () => {
    const { note, invoice } = await paidWithCredit([5_000, 3_000]);
    await xeroRemovesAllocations();
    const targets = await import("@/lib/xero-inbound/note-targets-by-payment");
    const { repairAccountCreditAllocationBusinessState } = await import("@/lib/xero-inbound/credit-note-repairs");
    const read = targets.noteTargetsByPayment;
    const pause = vi.spyOn(targets, "noteTargetsByPayment").mockImplementationOnce(async (...args) => {
      const before = await read(...args);
      await priceCut(2_000);
      return before;
    });
    try {
      await expect(repairAccountCreditAllocationBusinessState(note, [])).rejects.toThrow("changed before its removal");
    } finally {
      pause.mockRestore();
    }
    expect(await failures()).toEqual([]);
    await syncTwice(note);
    expect({ balance: await balance(), applied: await applied(), due: due(invoice), slices: await slicesOf(note) }).toEqual({ balance: 2_000, applied: 6_000, due: 14_000, slices: [5_000, 1_000] });
  });

  it("a live allocation removed and put back at $60 stays failed on replay", async () => {
    const { note, invoice } = await paidWithCredit([5_000, 3_000]);
    reallocate(note, invoice, 0);
    await syncTwice(note);
    reallocate(note, invoice, 6_000);
    const event = await h.prisma.xeroInboundEvent.create({
      data: { eventCategory: "CREDITNOTE", eventType: "UPDATE", resourceId: note, correlationKey: `race-1430-return-${note}`, payload: {}, status: "RECEIVED" },
    });
    const { replayStoredXeroInboundEvent } = await import("@/lib/xero-inbound-reconciliation");
    for (const attempt of [1, 2]) {
      h.later(attempt);
      await expect(replayStoredXeroInboundEvent(event.id)).rejects.toThrow("put on invoice");
      expect(await h.prisma.xeroInboundEvent.findUniqueOrThrow({ where: { id: event.id } })).toMatchObject({ status: "FAILED", errorMessage: expect.stringContaining("Ask a developer") });
      expect({ balance: await balance(), applied: await applied(), due: due(invoice), slices: await slicesOf(note) }).toEqual({ balance: 8_000, applied: 0, due: 14_000, slices: [] });
    }
  });

  it.each(CREDITS)("$name: removed, synced, then put on another live booking: refused, so the same $80 is not given twice", async ({ credits }) => {
    const { note, invoice } = await paidWithCredit(credits);
    const other = `${h.BOOKING}-other`;
    await h.bookingOfTwoNights(other, 20_000);
    await chargeStay(other, 20_000);
    await h.prisma.payment.create({ data: { bookingId: other, amountCents: 20_000, creditAppliedCents: 0, source: "INTERNET_BANKING", status: "PENDING" } });
    await h.outbox.enqueueXeroBookingInvoiceOperation(other, { invoiceEmailDelivery: null });
    await h.runWorkers();
    const otherInvoice = await linkedInvoice(other);
    reallocate(note, invoice, 0);
    await syncTwice(note);
    reallocate(note, otherInvoice, 8_000);
    for (const _attempt of [1, 2]) await expect(sync(note)).rejects.toThrow(`put on invoice ${otherInvoice}`);
    expect({ balance: await balance(), here: await applied(), there: await applied(other), slices: await slicesOf(note, other) }).toEqual({ balance: 8_000, here: 0, there: 0, slices: [] });
    // Taken off again in Xero, as the developer would have the officer do: nothing is left to refuse.
    reallocate(note, otherInvoice, 0);
    await syncTwice(note);
    expect(await balance()).toBe(8_000);
  });

  it("a credit's own note, all given back by the app and then put on the invoice by hand in Xero, is followed", async () => {
    const { note, invoice } = await paidWithCredit([{ noted: 8_000 }]);
    await xeroRemovesAllocations();
    await priceCut(8_000);
    h.later(3);
    await syncTwice(note);
    expect({ balance: await balance(), applied: await applied() }).toEqual({ balance: 8_000, applied: 0 });
    reallocate(note, invoice, 8_000);
    await syncTwice(note);
    expect({ balance: await balance(), applied: await applied(), slices: await slicesOf(note) }).toEqual({ balance: 0, applied: 8_000, slices: [8_000] });
  });

  // ALP-1409, case 2: a card refund's reversal has an invoice of its own on the same payment.
  it("one note on two invoices of one payment counts both, whichever changes", async () => {
    const { note, invoice } = await paidWithCredit([{ noted: 15_000 }], 5_000);
    const reversal = h.fake.createInvoice("race-1430-reversal", h.contact(), 4_000).invoiceID;
    const { cardRefundReversalInvoiceLink } = await import("@/lib/xero-card-refund-reversal-outbox");
    const link = cardRefundReversalInvoiceLink({ paymentId: h.PAYMENT, closeTaskId: "race-1430-close", amountCents: 4_000, bookingId: h.BOOKING }, { invoiceId: reversal, invoiceNumber: null, documentDate: null });
    await h.prisma.xeroObjectLink.create({ data: link });
    reallocate(note, reversal, 3_000);
    await syncTwice(note);
    expect({ balance: await balance(), applied: await applied(), slices: await slicesOf(note), provenance: await provenance(note) }).toEqual({ balance: 7_000, applied: 8_000, slices: [8_000], provenance: ["MemberCreditNoteAllocation 8000"] });
    reallocate(note, invoice, 0);
    await syncTwice(note);
    expect({ balance: await balance(), applied: await applied() }).toEqual({ balance: 12_000, applied: 3_000 });
    // On both again, the app's own price cut is refused whole; on one, it goes through.
    reallocate(note, invoice, 5_000);
    await syncTwice(note);
    await xeroRemovesAllocations();
    await expect(priceCut(1_000)).rejects.toThrow("pays more than one invoice of this booking");
    expect(await balance()).toBe(7_000);
    reallocate(note, reversal, 0);
    await syncTwice(note);
    await priceCut(1_000);
    expect(await failures()).toEqual([]);
    expect({ balance: await balance(), applied: await applied() }).toEqual({ balance: 11_000, applied: 4_000 });
    reallocate(note, invoice, 0);
    await syncTwice(note);
    expect({ balance: await balance(), applied: await applied(), provenance: await provenance(note) }).toEqual({ balance: 15_000, applied: 0, provenance: [] });
  });
});
