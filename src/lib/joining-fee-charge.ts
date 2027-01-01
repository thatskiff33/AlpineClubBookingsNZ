import type { MemberJoiningFeeChargeSource, Prisma } from "@prisma/client";
import { JOINING_FEE_EXEMPT_MESSAGE, JOINING_FEE_RECORDED_EXEMPT_MESSAGE } from "@/lib/joining-fee";
import { ensureJoiningFeeCharge, linkedMemberInvoice, stampJoiningFeeInvoice, TWO_JOINING_FEES_MESSAGE, type JoiningFeeInvoice } from "@/lib/joining-fee-invoice";
import { lockJoiningFeeCharges, postJoiningFee, type BookingJournalContext } from "@/lib/member-money/doors";
import { prisma } from "@/lib/prisma";
import { getJoiningFeeTerms, type JoiningFeeTerms } from "@/lib/xero-mappings";

/**
 * What a member's joining fee comes to, resolved once (#4519, Ledger M7;
 * `INV-SSOT`): the invoice queued for it and the debt the money journal records
 * (R19) both take this answer, so they cannot disagree on the fee, the exemption
 * or a fee already invoiced. A fee already charged answers from its own row
 * (ALP-1394, `INV-MONEY-063`): a schedule changed since never reprices it.
 */
export type JoiningFeeCharge =
  /** Its live invoice exists: nothing more is to be billed. */
  | { kind: "already-invoiced" }
  /** Nothing is charged, and why. */
  | { kind: "exempt"; message: string }
  | { kind: "not-configured" }
  /** Nothing is charged or invoiced, and the officer is told why. */
  | { kind: "refused"; message: string }
  | { kind: "owed"; feeAmountCents: number; category: JoiningFeeTerms["category"] };

const AMOUNT_DIFFERS = "This member's joining fee is already recorded at a different amount, so no invoice was queued. Leave the amount blank to invoice the amount recorded.";

export async function resolveJoiningFeeCharge(
  memberId: string,
  options: {
    store: Prisma.TransactionClient | typeof prisma;
    /** An officer's amount in place of the schedule's. It never bills an exempt member. */
    amountCents?: number | null;
    /** Both required with a transaction client; see `getJoiningFeeTerms`. */
    seasonYear?: number;
    asOf?: Date;
  },
): Promise<JoiningFeeCharge> {
  const { store } = options;
  if (store === prisma) await prisma.$transaction((tx) => ensureJoiningFeeCharge(tx, memberId));
  else await ensureJoiningFeeCharge(store, memberId);
  const rows = await store.memberJoiningFeeCharge.findMany({ where: { memberId }, select: { chargedCents: true, xeroInvoiceId: true } });
  const charged = rows.filter((row) => row.chargedCents !== null);
  if (charged.some((row) => row.xeroInvoiceId !== null)) return { kind: "already-invoiced" };
  const readTerms = () => getJoiningFeeTerms(memberId, store, options.seasonYear, options.asOf);
  if (rows.length > 0 && charged.length === 0) return { kind: "exempt", message: (await readTerms()).exempt ? JOINING_FEE_EXEMPT_MESSAGE : JOINING_FEE_RECORDED_EXEMPT_MESSAGE };
  if (charged.length > 1) return { kind: "refused", message: TWO_JOINING_FEES_MESSAGE };
  // An older fee's invoice, which no row names.
  if (await linkedMemberInvoice(store, memberId)) return { kind: "already-invoiced" };
  const terms = await readTerms();
  // Organisations/schools are exempt from joining fees (owner decision,
  // 2026-07-07) — checked before the amount override so an explicitly
  // entered amount can never bill an organisation.
  if (terms.exempt) return { kind: "exempt", message: JOINING_FEE_EXEMPT_MESSAGE };
  const chargedCents = charged[0]?.chargedCents ?? null;
  if (chargedCents !== null && options.amountCents && options.amountCents !== chargedCents) return { kind: "refused", message: AMOUNT_DIFFERS };
  const feeAmountCents = chargedCents ?? options.amountCents ?? terms.amountCents;
  if (!feeAmountCents || feeAmountCents <= 0) return { kind: "not-configured" };
  return { kind: "owed", feeAmountCents, category: terms.category };
}

/**
 * Charge a joining fee: its row, and R19 dated by that row, in the caller's own
 * transaction and whether or not Xero is there to invoice it. Once per member:
 * charging again finds the row. Answers with the fee as it stands, which is not
 * `fee` when another charge committed first, and is what the caller then invoices.
 */
export async function postJoiningFeeCharge(
  tx: Prisma.TransactionClient,
  journal: BookingJournalContext,
  input: { memberId: string; fee: JoiningFeeCharge; actorMemberId: string; source: MemberJoiningFeeChargeSource; seasonYear: number; asOf: Date },
): Promise<JoiningFeeCharge> {
  const { memberId, fee, actorMemberId, source } = input;
  if (fee.kind !== "owed" && fee.kind !== "exempt") return fee;
  const charged = await tx.memberJoiningFeeCharge.count({ where: { memberId } });
  const chargedCents = fee.kind === "owed" ? fee.feeAmountCents : null;
  if (charged === 0 && await chargeRow(tx, journal, { memberId, chargedCents, chargedAt: new Date(), source, actorMemberId })) return fee;
  return resolveJoiningFeeCharge(memberId, { store: tx, amountCents: chargedCents, seasonYear: input.seasonYear, asOf: input.asOf });
}

/** The row and its R19, unless the member already has one: a racing charge is waited for, and its row wins. */
async function chargeRow(tx: Prisma.TransactionClient, journal: BookingJournalContext,
  row: { memberId: string; chargedCents: number | null; chargedAt: Date; source: MemberJoiningFeeChargeSource; actorMemberId: string | null }): Promise<boolean> {
  const { memberId, chargedCents, chargedAt, source, actorMemberId } = row;
  const { count } = await tx.memberJoiningFeeCharge.createMany({ skipDuplicates: true, data: [{ id: memberId, memberId, chargedCents, chargedAt, source, createdByMemberId: actorMemberId }] });
  await lockJoiningFeeCharges(tx, [memberId]);
  if (count === 0) return false;
  await postJoiningFee(tx, journal, { memberId, feeAmountCents: chargedCents, chargedAt, actorMemberId });
  return true;
}

/**
 * The copy-in's door (ALP-1421): one joining fee from before the ledger, at the
 * amount and on the day it was invoiced. In the same transaction the caller then
 * passes its invoice's payments to `applyChargeInvoicePayments`, the body a live
 * read runs. False, and nothing written, for a member who already has a fee.
 */
export async function recordPastJoiningFee(tx: Prisma.TransactionClient, journal: BookingJournalContext,
  input: { memberId: string; chargedCents: number; chargedAt: Date; invoice: JoiningFeeInvoice }): Promise<boolean> {
  await ensureJoiningFeeCharge(tx, input.memberId);
  if (await tx.memberJoiningFeeCharge.count({ where: { memberId: input.memberId } }) > 0) return false;
  if (!await chargeRow(tx, journal, { ...input, source: "HISTORY", actorMemberId: null })) return false;
  const stamped = await stampJoiningFeeInvoice(tx, input.memberId, input.invoice);
  if (stamped !== "stamped") throw new Error(`The invoice of member ${input.memberId}'s past joining fee could not be recorded: it is ${stamped === "void" ? "void" : "another fee's"}`);
  return true;
}
