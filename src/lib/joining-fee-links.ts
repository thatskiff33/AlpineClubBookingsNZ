/**
 * The link a joining fee's invoice has always left on the member it bills (ALP-1394, `INV-MONEY-063`).
 * Its own module, with no client and no journal in it, so the census inside `member-money` and the
 * writers outside it read the one definition (`INV-SSOT`).
 */
export const MEMBER_INVOICE_ROLE = "ENTRANCE_FEE_INVOICE";

/** A member's own live joining fee invoice links. */
export const memberInvoiceLinkWhere = (memberId: string | { in: string[] }) => ({ localModel: "Member", localId: memberId, xeroObjectType: "INVOICE", role: MEMBER_INVOICE_ROLE, active: true });
