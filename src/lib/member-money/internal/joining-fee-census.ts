import type { Prisma } from "@prisma/client";
import { memberInvoiceLinkWhere } from "../../joining-fee-links";
import { journalStandingOfCharges } from "./charge-standing";
import { listJoiningFeesWithoutRow, readPostedJoiningFees } from "./joining-fee-read";
import type { ChargePosition, SubscriptionCensus } from "./subscription-census";
import { receiptsOfCharges, retiredPaymentIds } from "./subscription-receipt-read";

/**
 * JOINING FEES IN THE SUBSCRIPTION CENSUS (ALP-1394, `INV-MONEY-063`): each fee's row
 * against its journal. `chargeId` is the fee's id, the member first charged.
 *
 * FAULTS. `JOINING_FEE_WITHOUT_EVENT`: a row with no R19. `JOINING_FEE_AMOUNT_DRIFT`:
 * R19 is not the row's amount, or no longer stands. `JOINING_FEE_INVOICE_DRIFT`: its
 * live invoice was raised for another amount, by an earlier release; `cents` is the
 * difference. `DELETED_PAYMENT_STANDS`, as for a subscription.
 *
 * `onlyFeeIds`: these fees' members and nobody else (`readSubscriptionCensus`'s `only`).
 *
 * INFORMATION. `JOINING_FEE_INVOICE_UNNAMED`: its row names no invoice, while its member
 * has one linked that no fee names, so a payment on it may not be counted: an operation
 * an earlier release ran twice, or an older invoice a merge brought.
 * `JOINING_FEE_WITHOUT_ROW`: an earlier release charged it, and its row is
 * made when the app next meets it; one that only says exempt is not listed. `TWO_JOINING_FEES`: a merge left its member with
 * more than one, each listed. `CASH_HELD`, as for a subscription.
 */
export async function readJoiningFeeCensus(tx: Prisma.TransactionClient, onlyFeeIds?: readonly string[]): Promise<Pick<SubscriptionCensus, "faults" | "information">> {
  const faults: SubscriptionCensus["faults"] = [];
  const information: SubscriptionCensus["information"] = [];
  const finding = <Kind>(kind: Kind, chargeId: string, cents: number) => ({ kind, chargeId, seasonYear: null, cents });
  // Every fee of the members named: a member with two is judged by both.
  const members = onlyFeeIds && await tx.memberJoiningFeeCharge.findMany({ where: { id: { in: [...onlyFeeIds] } }, select: { memberId: true } });
  const fees = await tx.memberJoiningFeeCharge.findMany({
    ...(members ? { where: { memberId: { in: members.map((fee) => fee.memberId) } } } : {}), orderBy: { id: "asc" }, select: { id: true, memberId: true, chargedCents: true, xeroInvoiceId: true },
  });
  const ids = fees.map((fee) => fee.id);
  const posted = new Map((await readPostedJoiningFees(tx, ids)).map((fee) => [fee.feeId, fee]));
  const standing = await journalStandingOfCharges(tx, ids);
  const receipts = await receiptsOfCharges(tx, ids);
  const deleted = await retiredPaymentIds(tx, "MemberJoiningFeeCharge", ids);
  const links = await tx.xeroObjectLink.findMany({ where: { localModel: "MemberJoiningFeeCharge", localId: { in: ids }, xeroObjectType: "INVOICE", active: true }, select: { localId: true, xeroObjectId: true, metadata: true } });
  const named = new Set(fees.map((fee) => fee.xeroInvoiceId));
  const unnamed = fees.filter((fee) => fee.chargedCents !== null && fee.xeroInvoiceId === null);
  const loose = (await tx.xeroObjectLink.findMany({
    where: memberInvoiceLinkWhere({ in: unnamed.map((fee) => fee.memberId) }), select: { localId: true, xeroObjectId: true },
  })).filter((one) => !named.has(one.xeroObjectId));
  for (const fee of unnamed) if (loose.some((one) => one.localId === fee.memberId)) information.push(finding("JOINING_FEE_INVOICE_UNNAMED", fee.id, fee.chargedCents!));
  for (const fee of fees) {
    const charged = fee.chargedCents ?? 0;
    const event = posted.get(fee.id);
    if (!event) faults.push(finding("JOINING_FEE_WITHOUT_EVENT", fee.id, charged));
    else if (event.chargedCents !== fee.chargedCents || (charged > 0 && !standing.get(fee.id)?.stands)) faults.push(finding("JOINING_FEE_AMOUNT_DRIFT", fee.id, charged - (event.chargedCents ?? 0)));
    const link = links.find((one) => one.localId === fee.id && one.xeroObjectId === fee.xeroInvoiceId);
    const billed = (link?.metadata as { feeAmountCents?: unknown } | null | undefined)?.feeAmountCents;
    if (typeof billed === "number" && billed !== charged) faults.push(finding("JOINING_FEE_INVOICE_DRIFT", fee.id, billed - charged));
    const mine = receipts.filter((receipt) => receipt.chargeId === fee.id);
    for (const receipt of mine) if (deleted.has(receipt.eventKey.split(":").at(-1)!)) faults.push(finding("DELETED_PAYMENT_STANDS", fee.id, receipt.amountCents));
    const held = mine.reduce((sum, receipt) => sum + receipt.amountCents - receipt.appliedCents, 0);
    if (held > 0) information.push(finding("CASH_HELD", fee.id, held));
    if (charged > 0 && fees.some((other) => other.id !== fee.id && other.memberId === fee.memberId && other.chargedCents !== null)) information.push(finding("TWO_JOINING_FEES", fee.id, charged));
  }
  // Journal-wide, so not part of a look at a few fees.
  for (const missing of onlyFeeIds ? [] : await readPostedJoiningFees(tx, await listJoiningFeesWithoutRow(tx))) {
    if (missing.chargedCents !== null) information.push(finding("JOINING_FEE_WITHOUT_ROW", missing.feeId, missing.chargedCents));
  }
  return { faults, information };
}

/** What the journal holds for one joining fee, as `readChargePositions` says it of a subscription charge. */
export async function readJoiningFeePosition(tx: Prisma.TransactionClient, feeId: string): Promise<ChargePosition> {
  const [posted] = await readPostedJoiningFees(tx, [feeId]);
  const stands = (await journalStandingOfCharges(tx, [feeId])).get(feeId)?.stands ?? false;
  const receipts = await receiptsOfCharges(tx, [feeId]);
  return {
    chargeId: feeId, billedCents: posted ? posted.chargedCents ?? 0 : null, liveCents: stands ? posted?.chargedCents ?? 0 : 0,
    receivedCents: receipts.reduce((sum, receipt) => sum + receipt.amountCents, 0), appliedCents: receipts.reduce((sum, receipt) => sum + receipt.appliedCents, 0),
  };
}
