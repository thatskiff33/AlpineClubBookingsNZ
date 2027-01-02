/**
 * A member's other live Xero invoices for a season that the app did not count as
 * their subscription, and the billing preview's warning about them (ALP-1462,
 * `INV-MONEY-064`). The one home of which are worth pointing out, how they are
 * stored on the season row, and what the preview says (`INV-SSOT`).
 *
 * THE FAULT. Sam paid a $115 invoice somebody raised by hand with only the fee's
 * own code, which the club's settings do not look for. He read as not invoiced, and
 * the preview offered him for another $115 with nothing said.
 *
 * "Not counted" is whatever `subscription-season-invoice.ts` left over. Nothing here
 * tests again what a subscription is, calls Xero, or marks anybody paid: a hut fee can
 * share the code, so only a person can say. It errs towards warning, because a look
 * costs less than a second bill.
 */
import { Prisma, type SubscriptionStatus } from "@prisma/client";
import { Invoice } from "xero-node";
import { z } from "zod";
import type { ClubFormat } from "@/lib/club-format";
import type { SubscriptionBillingPlanEntry, SubscriptionBillingPlanException, SubscriptionBillingPreview } from "@/lib/membership-subscription-billing-types";
import { providerAmountToCents } from "@/lib/money-provider-amount";
import { compareOrdinal } from "@/lib/ordinal-order";
import { prisma } from "@/lib/prisma";
import { UNCOUNTED_XERO_INVOICE_CODE } from "@/lib/subscription-charge-already-paid";
import { invoicesOfAnotherPurpose } from "@/lib/subscription-cover-facts";
import { formatCents } from "@/lib/utils";
import { membershipFeeInvoices, namesABooking } from "@/lib/xero-booking-invoice-reference";
import { asRecord } from "@/lib/xero-json";
import { getMembershipFeeCodes, getNonSubscriptionFeeItemCodes, getResolvedAccountMapping } from "@/lib/xero-mappings";
import { invoiceShownAs } from "@/lib/xero-primary-invoice-review-task";
import { isCreditedInFull, isCreditedInPart } from "@/lib/xero-subscription-invoice-match";
import { buildXeroIdempotencyKey } from "@/lib/xero-sync";

const uncountedXeroInvoices = z.array(z.object({
  id: z.string(),
  number: z.string().nullable(),
  /** Null when Xero's amount could not be read: it is then left out, never shown as nothing. */
  totalCents: z.number().int().nullable(),
  /** Credit notes took some of it off, so the amount is not what was paid. */
  partCredited: z.boolean(),
  /** Xero shows it as fully paid. */
  paid: z.boolean(),
}));

/** What `MemberSubscription.uncountedXeroInvoices` holds, by invoice id. */
export type UncountedXeroInvoice = z.infer<typeof uncountedXeroInvoices>[number];

/** The column's value for a list, or for a season whose invoices were not looked at. */
export const storedUncountedInvoices = (invoices: readonly UncountedXeroInvoice[] | null): Prisma.InputJsonValue | typeof Prisma.DbNull =>
  (invoices ? invoices.map((invoice) => ({ ...invoice })) : Prisma.DbNull);

/** The column as read back. One that is not what this module writes reads as not looked at, so the next check replaces it. */
function readUncountedInvoices(stored: Prisma.JsonValue): UncountedXeroInvoice[] | null {
  const parsed = uncountedXeroInvoices.safeParse(stored);
  return parsed.success ? parsed.data : null;
}

/** As much of a season row as says whether its member's other invoices were looked at, and what was found. */
export interface UncountedInvoiceRow { status: SubscriptionStatus | string; uncountedXeroInvoices: Prisma.JsonValue }

/**
 * Whether anyone has looked for a billed member's other invoices for the season.
 * - `CHECKED`: the row holds a list, which may be empty.
 * - `UNCHECKED`: no row, or a not-invoiced one with no list. **Repair Stale Linked
 *   Members** checks these.
 * - `CANNOT_CHECK`: any other row with no list, such as an old "not required" one,
 *   which Repair passes over, yet billing may still charge the member. Or no row, where
 *   the last check ended on a voided bill ({@link membersLeftOnVoid}): a check keeps its
 *   list on the row and never adds one for a void, so another run leaves it the same.
 */
function seasonRowReading(row: UncountedInvoiceRow | null | undefined, leftOnVoid = false): "CHECKED" | "UNCHECKED" | "CANNOT_CHECK" {
  if (!row) return leftOnVoid ? "CANNOT_CHECK" : "UNCHECKED";
  if (readUncountedInvoices(row.uncountedXeroInvoices) !== null) return "CHECKED";
  return row.status === "NOT_INVOICED" ? "UNCHECKED" : "CANNOT_CHECK";
}

/** Whether the repair has the member to check. It still tries one left on a void, as their invoices can have changed. */
export const isUncheckedSeasonRow = (row: UncountedInvoiceRow | null | undefined): boolean => seasonRowReading(row) === "UNCHECKED";

/** Whether every line of an invoice is plainly for a booking, a joining fee or a promo code. */
type PlainlyOtherFee = (invoice: Invoice) => boolean;

/**
 * Judged by the codes the club set up: each line on another fee's item code or the
 * club's own hut-fee account, and none on a code or account any membership fee uses.
 * The app's default hut-fee account is not the club's choice, so it says nothing. If
 * the membership fees' codes cannot be read, no invoice is plainly anything.
 */
async function readPlainlyOtherFee(): Promise<PlainlyOtherFee> {
  const [feeCodes, otherItemCodes, hutFees] = await Promise.all([
    getMembershipFeeCodes().catch(() => null), getNonSubscriptionFeeItemCodes(), getResolvedAccountMapping("hutFeesIncome"),
  ]);
  if (!feeCodes) return () => false;
  const otherItems = new Set(otherItemCodes);
  const hutFeeAccount = hutFees.codeExplicitlyConfigured ? hutFees.code : null;
  return ({ lineItems = [] }) => lineItems.length > 0 && lineItems.every(({ accountCode, itemCode }) =>
    !(accountCode && feeCodes.accountCodes.has(accountCode)) && !(itemCode && feeCodes.itemCodes.has(itemCode))
    && Boolean((itemCode && otherItems.has(itemCode)) || (accountCode && accountCode === hutFeeAccount)));
}

/** Approved or paid, and for something: neither credited in full nor $0. */
const isLive = (invoice: Invoice) =>
  (invoice.status === Invoice.StatusEnum.AUTHORISED || invoice.status === Invoice.StatusEnum.PAID)
  && providerAmountToCents(invoice.total) !== 0 && isCreditedInFull(invoice) !== true;

/**
 * Those of a contact's invoices worth pointing out, when the membership check counted
 * none of them as the season's subscription. Left out: one that is not live, one the
 * app raised for a subscription or joining fee or recorded for another purpose, one
 * naming a booking the app holds, and one plainly for another fee. The caller has
 * already left out a top-up and any an officer excluded.
 */
export async function findUncountedInvoices(listed: readonly Invoice[]): Promise<UncountedXeroInvoice[]> {
  const live = listed.filter(isLive);
  if (live.length === 0) return [];
  const [raisedByApp, anotherPurpose, plainlyOtherFee] = await Promise.all([
    membershipFeeInvoices(live), invoicesOfAnotherPurpose(prisma, live.flatMap(({ invoiceID }) => invoiceID || [])), readPlainlyOtherFee(),
  ]);
  const found: UncountedXeroInvoice[] = [];
  for (const invoice of live) {
    const { invoiceID: id, invoiceNumber, total, status, reference } = invoice;
    if (!id || raisedByApp.has(invoice) || anotherPurpose.has(id) || plainlyOtherFee(invoice) || await namesABooking(reference)) continue;
    found.push({ id, number: invoiceNumber || null, totalCents: providerAmountToCents(total), partCredited: isCreditedInPart(invoice), paid: status === Invoice.StatusEnum.PAID });
  }
  return found.sort((left, right) => compareOrdinal(left.id, right.id));
}

/**
 * Saves what the check saw beside a void and did not count, in the transaction that
 * releases the void. Only on a row with no invoice and no mark by hand: any other
 * state stands. Null, where nothing was looked at, clears an old list.
 *
 * It NEVER adds a row. "Age today" billing may read a season row's `createdAt` as the
 * day the member joined (`partSeasonJoin`), so a new one could change their bill. The
 * preview names a member with no row as one it could not check ({@link membersLeftOnVoid}).
 */
export async function saveUncountedBesideVoid(
  tx: Pick<Prisma.TransactionClient, "memberSubscription">,
  { memberId, seasonYear }: { memberId: string; seasonYear: number },
  invoices: readonly UncountedXeroInvoice[] | null,
): Promise<void> {
  await tx.memberSubscription.updateMany({
    where: { memberId, seasonYear, status: "NOT_INVOICED", xeroInvoiceId: null, manuallyMarkedPaidAt: null },
    data: { uncountedXeroInvoices: storedUncountedInvoices(invoices) },
  });
}

/** The warning's words for one member, and for everyone their charge covers. */
export function uncountedInvoiceMessage(
  { memberName, coveredNames, invoices, format }: { memberName: string; coveredNames: readonly string[]; invoices: readonly UncountedXeroInvoice[]; format: ClubFormat },
): string {
  const one = invoices.length === 1;
  const family = coveredNames.length > 1;
  const shown = invoices.map((invoice) =>
    `${invoiceShownAs(invoice)}${invoice.totalCents === null ? "" : ` for ${formatCents(invoice.totalCents, format)}`}${invoice.partCredited ? ", part credited" : ""}, ${invoice.paid ? "paid" : "not fully paid"}`);
  const whose = family ? "the family's subscription" : "their subscription";
  const mixed = new Set(invoices.map(({ paid }) => paid)).size > 1;
  const which = (kind: string) => (one ? "it" : mixed ? `one that is ${kind}` : "one of them");
  const markPaid = family ? `Mark as paid (manual) for everyone this charge covers: ${coveredNames.join(", ")}. Then` : "Mark as paid (manual) on their row, then";
  return [
    `${memberName} has ${one ? "another invoice" : `${invoices.length} other invoices`} in Xero for this season that the app did not count as a subscription: ${shown.join("; ")}.`,
    `Look at ${one ? "it" : "them"} in Xero before you confirm.`,
    ...(invoices.some(({ paid }) => paid) ? [`If ${which("paid")} was ${whose}, use ${markPaid} refresh this preview.`] : []),
    ...(invoices.some(({ paid }) => !paid)
      ? [`If ${which("not fully paid")} is ${whose}, do not bill them again: move it to your usual subscription account in Xero, press Incremental Sync, then refresh this preview.`] : []),
    "If not, carry on.",
  ].join(" ");
}

/** A member as the preview read them: their Xero contact and, if there is one, their row for the season. */
export interface BilledMember { id: string; xeroContactId?: string | null; subscriptions?: readonly UncountedInvoiceRow[] }

/** The key every membership check of a member's season is recorded under in `XeroSyncOperation`. */
export const membershipCheckKey = (memberId: string, seasonYear: number): string =>
  buildXeroIdempotencyKey("member", memberId, "subscription", seasonYear, "fetch", "v1");

/**
 * The billed members with no season row whose last finished check, of the Xero contact
 * they have now, ended on a voided bill with no live one to go on. Read from the check's
 * own record, so a member nobody has checked is never among them.
 */
export async function membersLeftOnVoid(
  db: Pick<Prisma.TransactionClient, "xeroSyncOperation">,
  { seasonYear, entries, members }: { seasonYear: number; entries: readonly SubscriptionBillingPlanEntry[]; members: readonly BilledMember[] },
): Promise<ReadonlySet<string>> {
  const billed = new Set(entries.flatMap(({ coveredMembers }) => coveredMembers.map(({ id }) => id)));
  const noRow = members.filter(({ id, xeroContactId, subscriptions }) => billed.has(id) && xeroContactId && !subscriptions?.length);
  if (noRow.length === 0) return new Set();
  const checks = await db.xeroSyncOperation.findMany({
    where: { correlationKey: { in: noRow.map(({ id }) => membershipCheckKey(id, seasonYear)) }, status: "SUCCEEDED" },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    distinct: ["correlationKey"],
    select: { correlationKey: true, requestPayload: true, responsePayload: true },
  });
  const lastCheck = new Map(checks.map((check) => [check.correlationKey, check]));
  return new Set(noRow.flatMap(({ id, xeroContactId }) => {
    const check = lastCheck.get(membershipCheckKey(id, seasonYear));
    return asRecord(check?.responsePayload)?.voided === true && asRecord(check?.requestPayload)?.xeroContactId === xeroContactId ? [id] : [];
  }));
}

/**
 * What the preview says about the members it is about to bill: one warning each for
 * those with an invoice nobody counted, how many have not been looked at, and who could
 * not be. Somebody with no Xero contact has no invoices to look for, a fee of nothing
 * bills nobody, and while Xero is off there is nothing to go and look at. Only the
 * members a charge COVERS: a family's payer it does not cover is not looked at. One of
 * them who owes nothing under the club's rule (`owesNothing`) is not named as one who
 * could not be checked: a check leaves them "not required" each time, rightly.
 */
export function uncountedInvoiceWarnings(
  { seasonYear, entries, members, format, xeroInvoicingOff = false, leftOnVoid, owesNothing }: {
    seasonYear: number; entries: readonly SubscriptionBillingPlanEntry[]; members: readonly BilledMember[]; format: ClubFormat; xeroInvoicingOff?: boolean;
    leftOnVoid: ReadonlySet<string>; owesNothing: ReadonlySet<string>;
  },
): { warnings: Omit<SubscriptionBillingPlanException, "fingerprint">[]; notChecked: Pick<SubscriptionBillingPreview, "uncheckedForOtherInvoices" | "couldNotCheckForOtherInvoices"> } {
  const byId = new Map(members.filter(({ xeroContactId }) => xeroContactId).map((member) => [member.id, member]));
  const warnings: Omit<SubscriptionBillingPlanException, "fingerprint">[] = [];
  const unchecked = new Set<string>();
  const couldNotCheck = new Map<string, string>();
  for (const entry of entries) {
    if (entry.billingBasis === "NO_INVOICE") continue;
    for (const { id, name } of entry.coveredMembers) {
      const member = byId.get(id);
      if (!member) continue;
      const row = member.subscriptions?.[0];
      const reading = seasonRowReading(row, leftOnVoid.has(id));
      if (reading === "UNCHECKED") unchecked.add(id);
      if (reading === "CANNOT_CHECK" && !owesNothing.has(id)) couldNotCheck.set(id, name);
      const invoices = row ? readUncountedInvoices(row.uncountedXeroInvoices) ?? [] : [];
      if (invoices.length === 0) continue;
      warnings.push({
        code: UNCOUNTED_XERO_INVOICE_CODE,
        message: uncountedInvoiceMessage({ memberName: name, coveredNames: entry.coveredMembers.map((covered) => covered.name), invoices, format }),
        seasonYear, memberId: id, familyGroupId: entry.familyGroupId, membershipTypeId: entry.membershipTypeId,
        subscriptionCategoryId: entry.subscriptionCategoryId ?? null,
        context: { memberId: id, uncountedInvoices: invoices },
      });
    }
  }
  return {
    warnings,
    notChecked: {
      uncheckedForOtherInvoices: xeroInvoicingOff ? 0 : unchecked.size,
      couldNotCheckForOtherInvoices: xeroInvoicingOff ? [] : [...couldNotCheck].map(([memberId, memberName]) => ({ memberId, memberName })),
    },
  };
}

/** {@link uncountedInvoiceWarnings}, with who was left on a voided bill read through the preview's own client. Nobody is looked for while Xero is off. */
export async function readUncountedInvoiceWarnings(
  db: Parameters<typeof membersLeftOnVoid>[0], input: Omit<Parameters<typeof uncountedInvoiceWarnings>[0], "leftOnVoid">,
): Promise<ReturnType<typeof uncountedInvoiceWarnings>> {
  return uncountedInvoiceWarnings({ ...input, leftOnVoid: input.xeroInvoicingOff ? new Set() : await membersLeftOnVoid(db, input) });
}
