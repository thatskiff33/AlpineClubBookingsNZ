/**
 * Account-mapping keys the member-money ledger design PROPOSES (#4513, M1),
 * named once so the journal's account chart can point at them. They are
 * NOT settings: none is in `XERO_ACCOUNT_MAPPING_DEFINITIONS`, so none reaches
 * the picker, the API allowlist, the seed, the setup checklist or any other
 * list derived from it. Each is registered as a full definition by the ledger
 * step that first reads it (docs/design/member-money-ledger.md, section 2),
 * and leaves this list in that same change, as `memberReceiptsBankAccount`
 * did for the interim Stripe fee and payout poster (#4997). The list lives
 * apart from the registry (`xero-account-mapping-keys.ts`) so neither can be
 * mistaken for the other.
 */
export const PROPOSED_MEMBER_MONEY_MAPPING_KEYS = [
  "memberReceivable",
  "memberCashAccount",
  "memberCreditLiability",
  "memberRefundPayable",
  "joiningFeeIncome",
  "memberFeesIncome",
  "memberGstPayable",
  "memberExternalControl",
  "memberOpeningControl",
] as const;

export type ProposedMemberMoneyMappingKey =
  (typeof PROPOSED_MEMBER_MONEY_MAPPING_KEYS)[number];
/** Whether a ledger mapping key is still only proposed, not yet a setting (#4520). */
export const isProposedMemberMoneyMappingKey = (key: string): key is ProposedMemberMoneyMappingKey =>
  (PROPOSED_MEMBER_MONEY_MAPPING_KEYS as readonly string[]).includes(key);
