import type { Prisma } from "@prisma/client";
import { MEMBER_INVOICE_ROLE, memberInvoiceLinkWhere } from "@/lib/joining-fee-links";
import logger from "@/lib/logger";
import { readPostedJoiningFees } from "@/lib/member-money";
import { isBookingJournalInactive, lockJoiningFeeCharges, resolveSubscriptionMoneyPostingContext, type BookingJournalContext } from "@/lib/member-money/doors";
import { prisma } from "@/lib/prisma";
import { applyChargeInvoicePayments, isVoidedXeroInvoice, readChargeInvoicePayments, type ChargeInvoiceRead } from "@/lib/subscription-xero-receipts";
import { JOINING_FEE_INVOICE_ROLE } from "@/lib/xero-inbound/object-links";
import { asRecord } from "@/lib/xero-json";
import { upsertXeroObjectLink } from "@/lib/xero-sync";

/**
 * A JOINING FEE'S ROW AND ITS ONE LIVE XERO INVOICE (ALP-1394, `INV-MONEY-063`).
 * The row names the invoice; two links repeat it, one on the row for its payments
 * and one on the member, which the app has always kept. Whoever changes any of the
 * three holds the row (`lockJoiningFeeCharges`), after every subscription charge and
 * before any credit, `MemberSubscription` or `Member` row (`INV-LOCK-002`), and no
 * advisory key: no revenue moves (`INV-LOCK-001`).
 */
type Db = Prisma.TransactionClient;

const FEE_MODEL = "MemberJoiningFeeCharge";
export const isJoiningFeeInvoiceRole = (role: string) => role === MEMBER_INVOICE_ROLE || role === JOINING_FEE_INVOICE_ROLE;
const INVOICE_LINKS = { xeroObjectType: "INVOICE", OR: [{ localModel: "Member", role: MEMBER_INVOICE_ROLE }, { localModel: FEE_MODEL, role: JOINING_FEE_INVOICE_ROLE }] } satisfies Prisma.XeroObjectLinkWhereInput;
const INVOICE_OF_LINK = { xeroObjectId: true, xeroObjectNumber: true, xeroObjectUrl: true } as const;
const VOIDED = { path: ["status"], equals: "VOIDED" };

/** Whether a joining fee invoice's link says the app recorded it as voided. */
export const isVoidedLink = (link: { metadata: Prisma.JsonValue }) => asRecord(link.metadata)?.status === "VOIDED";

/** Whether the app recorded this invoice as voided, on any of its links: an earlier release's worker can write one of them afresh. */
const isRecordedVoid = async (tx: Db, invoiceId: string) => await tx.xeroObjectLink.findFirst({ where: { ...INVOICE_LINKS, xeroObjectId: invoiceId, metadata: VOIDED }, select: { id: true } }) !== null;

/** Every link to a voided joining fee invoice, turned off and saying why, so the fee can be invoiced again. Caller holds the fee's row. */
async function retireVoidedInvoice(tx: Db, invoiceId: string): Promise<void> {
  for (const link of await tx.xeroObjectLink.findMany({ where: { ...INVOICE_LINKS, xeroObjectId: invoiceId }, select: { id: true, metadata: true } })) {
    await tx.xeroObjectLink.update({ where: { id: link.id }, data: { active: false, metadata: { ...(asRecord(link.metadata) ?? {}), status: "VOIDED" } as Prisma.JsonObject } });
  }
}

/** An invoice linked to the member, live as far as the app knows, whatever fee it bills: while one is there, none is raised. */
export async function linkedMemberInvoice(db: Pick<Db, "xeroObjectLink">, memberId: string) {
  const links = await db.xeroObjectLink.findMany({ where: memberInvoiceLinkWhere(memberId), select: { ...INVOICE_OF_LINK, metadata: true } });
  return links.find((link) => !isVoidedLink(link)) ?? null;
}

/** What the sender answers, and records as its operation's `reason`, where it found an invoice linked and made none. */
export const INVOICE_ALREADY_LINKED_REASON = "Joining fee invoice already linked for this member.";

/** A merge can leave a member with two fees, and nobody can say which one to invoice. */
export const TWO_JOINING_FEES_MESSAGE = "This member was merged and has two joining fees recorded, so no joining fee invoice was queued.";

export interface JoiningFeeToInvoice {
  id: string;
  /** Null: the member was exempt. */
  chargedCents: number | null;
  twoFees: boolean;
  /** Its invoice already made: the live one, or one this same operation made that was voided before the operation finished. */
  invoice: { xeroObjectId: string; xeroObjectNumber: string | null; xeroObjectUrl: string | null } | null;
  /** In id order: what a new invoice must not be mistaken for. */
  voidedInvoiceIds: string[];
}

/** The fee the sender invoices for this member; null where no row exists, for a fee from before the ledger. */
export async function joiningFeeToInvoice(memberId: string, operationId: string | null): Promise<JoiningFeeToInvoice | null> {
  await prisma.$transaction((tx) => ensureJoiningFeeCharge(tx, memberId));
  const rows = await prisma.memberJoiningFeeCharge.findMany({ where: { memberId }, orderBy: { id: "asc" }, select: { id: true, chargedCents: true, xeroInvoiceId: true } });
  const charged = rows.filter((row) => row.chargedCents !== null);
  const fee = charged.find((row) => row.xeroInvoiceId !== null) ?? charged[0] ?? rows[0];
  if (!fee) return null;
  const links = await prisma.xeroObjectLink.findMany({ where: { localModel: FEE_MODEL, localId: fee.id, role: JOINING_FEE_INVOICE_ROLE }, orderBy: { xeroObjectId: "asc" }, select: { ...INVOICE_OF_LINK, metadata: true } });
  const voided = links.filter(isVoidedLink);
  const made = fee.xeroInvoiceId !== null
    ? links.find((link) => link.xeroObjectId === fee.xeroInvoiceId) ?? { xeroObjectId: fee.xeroInvoiceId, xeroObjectNumber: null, xeroObjectUrl: null }
    : voided.find((link) => operationId !== null && asRecord(link.metadata)?.operationId === operationId) ?? await linkedMemberInvoice(prisma, memberId);
  return {
    id: fee.id, chargedCents: fee.chargedCents, twoFees: fee.xeroInvoiceId === null && charged.length > 1, voidedInvoiceIds: voided.map((link) => link.xeroObjectId),
    invoice: made ? { xeroObjectId: made.xeroObjectId, xeroObjectNumber: made.xeroObjectNumber, xeroObjectUrl: made.xeroObjectUrl } : null,
  };
}

export interface JoiningFeeInvoice { id: string; number: string | null; url: string | null; metadata: Prisma.JsonObject }

/**
 * Name this invoice as the fee's live one, with both links, and turn off any older
 * link. `void`: the app already recorded it as voided, which no later event undoes, so
 * any link to it turned on since is turned off again.
 * `other`: the fee, or another fee, already names a different one; nothing changes.
 */
export async function stampJoiningFeeInvoice(tx: Db, feeId: string, invoice: JoiningFeeInvoice): Promise<"stamped" | "void" | "other"> {
  await lockJoiningFeeCharges(tx, [feeId]);
  const fee = await tx.memberJoiningFeeCharge.findUniqueOrThrow({ where: { id: feeId } });
  if (await isRecordedVoid(tx, invoice.id)) {
    await retireVoidedInvoice(tx, invoice.id);
    return "void";
  }
  const holder = await tx.memberJoiningFeeCharge.findUnique({ where: { xeroInvoiceId: invoice.id }, select: { id: true } });
  if ((fee.xeroInvoiceId !== null && fee.xeroInvoiceId !== invoice.id) || (holder !== null && holder.id !== feeId)) return "other";
  if (fee.xeroInvoiceId === null) await tx.memberJoiningFeeCharge.update({ where: { id: feeId }, data: { xeroInvoiceId: invoice.id, invoiceReadAt: null } });
  // A member a merge left with two fees keeps the other one's links.
  const others = await tx.memberJoiningFeeCharge.findMany({ where: { memberId: fee.memberId, id: { not: feeId }, xeroInvoiceId: { not: null } }, select: { xeroInvoiceId: true } });
  await tx.xeroObjectLink.updateMany({
    where: { ...INVOICE_LINKS, localId: { in: [feeId, fee.memberId] }, active: true, xeroObjectId: { notIn: [invoice.id, ...others.map((other) => other.xeroInvoiceId!)] } }, data: { active: false },
  });
  const link = { xeroObjectType: "INVOICE", xeroObjectId: invoice.id, xeroObjectNumber: invoice.number, xeroObjectUrl: invoice.url, metadata: invoice.metadata };
  await upsertXeroObjectLink({ ...link, localModel: FEE_MODEL, localId: feeId, role: JOINING_FEE_INVOICE_ROLE }, { store: tx });
  // One live link for each member (`XeroObjectLink_entrance_fee_active_unique`): the other fee's keeps it.
  if (others.length === 0) await upsertXeroObjectLink({ ...link, localModel: "Member", localId: fee.memberId, role: MEMBER_INVOICE_ROLE }, { store: tx });
  return "stamped";
}

/** Which of these fees the invoice was made for: the one its own operation names. One that only found it linked names it too, and did not make it: after a merge it can be another member's. */
export async function feeInvoiceWasMadeFor(tx: Pick<Db, "xeroSyncOperation">, feeIds: readonly string[], invoiceId: string): Promise<string | null> {
  const operations = await tx.xeroSyncOperation.findMany({
    where: { localModel: "Member", localId: { in: [...feeIds] }, xeroObjectType: "INVOICE", xeroObjectId: invoiceId }, select: { localId: true, responsePayload: true },
  });
  return operations.find((operation) => asRecord(operation.responsePayload)?.reason !== INVOICE_ALREADY_LINKED_REASON)?.localId ?? null;
}

/**
 * Put right what an earlier release left for this member: a fee in the journal with
 * no row, and an invoice linked to the member that no row names. Every door calls it
 * before it reads the fee, so one charged then is never charged again. A fee the
 * journal does not hold is not guessed at, and an invoice is a fee's only when the
 * operation that made it was for the member that fee was charged to: a merge can
 * leave a member with the link of an older fee beside the row of another.
 */
export async function ensureJoiningFeeCharge(tx: Db, memberId: string): Promise<void> {
  if (!await tx.memberJoiningFeeCharge.findUnique({ where: { id: memberId }, select: { id: true } })) {
    const [posted] = await readPostedJoiningFees(tx, [memberId]);
    if (posted) {
      await tx.memberJoiningFeeCharge.createMany({ skipDuplicates: true, data: [{ id: memberId, memberId, chargedCents: posted.chargedCents, chargedAt: posted.chargedAt, source: "LEDGER" }] });
    }
  }
  const unnamed = await tx.memberJoiningFeeCharge.findMany({ where: { memberId, chargedCents: { not: null }, xeroInvoiceId: null }, select: { id: true } });
  if (unnamed.length === 0) return;
  const [link] = (await tx.xeroObjectLink.findMany({ where: memberInvoiceLinkWhere(memberId) })).filter((one) => !isVoidedLink(one));
  if (!link) return;
  const madeFor = await feeInvoiceWasMadeFor(tx, unnamed.map((fee) => fee.id), link.xeroObjectId);
  // Xero can answer an earlier release's repeated request with the voided invoice, and that worker links it again: the stamp turns it off.
  const feeId = madeFor ?? (await isRecordedVoid(tx, link.xeroObjectId) ? unnamed[0]!.id : null);
  if (feeId) await stampJoiningFeeInvoice(tx, feeId, { id: link.xeroObjectId, number: link.xeroObjectNumber, url: link.xeroObjectUrl, metadata: (asRecord(link.metadata) ?? {}) as Prisma.JsonObject });
}

/** The same, from an invoice Xero named: before its links are read. True when the invoice is a joining fee's. */
export async function repairJoiningFeeOfInvoice(invoiceId: string): Promise<boolean> {
  const named = () => prisma.memberJoiningFeeCharge.findUnique({ where: { xeroInvoiceId: invoiceId }, select: { id: true } });
  if (await named()) return true;
  const link = await prisma.xeroObjectLink.findFirst({ where: { ...INVOICE_LINKS, localModel: "Member", xeroObjectId: invoiceId, active: true }, select: { localId: true } });
  if (!link) return false;
  await prisma.$transaction((tx) => ensureJoiningFeeCharge(tx, link.localId));
  return (await named()) !== null;
}

/**
 * What one whole read of a joining fee's invoice says, in one short transaction
 * after the provider call. The fee is found by the invoice and checked again under
 * its row, so an event about an invoice it no longer names changes nothing.
 * While the journal posts nothing (`journal-activity.ts`) nothing is recorded, and
 * the sweep reads it again later.
 */
export async function recordJoiningFeeInvoice(input: ChargeInvoiceRead): Promise<void> {
  const invoiceId = input.invoice.invoiceID;
  if (!invoiceId) return;
  const fee = await prisma.memberJoiningFeeCharge.findUnique({ where: { xeroInvoiceId: invoiceId }, select: { id: true } });
  if (!fee) return;
  const journal = await resolveSubscriptionMoneyPostingContext();
  if (isBookingJournalInactive(journal)) return;
  await prisma.$transaction((tx) => recordJoiningFeeInvoiceIn(tx, journal, fee.id, input));
}

/**
 * The body of that transaction, which the member-money trial run (#4521) also runs,
 * and rolls back. It takes the fee's row, then reads everything again under it.
 *
 * A void leaves the fee owed once: the payments recorded on THAT invoice are
 * reversed, R19 is not touched, the row stops naming it and both links are turned
 * off, saying why, so the fee can be invoiced again.
 */
export async function recordJoiningFeeInvoiceIn(tx: Db, journal: BookingJournalContext, feeId: string, input: ChargeInvoiceRead): Promise<void> {
  const invoiceId = input.invoice.invoiceID;
  await lockJoiningFeeCharges(tx, [feeId]);
  const held = await tx.memberJoiningFeeCharge.findUnique({ where: { id: feeId }, select: { xeroInvoiceId: true } });
  if (!invoiceId || held?.xeroInvoiceId !== invoiceId) return;
  const read = await readChargeInvoicePayments(tx, "joining-fee", feeId, input);
  if (read) await applyChargeInvoicePayments(tx, journal, read);
  const voided = isVoidedXeroInvoice(input.invoice);
  await tx.memberJoiningFeeCharge.update({ where: { id: feeId }, data: voided ? { xeroInvoiceId: null, invoiceReadAt: null } : { invoiceReadAt: new Date() } });
  if (!voided) return;
  await retireVoidedInvoice(tx, invoiceId);
  logger.info({ feeId, invoiceId }, "A joining fee's invoice was voided in Xero: the fee is owed and can be invoiced again (ALP-1394)");
}
