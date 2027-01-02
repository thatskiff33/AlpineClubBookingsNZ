import type { Prisma, PrismaClient } from "@prisma/client";

/*
 * ALP-1396 (`INV-MONEY-062`): what THIS APP knows about whether another invoice
 * may cover a season row, and whether a voided charge has been replaced. Local
 * reads only, so the money journal's census can share them (`INV-SSOT`). A
 * candidate is never proof: `subscription-void-cover-settle.ts` reads each in Xero.
 */

/** The link role of a live invoice a season row was moved off (`subscription-other-live-invoice.ts`). */
export const OTHER_SUBSCRIPTION_INVOICE_ROLE = "OTHER_SUBSCRIPTION_INVOICE";

/** Every link that names an invoice as a season row's subscription. */
export const seasonInvoiceLink = { localModel: "MemberSubscription", xeroObjectType: "SUBSCRIPTION" } as const;

/** Every other-invoice link: on a season row, whatever the invoice. */
export const otherInvoiceLink = { ...seasonInvoiceLink, role: OTHER_SUBSCRIPTION_INVOICE_ROLE } as const;

type Db = Pick<Prisma.TransactionClient | PrismaClient, "memberSubscription" | "xeroObjectLink" | "membershipSubscriptionCharge">;

/** A bill whose Xero invoice was voided. One billed in the app only, let off when its last member left, never had one. */
export const VOIDED_XERO_BILL = { status: "VOIDED", appOnly: false } as const satisfies Prisma.MembershipSubscriptionChargeWhereInput;

/**
 * ALP-1445: the bills for this season row that were voided in Xero and let go of it, and
 * what their invoices said. Xero's list of the season's invoices leaves such a void out
 * when the bill is dated outside the season, so the membership check asks here as well.
 */
export async function readReleasedVoidedBills(db: Pick<Db, "membershipSubscriptionCharge">, rowId: string) {
  return db.membershipSubscriptionCharge.findMany({
    where: { ...VOIDED_XERO_BILL, coverage: { some: { subscriptionId: rowId, releasedAt: { not: null } } } },
    select: {
      xeroInvoiceId: true, seasonYear: true, coveredMonths: true, chargedAmountCents: true, membershipTypeName: true, subscriptionCategoryName: true, xeroAccountCode: true, xeroItemCode: true,
      components: { select: { chargedAmountCents: true, xeroAccountCode: true, xeroItemCode: true, description: true } },
    },
  });
}

/** Which of these invoices the app recorded as something else, such as a joining fee. */
export async function invoicesOfAnotherPurpose(db: Pick<Db, "xeroObjectLink">, invoiceIds: readonly string[]): Promise<ReadonlySet<string>> {
  if (invoiceIds.length === 0) return new Set();
  const links = await db.xeroObjectLink.findMany({
    where: { xeroObjectId: { in: [...invoiceIds] }, xeroObjectType: "INVOICE", role: { notIn: ["SUBSCRIPTION_INVOICE", "AGE_UP_CREDITED_INVOICE"] } },
    select: { xeroObjectId: true },
  });
  return new Set(links.map((link) => link.xeroObjectId));
}

/**
 * The invoices that may cover each season row in place of a voided charge: the one
 * the row names or was last linked to (a member who becomes exempt has the row cleared,
 * though the invoice still stands) and its active other invoices, less any a void or
 * an officer has retired for that row, any recorded for another purpose, and any the app raised for
 * a charge of its own, a top-up included.
 *
 * An app charge's invoice is judged by who that charge COVERS, never by whose
 * contact it is on: a $300 bill for Ann sent to Sam as billing contact covers
 * nothing of Sam's. One that does cover Sam is a later claim on his row, so it has
 * REPLACED the voided charge (`isReplacedByLaterCharge`): a row has one active claim
 * (unique index), a released claim is never made active again, and a merge refuses
 * two members' rows while the duplicate's has a claim. Billing him again took the
 * old debt out (owner decision, 10 Nov 2026). Where it could not, because a payment
 * was held, the new bill is not in the journal, so clearing the old one would leave
 * Sam owing nothing: the census names it (`PAID_CHARGE_BILLED_AGAIN`).
 */
export async function readCoverCandidates(db: Db, rowIds: readonly string[]): Promise<ReadonlyMap<string, readonly string[]>> {
  const candidates = new Map<string, string[]>(rowIds.map((id) => [id, []]));
  if (rowIds.length === 0) return candidates;
  const rows = await db.memberSubscription.findMany({ where: { id: { in: [...rowIds] }, xeroInvoiceId: { not: null } }, select: { id: true, xeroInvoiceId: true } });
  const links = await db.xeroObjectLink.findMany({ where: { ...seasonInvoiceLink, role: { in: ["SUBSCRIPTION_INVOICE", OTHER_SUBSCRIPTION_INVOICE_ROLE] }, localId: { in: [...rowIds] } }, select: { localId: true, xeroObjectId: true, role: true, active: true } });
  // Moving a row to another invoice retires the link it had; only a void or an officer retires an OTHER one.
  const retired = links.filter((link) => !link.active && link.role === OTHER_SUBSCRIPTION_INVOICE_ROLE);
  const named = [
    ...rows.map((row) => ({ rowId: row.id, invoiceId: row.xeroInvoiceId! })),
    ...links.filter((link) => link.active).map((link) => ({ rowId: link.localId, invoiceId: link.xeroObjectId })),
  ].filter(({ rowId, invoiceId }) => !retired.some((link) => link.localId === rowId && link.xeroObjectId === invoiceId));
  const invoiceIds = [...new Set(named.map(({ invoiceId }) => invoiceId))];
  if (invoiceIds.length === 0) return candidates;
  const anotherPurpose = await invoicesOfAnotherPurpose(db, invoiceIds);
  const ownCharges = new Set([...await invoicesOfAppCharges(db, invoiceIds.map((invoiceID) => ({ invoiceID })))].map(({ invoiceID }) => invoiceID));
  for (const { rowId, invoiceId } of named) {
    const mine = candidates.get(rowId)!;
    if (!anotherPurpose.has(invoiceId) && !ownCharges.has(invoiceId) && !mine.includes(invoiceId)) mine.push(invoiceId);
  }
  return candidates;
}

/** An invoice as far as saying whose it is: Xero's own, or an id or a reference alone. */
export interface NamedInvoice { invoiceID?: string | null; reference?: string | null }

/**
 * Which of these invoices the app raised, or adopted, for a subscription charge: by
 * the id saved on the charge, or by the reference only that charge gives. An id can be
 * missing for good (the charge was closed while Xero was making the invoice) or for a
 * while (Xero's reply was lost). A caller with an id alone asks again once it has read
 * the invoice.
 */
export async function invoicesOfAppCharges<T extends NamedInvoice>(db: Pick<Db, "membershipSubscriptionCharge">, invoices: readonly T[]): Promise<ReadonlySet<T>> {
  const [ids, references] = [invoices.flatMap(({ invoiceID }) => invoiceID || []), invoices.flatMap(({ reference }) => reference || [])];
  if (ids.length + references.length === 0) return new Set();
  const charges = await db.membershipSubscriptionCharge.findMany({
    where: { OR: [{ xeroInvoiceId: { in: ids } }, { invoiceReference: { in: references } }] }, select: { xeroInvoiceId: true, invoiceReference: true },
  });
  const [savedIds, given] = [new Set(charges.map((charge) => charge.xeroInvoiceId)), new Set(charges.map((charge) => charge.invoiceReference))];
  return new Set(invoices.filter(({ invoiceID, reference }) => (invoiceID && savedIds.has(invoiceID)) || (reference && given.has(reference))));
}

/**
 * The newest charge to cover a season row, selected through it: the one a mark made
 * now is recorded on. A row has one active claim at a time and a released one stays
 * released, so the active claim is the newest, then the last to be released.
 */
export const NEWEST_CLAIM = {
  orderBy: [{ releasedAt: { sort: "desc", nulls: "first" } }, { charge: { createdAt: "desc" } }, { chargeId: "desc" }], take: 1, select: { chargeId: true },
} as const satisfies Prisma.MemberSubscription$chargeCoverageArgs;

/** Whether a later charge covers any member this one covered, even one since voided: that bill took this one's place, or its officer was told why not. */
export function isReplacedByLaterCharge(charge: { id: string; coverage: readonly { subscription: { chargeCoverage: readonly { chargeId: string }[] } }[] }): boolean {
  return charge.coverage.some((row) => row.subscription.chargeCoverage[0]?.chargeId !== charge.id);
}
