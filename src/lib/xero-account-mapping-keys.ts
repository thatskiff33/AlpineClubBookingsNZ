/**
 * Xero account-mapping keys — the ONE registry (#2717, `INV-SSOT-001`).
 *
 * A `XeroAccountMapping` row is keyed by name, and until #2717 the set of names
 * was spelled out in FOUR places that had to be edited together: the admin
 * picker's key list, its label/description/type-filter records, the
 * `/api/admin/xero/account-mappings` allowlist and zod schema, and the runtime
 * default codes in `xero-mappings.ts`. Adding one key meant four edits and
 * nothing failed if you made three, which is exactly the defect `AGENTS.md` →
 * "Single source of truth" describes: the fix is the move, not a lint rule.
 * Every one of those consumers now derives from the definitions below.
 *
 * `INV-INT-021` is the house rule this file makes structural rather than
 * policed: a new account mapping key names the Xero account classes it accepts
 * (`accepts` is REQUIRED and never empty — a key with no filter cannot be
 * written), declares what it does while unset (`defaultCode`, or a `fallbackKey` naming
 * the mapping that keeps working until a club configures this one), and is
 * surfaced in the Xero setup screen while it is unset. Never a hard failure on
 * upgrade, never a silent default.
 *
 * This module is deliberately pure data — no Prisma, no React — so the server
 * resolver, the API route, the seed and the admin client component can all
 * import it.
 */
import {
  normalizeXeroAccountClass,
  type XeroAccountClass,
} from "@/lib/xero-account-class";

/** One kind of account a key accepts (`INV-INT-021`): a class, or types inside it. */
export type MappingAccountFilter = {
  /**
   * The Xero account CLASS. Class, not type — type has four separate
   * expense-class values and the single field meaning "this is an expense
   * account" is the class. Goodwill is `EXPENSE` because goodwill is a cost the
   * club chose to bear, not a reduction of what it billed (owner, 10 Aug 2026).
   */
  readonly accountClass: XeroAccountClass;
  /**
   * OPTIONAL narrowing WITHIN that class, for a key that wants less than the
   * whole of it — `stripeBankAccount` wants a bank account, which is one type
   * inside class `ASSET`. Every listed type must belong to the declared class;
   * `xero-account-mapping-registry.test.ts` holds that. Omitted, the entry
   * accepts the whole class, which is what a broad question like "an expense
   * account" needs.
   */
  readonly accountTypes?: readonly string[];
};

export type XeroAccountMappingDefinition = {
  /** The `XeroAccountMapping.key` column value. Permanent: rows are keyed by it. */
  readonly key: string;
  /** Admin picker heading. */
  readonly label: string;
  /** Admin picker help text. */
  readonly description: string;
  /**
   * REQUIRED, never empty (`INV-INT-021`): the kinds of Xero account this key
   * accepts. An account is accepted when ANY entry matches it. Most keys have
   * one entry; a key a club may answer either way, such as `hutFeeRefunds`
   * (#5235), lists one entry per class. The picker, the save, configuration
   * import and the setup check all read this one list (`INV-SSOT`).
   */
  readonly accepts: readonly [MappingAccountFilter, ...MappingAccountFilter[]];
  /** Application default when no row exists or the row's code is null. */
  readonly defaultCode: string | null;
  /**
   * The key whose mapping stays in force while THIS key is unset
   * (`INV-INT-021`). Resolution is one hop only — a fallback key may not itself
   * declare one — and the setup screen says so while the fallback is active.
   */
  readonly fallbackKey?: string;
  /**
   * What the setup screen calls the entries this key routes, for the sentence
   * it writes while the fallback is active ("so goodwill entries keep posting
   * to …"). Defaults to a bare "entries", which is true but tells an admin
   * less than it could at no cost.
   */
  readonly unsetEntriesLabel?: string;
  /**
   * For a key with NO fallback that still asks to be decided (`INV-INT-021`'s
   * setup prompt): one sentence saying what the system does while it is unset.
   * The setup checklist and the mapping row both read it, so a treasurer who
   * skipped the row is told on the checklist that a choice is waiting.
   */
  readonly whileUnset?: string;
  /**
   * Whether this key's `itemCode` column is READ at runtime. A Xero Item
   * carries its own account and wins over a line's account code, so an item
   * code set on a key nothing reads it from is not merely inert — on a key that
   * DID read it, it would silently re-route the line. The write path refuses
   * one on a key that does not declare this.
   */
  readonly carriesItemCode?: true;
};

export const DEFAULT_HUT_FEE_ACCOUNT_CODE = "200";

/**
 * Every Xero account type in class REVENUE (owner decision, 28 Nov 2026, on
 * #5235: a revenue mapping accepts sales and other-income accounts as well as
 * plain revenue ones). Listed rather than left as the bare class so that a
 * chart row whose class the snapshot does not carry is still judged by type.
 */
const INCOME_ACCOUNT_TYPES = ["REVENUE", "SALES", "OTHERINCOME"] as const;

export const XERO_ACCOUNT_MAPPING_DEFINITIONS = [
  {
    key: "hutFeesIncome",
    label: "Hut Fees Income",
    description: "Sales account for booking income line items",
    accepts: [{ accountClass: "REVENUE", accountTypes: INCOME_ACCOUNT_TYPES }],
    defaultCode: DEFAULT_HUT_FEE_ACCOUNT_CODE,
    carriesItemCode: true,
  },
  {
    key: "hutFeeRefunds",
    label: "Hut Fee Refunds",
    description:
      "Account for refund credit notes. Choose a revenue account to show refunds as a reduction of hut fee income, or an expense account to show them as a cost.",
    // #5235 (owner request, 18 Nov 2026): a club may record refunds against
    // income or as a cost, so both classes are accepted (`INV-CONFIG-001`). The
    // revenue entry keeps the type narrowing it always had; the expense entry
    // is the whole class, for the reason given on `goodwillWriteOffs` below.
    // Its revenue entry takes every income type, as the other revenue
    // mappings do (owner decision, 28 Nov 2026).
    accepts: [
      { accountClass: "REVENUE", accountTypes: INCOME_ACCOUNT_TYPES },
      { accountClass: "EXPENSE" },
    ],
    defaultCode: DEFAULT_HUT_FEE_ACCOUNT_CODE,
    carriesItemCode: true,
  },
  {
    key: "goodwillWriteOffs",
    label: "Goodwill & Write-Offs",
    description:
      "Expense account for discretionary goodwill — account credit an admin granted, spent on a booking. Keeping it separate from refunds lets the accounts show what the club billed and what it chose not to collect, instead of netting the two together. Credit a member had already paid for is not goodwill and still posts to the refund account.",
    // The WHOLE expense class, with no type narrowing. On the standard New
    // Zealand chart the range a treasurer puts write-offs in is typed
    // OVERHEADS, so narrowing to type EXPENSE would render an empty picker and
    // leave the club on the fallback for ever.
    accepts: [{ accountClass: "EXPENSE" }],
    defaultCode: null,
    fallbackKey: "hutFeeRefunds",
    unsetEntriesLabel: "goodwill entries",
  },
  {
    // Owner decision on #4988 (16 Nov 2026): optional, falling back to
    // `hutFeeRefunds` while unset, so a club that never carried its members'
    // old credit in Xero posts exactly where it did before (`INV-PAY-162`).
    key: "openingCredits",
    label: "Opening Credits",
    description:
      "Liability account for credit brought across from your old system with an opening-credit import, for example a member credits held account. When a member spends that credit on a booking, the Xero credit note line is coded here, so spending it reduces the balance your club already carries in Xero. Leave it unset if the old credit was never recorded in Xero: it then posts to the refund account. Once set, that line is sent with the tax rate mapped to the Exempt tax category, so a GST-registered club maps Exempt first, and the account must be one no other mapping uses. Check the choice with your treasurer or accountant.",
    // The whole liability class: charts name and type this account in more
    // than one way (current liability, or a plain liability).
    accepts: [{ accountClass: "LIABILITY" }],
    defaultCode: null,
    fallbackKey: "hutFeeRefunds",
    unsetEntriesLabel: "spent opening credits",
  },
  {
    key: "stripeBankAccount",
    label: "Stripe Bank Account",
    description: "Bank account used to record Stripe payments",
    // A bank account is one type inside class ASSET; this key wants that type
    // and nothing else, so the narrowing is the whole filter here.
    accepts: [{ accountClass: "ASSET", accountTypes: ["BANK"] }],
    defaultCode: "606",
  },
  {
    key: "bankTransferRefundAccount",
    label: "Bank Transfer Refunds Account",
    description:
      "Bank account a refund the club sends by internet banking is recorded against — the credit-note payment that shows the money leaving. Leave it unset and such a credit note is raised WITHOUT a settling payment, so it stays visibly outstanding in Xero for the treasurer to match to the bank line (#3529). A card refund never reads this: it is recorded against the Stripe bank account only when Stripe reports the refund.",
    accepts: [{ accountClass: "ASSET", accountTypes: ["BANK"] }],
    // No default and NO fallback key, by owner decision (#3529, 20 Sep 2026):
    // Xero records a payment only where the money verifiably moved, and the
    // Stripe account is the one place a bank transfer never came from. The
    // `INV-INT-021` "fallback while unset" for this key is a behaviour rather
    // than an account — the note is raised unsettled — and the description
    // above is the setup prompt that says so.
    defaultCode: null,
    whileUnset:
      "refund credit notes for money sent back by internet banking are raised in Xero without a settling payment, for the treasurer to match to the bank line by hand",
  },
  {
    // #5527 (owner decision F1, 3 Dec 2026): the account the app records a
    // member's own money against when an officer gives it as account credit
    // and says it arrived at the bank. No default and no fallback: the app
    // cannot know which account the money reached, and a receipt recorded
    // against the wrong one is a bank line the treasurer cannot match. Money
    // that arrived by card uses `stripeBankAccount`.
    key: "memberOwnMoneyReceiptAccount",
    label: "Member Money Received at Bank",
    description:
      "Bank account a member's own money arrived in when an officer records it as account credit, for example an overpayment or a payment made twice by internet banking. On approval the app records the receipt in Xero as an overpayment against this account, so the treasurer matches the bank line to that receipt and never creates a second one. Money that arrived by card is recorded against the Stripe bank account instead.",
    accepts: [{ accountClass: "ASSET", accountTypes: ["BANK"] }],
    defaultCode: null,
    whileUnset:
      "account credit for a member's own money that arrived at the bank cannot be requested, because the app has no account to record the receipt against",
  },
  {
    key: "stripeFees",
    label: "Stripe Fees",
    description: "Expense account for Stripe transaction fees (optional)",
    // The WHOLE expense class (owner decision, 29 Nov 2026, #5567), as
    // `goodwillWriteOffs` has it and for the same reason: charts type the
    // account a club books card fees to, such as Bank Fees, as OVERHEADS.
    accepts: [{ accountClass: "EXPENSE" }],
    defaultCode: null,
  },
  {
    // #4520 (follow-up to #5777): the GST Stripe adds to its fee, when the club
    // posts that tax separately from the fee. Optional, and not asked for while
    // unset: the default treatment never posts to it, and the clearing report
    // says so. A club that does post it separately picks the GST account its
    // adviser names, which charts type as a current liability or, less often,
    // a current asset. Not the bank.
    key: "stripeFeeInputGst",
    label: "GST on Stripe fees",
    description:
      "The GST account for the tax Stripe adds to its fee, when the club records that tax separately from the fee. Ask the club's adviser which account. Leave it unset while that tax stays inside the Stripe fees expense.",
    accepts: [{ accountClass: "LIABILITY" }, { accountClass: "ASSET", accountTypes: ["CURRENT"] }],
    defaultCode: null,
  },
  {
    key: "subscriptionIncome",
    label: "Subscription Income",
    description: "Account code used to detect Annual Membership Fee invoices",
    accepts: [{ accountClass: "REVENUE", accountTypes: INCOME_ACCOUNT_TYPES }],
    defaultCode: "203",
    carriesItemCode: true,
  },
  {
    key: "membershipCancellationCredit",
    label: "Membership Cancellation Credits",
    description:
      "Credit note account and item used to reverse unpaid Annual Membership Fee invoices when membership cancellation is approved",
    accepts: [{ accountClass: "REVENUE", accountTypes: INCOME_ACCOUNT_TYPES }],
    defaultCode: "203",
    carriesItemCode: true,
  },
  {
    // #5190 PR 3, owner decision 29 Nov 2026: its own mapping, no longer the
    // cancellation credits account. Optional, falling back to Subscription
    // Income while unset, so a club that never sets it credits an age-up back
    // to the account its season invoice was coded to.
    key: "ageUpCredit",
    label: "Age-up Credits",
    description:
      "Credit note account and item for a member's mid-season move to a cheaper or free age group under the \"Age today\" subscription rule: the part-season difference credited against their season invoice, or to their account. Leave it unset to post these credits to the Subscription Income account.",
    accepts: [{ accountClass: "REVENUE", accountTypes: INCOME_ACCOUNT_TYPES }],
    defaultCode: null,
    fallbackKey: "subscriptionIncome",
    unsetEntriesLabel: "age-up credits",
    carriesItemCode: true,
  },
] as const satisfies readonly XeroAccountMappingDefinition[];

export type AccountMappingKey =
  (typeof XERO_ACCOUNT_MAPPING_DEFINITIONS)[number]["key"];

/**
 * Account-mapping keys the member-money ledger design PROPOSES (#4513, M1),
 * named once so the journal's account chart can point at them. They are
 * NOT settings: none is in `XERO_ACCOUNT_MAPPING_DEFINITIONS`, so none reaches
 * the picker, the API allowlist, the seed, the setup checklist or any other
 * list derived from it. Each is registered as a full definition by the ledger
 * step that first reads it (docs/design/member-money-ledger.md, section 2),
 * and leaves this list in that same change.
 */
export const PROPOSED_MEMBER_MONEY_MAPPING_KEYS = [
  "memberReceivable",
  "memberReceiptsBankAccount",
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

/**
 * Keys on the same table that carry ONLY an item code — they select a Xero
 * Item, never an account, so `INV-INT-021`'s account-type filter does not
 * apply to them. `entranceFeeAmountCents` is deliberately absent (#1931, E5):
 * the legacy flat joining-fee amount is not read at runtime, so exposing it as
 * writable would accept edits that silently do nothing.
 */
export const XERO_ITEM_ONLY_MAPPING_DEFINITIONS = [
  {
    key: "hutFeeItem",
    label: "Hut Fee Item",
    description: "Xero Item for hut fee invoice line items",
  },
  {
    key: "hutFeeRefundItem",
    label: "Hut Fee Refund Item",
    description: "Xero Item for refund credit note line items",
  },
  {
    key: "entranceFeeItem",
    label: "Joining Fee Item",
    description: "Xero Item for joining fee invoice line items",
  },
] as const;

export type ItemOnlyMappingKey =
  (typeof XERO_ITEM_ONLY_MAPPING_DEFINITIONS)[number]["key"];

/** Every key the admin may write through `/api/admin/xero/account-mappings`. */
export type XeroMappingWritableKey = AccountMappingKey | ItemOnlyMappingKey;

/**
 * The Opening Credits mapping's key (#4988), spelt once for every rule about
 * it: which minted line is Exempt, which share an opening credit posts to, and
 * what the settings screens refuse (`INV-PAY-162`, `INV-SSOT`).
 */
export const OPENING_CREDITS_MAPPING_KEY = "openingCredits" satisfies AccountMappingKey;

/** The Age-up Credits mapping's key (#5190 PR 3): the age-up credit note and its lot's note. */
export const AGE_UP_CREDIT_MAPPING_KEY = "ageUpCredit" satisfies AccountMappingKey;

export const ACCOUNT_MAPPING_KEYS: readonly AccountMappingKey[] =
  XERO_ACCOUNT_MAPPING_DEFINITIONS.map((definition) => definition.key);

export const XERO_MAPPING_WRITABLE_KEYS: readonly XeroMappingWritableKey[] = [
  ...ACCOUNT_MAPPING_KEYS,
  ...XERO_ITEM_ONLY_MAPPING_DEFINITIONS.map((definition) => definition.key),
];

function byKey<Definition extends { key: string }, Value>(
  definitions: readonly Definition[],
  read: (definition: Definition) => Value,
): Record<string, Value> {
  return Object.fromEntries(
    definitions.map((definition) => [definition.key, read(definition)]),
  );
}

/** Picker headings, account and item-only keys alike. */
export const MAPPING_LABELS: Record<string, string> = {
  ...byKey(XERO_ACCOUNT_MAPPING_DEFINITIONS, (d) => d.label),
  ...byKey(XERO_ITEM_ONLY_MAPPING_DEFINITIONS, (d) => d.label),
};

export const MAPPING_DESCRIPTIONS: Record<string, string> = {
  ...byKey(XERO_ACCOUNT_MAPPING_DEFINITIONS, (d) => d.description),
  ...byKey(XERO_ITEM_ONLY_MAPPING_DEFINITIONS, (d) => d.description),
};

/** `INV-INT-021`: the kinds of account each key accepts, any one of which matches. */
export const MAPPING_ACCOUNT_FILTERS: Record<
  AccountMappingKey,
  readonly MappingAccountFilter[]
> = byKey(
  XERO_ACCOUNT_MAPPING_DEFINITIONS,
  (d): readonly MappingAccountFilter[] => d.accepts,
) as Record<AccountMappingKey, readonly MappingAccountFilter[]>;

/** What the setup screen calls this key's entries while its fallback is live. */
export function describeMappingUnsetEntries(key: AccountMappingKey): string {
  return MAPPING_UNSET_ENTRY_LABELS[key] ?? "entries";
}

/**
 * `INV-INT-021`: every key that is ASKING to be decided while unset — one with
 * a registered fallback (entries keep posting somewhere else) or one that
 * declares `whileUnset` (the system does something the treasurer should know
 * about). The setup checklist reads this list, not the fallback map, so a key
 * of the second kind is surfaced without anybody remembering to add it.
 */
export const ACCOUNT_MAPPING_KEYS_ASKING_WHILE_UNSET: readonly AccountMappingKey[] =
  XERO_ACCOUNT_MAPPING_DEFINITIONS.filter(
    (definition) => "fallbackKey" in definition || "whileUnset" in definition,
  ).map((definition) => definition.key);

/**
 * The key's OWN while-unset sentence, or null for a key that declares none —
 * the mapping row shows it beside an unset key the way it shows the fallback
 * notice, and must not invent one for a key that simply has a default.
 */
export function describeMappingOwnWhileUnset(key: AccountMappingKey): string | null {
  return MAPPING_WHILE_UNSET[key] ?? null;
}

const MAPPING_WHILE_UNSET: Record<string, string | undefined> = byKey(
  XERO_ACCOUNT_MAPPING_DEFINITIONS,
  (d) => ("whileUnset" in d ? d.whileUnset : undefined),
);

/**
 * The word the setup screen uses for the kind of account a key wants — "bank",
 * "revenue", "expense", or "revenue or expense" for a key that accepts two
 * classes. An entry narrowed to one type is named by that type, because that
 * is what an admin is being asked to pick; an entry that accepts a whole class
 * is named by the class.
 */
export function describeMappingAccountFilter(key: AccountMappingKey): string {
  const nouns = MAPPING_ACCOUNT_FILTERS[key].map((filter) => {
    const narrowed =
      filter.accountTypes?.length === 1 ? filter.accountTypes[0] : null;
    return (narrowed ?? filter.accountClass).toLowerCase();
  });
  return [...new Set(nouns)].join(" or ");
}

const MAPPING_UNSET_ENTRY_LABELS: Record<string, string | undefined> = byKey(
  XERO_ACCOUNT_MAPPING_DEFINITIONS,
  (d) => ("unsetEntriesLabel" in d ? d.unsetEntriesLabel : undefined),
);

/** Application default code per key — `null` for an optional mapping. */
export const ACCOUNT_MAPPING_DEFAULTS: Record<string, string | null> = byKey(
  XERO_ACCOUNT_MAPPING_DEFINITIONS,
  (d) => d.defaultCode,
);

/** `INV-INT-021`: the mapping that stays in force while a key is unset. */
export const ACCOUNT_MAPPING_FALLBACK_KEYS: Readonly<
  Partial<Record<AccountMappingKey, AccountMappingKey>>
> = Object.fromEntries(
  XERO_ACCOUNT_MAPPING_DEFINITIONS.filter(
    (definition): definition is (typeof definition) & { fallbackKey: string } =>
      "fallbackKey" in definition,
  ).map((definition) => [definition.key, definition.fallbackKey]),
);

/** What a chart row must carry for a key's filter to judge it. */
type FilterableAccount = { type: string; class?: string | null };

/**
 * How one accepted-account entry reads one chart row.
 *
 * It matches on the account's CLASS — the one field that means "this is an
 * expense account", and the same field the finance reports classify by (see
 * `xero-account-class.ts`). A chart row whose class the snapshot does not carry
 * still answers the narrower TYPE question, so an entry that declares its types
 * keeps matching exactly the accounts it matched before #2717 even then; an
 * entry that asks the broad class question cannot tell, and says so rather than
 * guess.
 */
function filterVerdict(
  filter: MappingAccountFilter,
  account: FilterableAccount,
): "match" | "mismatch" | "unknown" {
  const typeMatches =
    filter.accountTypes == null || filter.accountTypes.includes(account.type);
  const accountClass = normalizeXeroAccountClass(account.class);
  if (accountClass) {
    return accountClass === filter.accountClass && typeMatches ? "match" : "mismatch";
  }
  if (filter.accountTypes == null) return "unknown";
  return typeMatches ? "match" : "mismatch";
}

/**
 * The class of the entry an account matched for `key`, or `null` when the key
 * does not accept the account (`INV-INT-021`). The picker groups a two-class
 * key's accounts under this, so the heading an account sits under and the rule
 * that let it in cannot disagree.
 */
function mappingAccountClassFor(
  key: AccountMappingKey,
  account: FilterableAccount,
): XeroAccountClass | null {
  const matched = MAPPING_ACCOUNT_FILTERS[key].find(
    (filter) => filterVerdict(filter, account) === "match",
  );
  return matched?.accountClass ?? null;
}

/**
 * The accounts a key's picker may offer (`INV-INT-021`): those ANY of its
 * accepted entries matches.
 *
 * The filter lives here rather than inline in the picker so "goodwill offers
 * expense accounts only" is a fact one unit test can hold, and so a picker
 * cannot come to filter on anything other than the key's declared filter. A row
 * no entry can judge (no class, and the entry asks the class question) is
 * dropped rather than guessed at.
 */
export function accountsForMappingKey<Account extends FilterableAccount>(
  key: AccountMappingKey,
  accounts: readonly Account[],
): Account[] {
  return accounts.filter((account) => mappingAccountClassFor(key, account) != null);
}

/** One block of a key's picker: the accounts it offers that share a class. */
export interface MappingAccountGroup<Account> {
  accountClass: XeroAccountClass;
  /**
   * "Revenue accounts", "Expense accounts": the heading the block sits under,
   * or `null` for a key that accepts one class, whose picker is one plain list.
   */
  heading: string | null;
  accounts: Account[];
}

/**
 * `accountsForMappingKey`, arranged for the picker (#5235): one block per class
 * the key accepts, in the order the registry declares them, each account in the
 * block of the entry that let it in. A class with no account in the chart has
 * no block. The blocks together are exactly `accountsForMappingKey`.
 */
export function groupAccountsForMappingKey<Account extends FilterableAccount>(
  key: AccountMappingKey,
  accounts: readonly Account[],
): MappingAccountGroup<Account>[] {
  const classes = [...new Set(MAPPING_ACCOUNT_FILTERS[key].map((filter) => filter.accountClass))];
  return classes
    .map((accountClass) => ({
      accountClass,
      heading:
        classes.length > 1
          ? `${accountClass[0]}${accountClass.slice(1).toLowerCase()} accounts`
          : null,
      accounts: accounts.filter((account) => mappingAccountClassFor(key, account) === accountClass),
    }))
    .filter((group) => group.accounts.length > 0);
}

/** "a revenue" / "an expense": the article the notices put before an account noun. */
export function withIndefiniteArticle(noun: string): string {
  return `${/^[aeiou]/i.test(noun) ? "an" : "a"} ${noun}`;
}

/**
 * Why `code` may not be saved on `key`, or `null` when it may (#5235; owner
 * decision of 22 Nov 2026: the class is checked on save, not only in the
 * picker). The account-mappings API, configuration import and the setup check
 * all ask this one question, of the same registry entries the picker filters
 * by (`INV-INT-021`, `INV-SSOT`).
 *
 * It answers from the chart of accounts the caller already holds, and refuses
 * only what that chart PROVES is the wrong kind of account. With no chart, a
 * code the chart does not list, or a row whose class the snapshot does not
 * carry, this question has nothing to judge. The writers ask more: they fetch
 * a fresh chart and refuse an unlisted code (`changedCodeRefusals`, owner
 * decision of 28 Nov 2026).
 *
 * The sentence names the mapping, never the account code: the mapping screen
 * reads a bare "403" in a refusal as "not permitted", and an account can carry
 * that code.
 */
export function mappingCodeClassViolation(
  key: AccountMappingKey,
  code: string | null | undefined,
  chart: readonly (FilterableAccount & { code: string })[] | null | undefined,
): string | null {
  const wanted = normalizeMappingCode(code);
  if (wanted == null || chart == null) return null;
  const account = chart.find((row) => normalizeMappingCode(row.code) === wanted);
  if (!account) return null;
  const verdicts = MAPPING_ACCOUNT_FILTERS[key].map((filter) =>
    filterVerdict(filter, account),
  );
  if (verdicts.includes("match") || verdicts.includes("unknown")) return null;

  const accountClass = normalizeXeroAccountClass(account.class);
  // An account of an accepted class that still fails is the wrong TYPE inside
  // it, so naming its class would read as a contradiction.
  const classIsAccepted = MAPPING_ACCOUNT_FILTERS[key].some(
    (filter) => filter.accountClass === accountClass,
  );
  const actual =
    accountClass && !classIsAccepted
      ? `${withIndefiniteArticle(accountClass.toLowerCase())} account`
      : `an account of type ${account.type}`;
  return (
    `${MAPPING_LABELS[key]} needs ${withIndefiniteArticle(describeMappingAccountFilter(key))} account, ` +
    `and the code chosen for it is ${actual} in the connected Xero organisation.`
  );
}

/**
 * Whether `chart` is known and does not list `code` (#5235 review). The chart
 * holds the connected organisation's ACTIVE accounts only, so an archived or
 * deleted account is simply absent. Null code or no chart: false, there is
 * nothing to say.
 */
export function mappingCodeMissingFromChart(
  code: string | null | undefined,
  chart: readonly { code: string }[] | null | undefined,
): boolean {
  const wanted = normalizeMappingCode(code);
  if (wanted == null || chart == null) return false;
  return !chart.some((row) => normalizeMappingCode(row.code) === wanted);
}

/**
 * Why a code the save is asked to set may not be saved because the chart does
 * not list it (owner decision, 28 Nov 2026: the save refuses an account it
 * cannot place). Names the mapping, never the code, as
 * `mappingCodeClassViolation` does.
 */
export function mappingCodeUnlistedRefusal(key: AccountMappingKey): string {
  return `The code chosen for ${MAPPING_LABELS[key]} is not an active account in the connected Xero organisation; refresh the chart of accounts and choose again.`;
}

/**
 * A stored mapping code, or `null` when there is not one (#2717).
 *
 * BLANK IS NOT A CHOICE. A row whose code is an empty string used to read as
 * explicitly configured, which disengaged the fallback and sent an empty
 * `accountCode` to Xero — which rejects it, so the outbox retried for ever.
 * That was true of every key; normalising here fixes all of them at once, and
 * repairs rows already stored that way rather than only new writes.
 */
export function normalizeMappingCode(
  code: string | null | undefined,
): string | null {
  const trimmed = code?.trim();
  return trimmed ? trimmed : null;
}

/** A key's code in force: stored unless blank, else its default (#2717; one rule for resolver and report, #4520). */
export const resolveMappingCode = (key: string, stored: string | null | undefined): string | null =>
  normalizeMappingCode(stored) ?? ACCOUNT_MAPPING_DEFAULTS[key] ?? null;

/**
 * The ONE definition of "this club chose this code" (#2717, `INV-INT-021`).
 *
 * A row with no usable code is a row the club has not decided — the mapping
 * then resolves from the application default, or from the key's registered
 * fallback. The runtime resolver, the account-mappings API and the Xero setup
 * screen all call this, so nobody re-derives configuredness from a null check
 * of their own. It lives in this pure module rather than beside the resolver so
 * the admin picker, which cannot import the database client, can call it on the
 * code an officer has STAGED — a server-sent flag would describe the saved code
 * instead, and go stale the moment the officer typed.
 */
export function isCodeExplicitlyConfigured(
  row: { code: string | null } | null | undefined,
): boolean {
  return normalizeMappingCode(row?.code) != null;
}

/** Every writable key whose `itemCode` column is read at runtime. */
const ITEM_BEARING_KEYS: ReadonlySet<string> = new Set<string>([
  ...XERO_ACCOUNT_MAPPING_DEFINITIONS.filter(
    (definition) => "carriesItemCode" in definition,
  ).map((definition) => definition.key),
  ...XERO_ITEM_ONLY_MAPPING_DEFINITIONS.map((definition) => definition.key),
]);

const ITEM_ONLY_KEYS: ReadonlySet<string> = new Set<string>(
  XERO_ITEM_ONLY_MAPPING_DEFINITIONS.map((definition) => definition.key),
);

/**
 * Why a write to one mapping key is not allowed, or `null` when it is (#2717).
 *
 * The registry says which keys hold an ACCOUNT code and which hold an ITEM
 * code, so the write path can refuse the mix-up instead of storing an edit that
 * silently does nothing — the same reason `entranceFeeAmountCents` is not
 * writable at all (#1931, E5). The goodwill key is the case that forced it: an
 * item code set there while its account code was unset was discarded whole,
 * because the resolver returns the FALLBACK key's resolution verbatim.
 *
 * It judges VALUES, never the account behind them. Whether a code names the
 * right kind of account needs the chart of accounts, and is
 * `mappingCodeClassViolation`'s question.
 */
export function mappingWriteViolation(
  key: string,
  write: { code?: string | null; itemCode?: string | null },
): string | null {
  if (!(XERO_MAPPING_WRITABLE_KEYS as readonly string[]).includes(key)) {
    return `${key} is not a Xero mapping key`;
  }
  if (normalizeMappingCode(write.code) != null && ITEM_ONLY_KEYS.has(key)) {
    return `${key} selects a Xero Item, not an account: an account code set here is never read`;
  }
  if (normalizeMappingCode(write.itemCode) != null && !ITEM_BEARING_KEYS.has(key)) {
    return `${key} does not carry a Xero Item code: one set here is never read`;
  }
  return null;
}

export function isAccountMappingKey(key: string): key is AccountMappingKey {
  return (ACCOUNT_MAPPING_KEYS as readonly string[]).includes(key);
}

/**
 * Which mapping's code is actually in force for `key` — the ONE place that
 * decides it (`INV-INT-021`). The runtime resolver and the Xero setup screen
 * both call this, so neither re-derives "are we falling back?" from a null
 * code: the answer is driven by `codeExplicitlyConfigured`, the canonical flag
 * that says this club CHOSE a code rather than inheriting one.
 *
 * One hop, never a chain: a fallback key's own fallback is not consulted, and
 * `xero-account-mapping-registry.test.ts` fails a definition that would need it.
 */
export function resolveAccountMappingSource(
  key: AccountMappingKey,
  codeExplicitlyConfigured: boolean,
): { sourceKey: AccountMappingKey; usingFallback: boolean } {
  if (codeExplicitlyConfigured) return { sourceKey: key, usingFallback: false };
  const fallbackKey = ACCOUNT_MAPPING_FALLBACK_KEYS[key];
  if (!fallbackKey) return { sourceKey: key, usingFallback: false };
  return { sourceKey: fallbackKey, usingFallback: true };
}
