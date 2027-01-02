/**
 * ALP-1462 (`INV-MONEY-064`): which of a member's other Xero invoices the billing
 * preview points out, whose have not been looked for, and the words. When the
 * membership check saves the list is `xero-membership-charge-reconciliation.test.ts`.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Invoice } from "xero-node";

const db = vi.hoisted(() => ({
  membershipAnnualFeeComponent: { findMany: vi.fn() },
  subscriptionCategoryFeeComponent: { findMany: vi.fn() },
  xeroAccountMapping: { findUnique: vi.fn(), findMany: vi.fn() },
  xeroItemCodeMapping: { findMany: vi.fn() },
  promoCode: { findMany: vi.fn() },
  membershipSubscriptionCharge: { findMany: vi.fn() },
  xeroObjectLink: { findMany: vi.fn() },
  booking: { findFirst: vi.fn() },
  groupBooking: { findFirst: vi.fn() },
  xeroSyncOperation: { findMany: vi.fn() },
}));
vi.mock("@/lib/prisma", () => ({ prisma: db }));

import { findUncountedInvoices, isUncheckedSeasonRow, membersLeftOnVoid, membershipCheckKey, uncountedInvoiceMessage, uncountedInvoiceWarnings, type UncountedXeroInvoice } from "@/lib/subscription-uncounted-invoice";
import { bookingInvoiceReference, groupInvoiceReference, joiningFeeInvoiceReference } from "@/lib/xero-booking-invoice-reference";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";

const BOOKING_ID = "cmabcdef0000example000001";
let mappings: Record<string, { code: string | null; itemCode: string | null }>;

beforeEach(() => {
  vi.clearAllMocks();
  mappings = { subscriptionIncome: { code: "203", itemCode: "SUBS" }, hutFeesIncome: { code: "210", itemCode: null } };
  db.membershipAnnualFeeComponent.findMany.mockResolvedValue([{ xeroAccountCode: "205", xeroItemCode: "FULL" }]);
  db.subscriptionCategoryFeeComponent.findMany.mockResolvedValue([{ xeroAccountCode: "206", xeroItemCode: "COUPLE" }]);
  db.xeroAccountMapping.findUnique.mockImplementation(async ({ where }: { where: { key: string } }) => mappings[where.key] ?? null);
  db.xeroAccountMapping.findMany.mockResolvedValue([{ itemCode: "JOIN" }]);
  db.xeroItemCodeMapping.findMany.mockResolvedValue([{ itemCode: "HUT" }, { itemCode: "FULL" }]);
  db.promoCode.findMany.mockResolvedValue([{ xeroItemCode: "PROMO" }]);
  db.membershipSubscriptionCharge.findMany.mockResolvedValue([]);
  db.xeroObjectLink.findMany.mockResolvedValue([]);
  db.booking.findFirst.mockResolvedValue(null);
  db.groupBooking.findFirst.mockResolvedValue(null);
});

const line = (accountCode?: string, itemCode?: string) => ({ accountCode, itemCode });
const third = (over: Partial<Invoice> = {}): Invoice => ({
  invoiceID: "third", invoiceNumber: "INV-0003", type: Invoice.TypeEnum.ACCREC, status: Invoice.StatusEnum.PAID, total: 115, amountCredited: 0, lineItems: [line("205", "FULL")], ...over,
});
const FOUND = { id: "third", number: "INV-0003", totalCents: 11_500, partCredited: false, paid: true };

describe("which invoices are pointed out", () => {
  it("a paid one and an approved one, in exact cents, by id", async () => {
    expect(await findUncountedInvoices([third(), third({ invoiceID: "a", invoiceNumber: "INV-0001", status: Invoice.StatusEnum.AUTHORISED, total: 57.55 })]))
      .toEqual([{ id: "a", number: "INV-0001", totalCents: 5_755, partCredited: false, paid: false }, FOUND]);
  });

  it("one whose amount cannot be read, without an amount", async () => {
    expect(await findUncountedInvoices([third({ total: undefined })])).toEqual([{ ...FOUND, totalCents: null }]);
  });

  it.each([
    ["draft", Invoice.StatusEnum.DRAFT], ["submitted", Invoice.StatusEnum.SUBMITTED], ["voided", Invoice.StatusEnum.VOIDED], ["deleted", Invoice.StatusEnum.DELETED],
  ])("not one that is %s", async (_name, status) => {
    expect(await findUncountedInvoices([third({ status })])).toEqual([]);
  });

  it("not one credited in full, though one credited in part is, and says so", async () => {
    expect(await findUncountedInvoices([third({ amountCredited: 115 })])).toEqual([]);
    expect(await findUncountedInvoices([third({ amountCredited: 100 })])).toEqual([{ ...FOUND, partCredited: true }]);
  });

  it("one paid with an overpayment, which Xero counts as credited, is not part credited", async () => {
    expect(await findUncountedInvoices([third({ amountCredited: 15, overpayments: [{ appliedAmount: 15 }] })])).toEqual([FOUND]);
  });

  it("not one for $0, even where what was credited cannot be read", async () => {
    expect(await findUncountedInvoices([third({ total: 0, amountCredited: undefined })])).toEqual([]);
  });

  it("not one the app raised for a subscription, by its id or its reference", async () => {
    db.membershipSubscriptionCharge.findMany.mockResolvedValue([{ xeroInvoiceId: "third", invoiceReference: "MEMSUB-1" }]);
    expect(await findUncountedInvoices([third(), third({ invoiceID: "unsaved", reference: "MEMSUB-1" })])).toEqual([]);
  });

  it("not one the app raised for a joining fee", async () => {
    expect(await findUncountedInvoices([third({ reference: joiningFeeInvoiceReference("Adult", "member-1") })])).toEqual([]);
  });

  it("not one the app recorded for another purpose", async () => {
    db.xeroObjectLink.findMany.mockResolvedValue([{ xeroObjectId: "third" }]);
    expect(await findUncountedInvoices([third()])).toEqual([]);
  });

  it("not one named for a booking or a group the app holds, but one that only reads like it is", async () => {
    const named = third({ reference: bookingInvoiceReference(BOOKING_ID) });
    expect(await findUncountedInvoices([named])).toEqual([FOUND]);
    expect(await findUncountedInvoices([third({ reference: "Booking transfer" })])).toEqual([FOUND]);
    db.booking.findFirst.mockResolvedValue({ id: BOOKING_ID });
    expect(await findUncountedInvoices([named])).toEqual([]);
    db.groupBooking.findFirst.mockResolvedValue({ id: BOOKING_ID });
    expect(await findUncountedInvoices([third({ reference: groupInvoiceReference(BOOKING_ID) })])).toEqual([]);
  });

  describe("by the codes on its lines", () => {
    const pointedOut = async (...lineItems: ReturnType<typeof line>[]) => (await findUncountedInvoices([third({ lineItems })])).length === 1;

    it.each([
      ["a hut fee's item code", [line("200", "HUT")]], ["a joining fee's", [line(undefined, "JOIN")]], ["a promo code's", [line("200", "PROMO")]],
      ["the club's own hut-fee account", [line("210")]], ["both, over two lines", [line("210"), line("200", "HUT")]],
    ])("not one all on %s", async (_name, lines) => {
      expect(await pointedOut(...lines)).toBe(false);
    });

    it.each([
      ["a hut fee sharing the fee's item code", [line("210", "FULL")]], ["a hut fee's code on the fee's account", [line("205", "HUT")]],
      ["a category fee's code beside a hut fee", [line("210"), line("210", "COUPLE")]], ["the usual subscription account", [line("203", "HUT")]],
      ["a second line that says nothing", [line("210"), line("200")]], ["no codes", [line()]], ["no lines", []],
    ])("one with %s", async (_name, lines) => {
      expect(await pointedOut(...lines)).toBe(true);
    });

    it("the app's default hut-fee account is not the club's choice", async () => {
      delete mappings.hutFeesIncome;
      expect(await pointedOut(line("200"))).toBe(true);
    });

    it.each([
      ["fee schedule", () => db.membershipAnnualFeeComponent.findMany.mockRejectedValue(new Error("down"))],
      ["category fee schedule", () => db.subscriptionCategoryFeeComponent.findMany.mockRejectedValue(new Error("down"))],
      ["subscription account", () => db.xeroAccountMapping.findUnique.mockImplementation(async ({ where }: { where: { key: string } }) => { if (where.key === "subscriptionIncome") throw new Error("down"); return mappings[where.key]; })],
    ])("any, where the %s cannot be read", async (_name, fails) => {
      fails();
      expect(await pointedOut(line("210", "HUT"))).toBe(true);
    });
  });
});

describe("what the preview says", () => {
  const PAID: UncountedXeroInvoice = FOUND;
  const UNPAID: UncountedXeroInvoice = { id: "fourth", number: "INV-0004", totalCents: 11_500, partCredited: false, paid: false };
  const says = (invoices: UncountedXeroInvoice[], coveredNames = ["Sam Example"]) => uncountedInvoiceMessage({ memberName: "Sam Example", coveredNames, invoices, format: CLUB_FORMAT_TEST });
  const HEAD = "Sam Example has another invoice in Xero for this season that the app did not count as a subscription:";

  it("of one that is paid", () => {
    expect(says([PAID])).toBe(`${HEAD} INV-0003 for $115.00, paid. Look at it in Xero before you confirm. If it was their subscription, use Mark as paid (manual) on their row, then refresh this preview. If not, carry on.`);
  });

  it("of one not fully paid", () => {
    expect(says([UNPAID])).toBe(`${HEAD} INV-0004 for $115.00, not fully paid. Look at it in Xero before you confirm. If it is their subscription, do not bill them again: move it to your usual subscription account in Xero, press Incremental Sync, then refresh this preview. If not, carry on.`);
  });

  it("of one credited in part, so its whole amount does not read as what was paid", () => {
    expect(says([{ ...PAID, partCredited: true }])).toContain("as a subscription: INV-0003 for $115.00, part credited, paid. Look at it");
  });

  it("where the charge is a family's", () => {
    const family = ["Ann Example", "Sam Example"];
    expect(says([PAID], family)).toBe(`${HEAD} INV-0003 for $115.00, paid. Look at it in Xero before you confirm. If it was the family's subscription, use Mark as paid (manual) for everyone this charge covers: Ann Example, Sam Example. Then refresh this preview. If not, carry on.`);
    expect(says([UNPAID], family)).toContain("If it is the family's subscription, do not bill them again: move it to your usual subscription account in Xero, press Incremental Sync, then refresh this preview.");
  });

  it("of several, each with what to do about it", () => {
    expect(says([PAID, UNPAID])).toBe("Sam Example has 2 other invoices in Xero for this season that the app did not count as a subscription: INV-0003 for $115.00, paid; INV-0004 for $115.00, not fully paid. Look at them in Xero before you confirm. If one that is paid was their subscription, use Mark as paid (manual) on their row, then refresh this preview. If one that is not fully paid is their subscription, do not bill them again: move it to your usual subscription account in Xero, press Incremental Sync, then refresh this preview. If not, carry on.");
    expect(says([PAID, { ...PAID, id: "fifth" }])).toContain("If one of them was their subscription, use Mark as paid (manual)");
  });

  it("of one whose amount could not be read: no amount, never $0.00, and its Xero id where it has no number", () => {
    expect(says([{ ...PAID, number: null, totalCents: null }])).toContain("as a subscription: third, paid.");
  });
});

describe("whom it says it of", () => {
  type Warned = Parameters<typeof uncountedInvoiceWarnings>[0];
  const entry = (over: object = {}) => ({ billingBasis: "PER_MEMBER", familyGroupId: null, membershipTypeId: "type-1", coveredMembers: [{ id: "sam", name: "Sam Example" }], ...over }) as Warned["entries"][number];
  const row = (uncountedXeroInvoices: Warned["members"][number]["subscriptions"] extends readonly (infer R)[] | undefined ? R extends { uncountedXeroInvoices: infer U } ? U : never : never, status = "NOT_INVOICED") => ({ status, uncountedXeroInvoices });
  const sam = (over: Partial<Warned["members"][number]> = {}) => ({ id: "sam", xeroContactId: "contact", subscriptions: [row([FOUND])], ...over });
  const said = (members: Warned["members"], entries = [entry()], over: Partial<Warned> = {}) => uncountedInvoiceWarnings({ seasonYear: 2026, entries, members, format: CLUB_FORMAT_TEST, leftOnVoid: new Set(), owesNothing: new Set(), ...over });
  const asked = (...args: Parameters<typeof said>) => {
    const { warnings, notChecked } = said(...args);
    return [warnings.map(({ memberId }) => memberId), notChecked.uncheckedForOtherInvoices];
  };
  const couldNotCheck = (...args: Parameters<typeof said>) => said(...args).notChecked.couldNotCheckForOtherInvoices;

  it("a member billed here with one, and nobody who is not billed, or is billed nothing", () => {
    expect(asked([sam()])).toEqual([["sam"], 0]);
    expect(asked([sam(), { ...sam(), id: "ann" }])).toEqual([["sam"], 0]);
    expect(asked([sam()], [entry({ billingBasis: "NO_INVOICE" })])).toEqual([[], 0]);
  });

  it("each member a family charge covers, for that charge", () => {
    const family = entry({ familyGroupId: "family", coveredMembers: [{ id: "ann", name: "Ann Example" }, { id: "sam", name: "Sam Example" }] });
    const { warnings } = uncountedInvoiceWarnings({ seasonYear: 2026, entries: [family], members: [sam(), { ...sam(), id: "ann" }], format: CLUB_FORMAT_TEST, leftOnVoid: new Set(), owesNothing: new Set() });
    expect(warnings.map(({ memberId, familyGroupId }) => [memberId, familyGroupId])).toEqual([["ann", "family"], ["sam", "family"]]);
  });

  it("counts a member with no row, or a not-invoiced one nobody has looked at, as not checked", () => {
    expect(asked([sam({ subscriptions: [] })])).toEqual([[], 1]);
    expect(asked([sam({ subscriptions: [row(null)] })])).toEqual([[], 1]);
    // Nor is a list this app did not write one it has looked at.
    expect(asked([sam({ subscriptions: [row({ not: "a list" })] })])).toEqual([[], 1]);
  });

  it("names a billed member whose row the repair passes over as one who could not be checked, apart from that count", () => {
    for (const status of ["NOT_REQUIRED", "UNPAID"]) {
      const members = [sam({ subscriptions: [row(null, status)] })];
      expect(asked(members)).toEqual([[], 0]);
      expect(couldNotCheck(members)).toEqual([{ memberId: "sam", memberName: "Sam Example" }]);
      expect(isUncheckedSeasonRow(row(null, status))).toBe(false);
      // Not one billed nothing, or while Xero is off.
      expect(couldNotCheck(members, [entry({ billingBasis: "NO_INVOICE" })])).toEqual([]);
      expect(couldNotCheck(members, undefined, { xeroInvoicingOff: true })).toEqual([]);
    }
  });

  it("names nobody who was checked, can be, or has no Xero contact", () => {
    for (const subscriptions of [[], [row(null)], [row([])], [row([FOUND])]]) expect(couldNotCheck([sam({ subscriptions })])).toEqual([]);
    expect(couldNotCheck([sam({ xeroContactId: null, subscriptions: [row(null, "NOT_REQUIRED")] })])).toEqual([]);
  });

  it("names one with no row whose last check ended on a void, and does not count them, though Repair still tries them", () => {
    const members = [sam({ subscriptions: [] })];
    const leftOnVoid = new Set(["sam"]);
    expect(said(members, undefined, { leftOnVoid }).notChecked).toEqual({ uncheckedForOtherInvoices: 0, couldNotCheckForOtherInvoices: [{ memberId: "sam", memberName: "Sam Example" }] });
    expect(said(members, undefined, { leftOnVoid, xeroInvoicingOff: true }).notChecked).toEqual({ uncheckedForOtherInvoices: 0, couldNotCheckForOtherInvoices: [] });
    expect(isUncheckedSeasonRow(undefined)).toBe(true);
  });

  it("does not name a covered member who owes nothing, whom Repair leaves not required each time", () => {
    const owesNothing = new Set(["sam"]);
    expect(couldNotCheck([sam({ subscriptions: [row(null, "NOT_REQUIRED")] })], undefined, { owesNothing })).toEqual([]);
    // One Repair can still clear is counted as anyone is.
    expect(said([sam({ subscriptions: [] })], undefined, { owesNothing }).notChecked.uncheckedForOtherInvoices).toBe(1);
  });

  describe("whose last check ended on a void", () => {
    const check = (responsePayload: unknown, xeroContactId = "contact") => ({ correlationKey: membershipCheckKey("sam", 2026), requestPayload: { xeroContactId }, responsePayload });
    const left = async (members: Warned["members"], ...checks: object[]) => {
      db.xeroSyncOperation.findMany.mockResolvedValue(checks);
      return [...await membersLeftOnVoid(db as never, { seasonYear: 2026, entries: [entry()], members })];
    };

    it("only one with no row, checked on the contact they have now", async () => {
      const voided = check({ voided: true });
      expect(await left([sam({ subscriptions: [] })], voided)).toEqual(["sam"]);
      expect(db.xeroSyncOperation.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { correlationKey: { in: ["member:sam:subscription:2026:fetch:v1"] }, status: "SUCCEEDED" } }));
      expect(await left([sam({ subscriptions: [] })], check({ matchedInvoiceId: null }))).toEqual([]);
      expect(await left([sam({ subscriptions: [] })], check({ voided: true }, "old-contact"))).toEqual([]);
      expect(await left([sam({ subscriptions: [] })])).toEqual([]);
    });

    it("asks nothing for members with a row, with no contact, or not billed here", async () => {
      expect(await left([sam(), sam({ xeroContactId: null, subscriptions: [] }), { ...sam({ subscriptions: [] }), id: "ann" }], check({ voided: true }))).toEqual([]);
      expect(db.xeroSyncOperation.findMany).not.toHaveBeenCalled();
    });
  });

  it("does not count one looked at with none found, or one with no Xero contact", () => {
    expect(asked([sam({ subscriptions: [row([])] })])).toEqual([[], 0]);
    expect(asked([sam({ xeroContactId: null, subscriptions: [] })])).toEqual([[], 0]);
    expect([isUncheckedSeasonRow(undefined), isUncheckedSeasonRow(row([]))]).toEqual([true, false]);
  });
});
