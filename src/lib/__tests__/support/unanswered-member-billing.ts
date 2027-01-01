/**
 * ALP-1198, ALP-1270: a member's yearly billing, as the suites of creates Xero
 * never answered need it: the contact, a season's charge and its invoice, and an
 * age-group change's credit against that invoice.
 */
import { expect } from "vitest";
import type { unansweredCreatesHarness } from "@/lib/__tests__/support/unanswered-creates-harness";

const DAY = new Date("2026-06-01T00:00:00.000Z");
const YEAR_END = new Date("2027-03-31T00:00:00.000Z");

/** `h` is asked when used: the suite makes its harness later. */
export function memberBilling(P: string, h: () => ReturnType<typeof unansweredCreatesHarness>) {
  /** The member's contact in Xero, linked, as it is once any invoice of theirs is raised. */
  async function linkedContact(): Promise<string> {
    const contact = h().fake.createContact("contact", "Una Swered").contactID;
    await h().prisma.member.update({ where: { id: h().MEMBER }, data: { xeroContactId: contact } });
    return contact;
  }

  /** An issued subscription invoice the member owes. */
  async function subscriptionInvoice(cents: number): Promise<{ subscriptionId: string; invoiceId: string }> {
    const invoiceId = h().fake.createInvoice("subscription", await linkedContact(), cents).invoiceID;
    const subscriptionId = `${P}-subscription`;
    await h().prisma.memberSubscription.create({ data: { id: subscriptionId, memberId: h().MEMBER, seasonYear: 2026, status: "UNPAID", xeroInvoiceId: invoiceId, xeroInvoiceNumber: `INV-${P}` } });
    return { subscriptionId, invoiceId };
  }

  /** The season's 120 dollar charge, confirmed and not invoiced yet. */
  async function confirmedCharge() {
    await linkedContact();
    const subscriptionId = `${P}-subscription`;
    await h().prisma.memberSubscription.create({ data: { id: subscriptionId, memberId: h().MEMBER, seasonYear: 2026, status: "NOT_INVOICED" } });
    const type = await h().prisma.membershipType.findFirstOrThrow({ where: { key: "FULL" } });
    await h().prisma.membershipSubscriptionCharge.create({
      data: {
        id: `${P}-charge`, idempotencyKey: `${P}-charge`, seasonYear: 2026, source: "ANNUAL_BATCH", status: "QUEUED", membershipTypeId: type.id, membershipTypeKey: type.key, membershipTypeName: type.name, billingBasis: "PER_MEMBER", prorationRule: "NONE",
        annualAmountCents: 12_000, chargedAmountCents: 12_000, coveredMonths: 12, decisionDate: DAY, coverageStart: DAY, coverageEnd: YEAR_END, recipientMemberId: h().MEMBER, recipientName: "Una Swered", recipientEmail: `${h().MEMBER}@example.invalid`, dueDays: 30,
        invoiceReference: `${P}-charge`, xeroAccountCode: "203", coverage: { create: { subscriptionId, memberId: h().MEMBER, memberName: "Una Swered" } },
      },
    });
  }
  const queueSubscriptionInvoice = async () => (await import("@/lib/xero-subscription-invoices")).enqueueMembershipSubscriptionChargeOperation(`${P}-charge`);

  async function ageUpCredit() {
    const { subscriptionId, invoiceId } = await subscriptionInvoice(12_000);
    const type = await h().prisma.membershipType.findFirstOrThrow({ where: { key: "FULL" } });
    await h().prisma.membershipSubscriptionCharge.create({
      data: {
        id: `${P}-charge`, idempotencyKey: `${P}-charge`, seasonYear: 2026, source: "ANNUAL_BATCH", status: "EMAILED", membershipTypeId: type.id, membershipTypeKey: type.key, membershipTypeName: type.name, billingBasis: "PER_MEMBER", prorationRule: "NONE",
        annualAmountCents: 12_000, chargedAmountCents: 12_000, coveredMonths: 12, decisionDate: DAY, coverageStart: DAY, coverageEnd: YEAR_END,
        recipientMemberId: h().MEMBER, recipientName: "Una Swered", recipientEmail: `${h().MEMBER}@example.invalid`, dueDays: 30, invoiceReference: `${P}-charge`, xeroInvoiceId: invoiceId,
      },
    });
    await h().prisma.memberSubscriptionAgeUpAdjustment.create({
      data: {
        id: `${P}-adjustment`, memberSubscriptionId: subscriptionId, memberId: h().MEMBER, seasonYear: 2026, ageUpDate: DAY, kind: "CREDIT", fromAgeTier: "YOUTH", toAgeTier: "ADULT",
        coveredMonths: 10, fromAnnualCents: 9_000, toAnnualCents: 6_000, amountCents: 2_500, description: "Moved to a cheaper age group", seasonChargeId: `${P}-charge`,
      },
    });
  }
  const adjustmentId = `${P}-adjustment`;
  /** As the billing confirm queues it. */
  async function queueAgeUpCredit() {
    const { startXeroSyncOperation } = await import("@/lib/xero-sync");
    const { buildAgeUpCreditPayload } = await import("@/lib/age-up-credit-payload");
    const { ageUpCreditIdempotencyKey } = await import("@/lib/subscription-age-up-billing");
    const key = ageUpCreditIdempotencyKey(adjustmentId);
    return startXeroSyncOperation({
      direction: "OUTBOUND", entityType: "CREDIT_NOTE", operationType: "CREATE", localModel: "MemberSubscriptionAgeUpAdjustment", localId: adjustmentId, status: "PENDING",
      idempotencyKey: key, correlationKey: key, requestPayload: buildAgeUpCreditPayload(adjustmentId),
    });
  }
  /** The season invoice is reduced once, and the credit is finished. */
  const ageUpCreditOnInvoice = async () => {
    expect([h().noteCents(), h().allocationCents()]).toEqual([[2_500], [2_500]]);
    expect(await h().prisma.memberSubscriptionAgeUpAdjustment.findUniqueOrThrow({ where: { id: adjustmentId } })).toMatchObject({ status: "CREDITED_ON_INVOICE", xeroCreditNoteId: h().fake.snapshot().creditNotes[0]!.creditNoteID });
  };

  return { linkedContact, subscriptionInvoice, confirmedCharge, queueSubscriptionInvoice, ageUpCredit, queueAgeUpCredit, ageUpCreditOnInvoice };
}
