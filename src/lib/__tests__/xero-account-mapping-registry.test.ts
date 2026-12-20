/**
 * `INV-INT-021` — the house rule for Xero account mapping keys (#2717).
 *
 * A new mapping key names the Xero account classes it accepts, says what
 * it does while unset, and is surfaced in the Xero setup screen until a club
 * configures it. This file pins all three, plus the one-hop fallback resolution
 * both the runtime resolver and the setup screen share.
 *
 * It deliberately tests the REGISTRY rather than any one key: the point of
 * #2717 was to stop the key set being spelled out in four places that could
 * drift apart, so the guard is that every consumer's view of a key is total.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => {
  const rows = new Map<string, { code: string | null; itemCode: string | null }>();
  return {
    rows,
    prismaStub: {
      xeroAccountMapping: {
        findUnique: async ({ where }: { where: { key: string } }) =>
          rows.get(where.key) ?? null,
      },
    },
  };
});

vi.mock("@/lib/prisma", () => ({ prisma: h.prismaStub }));

import {
  ACCOUNT_MAPPING_DEFAULTS,
  ACCOUNT_MAPPING_FALLBACK_KEYS,
  ACCOUNT_MAPPING_KEYS,
  ACCOUNT_MAPPING_KEYS_ASKING_WHILE_UNSET,
  accountsForMappingKey,
  MAPPING_DESCRIPTIONS,
  MAPPING_LABELS,
  describeMappingAccountFilter,
  describeMappingOwnWhileUnset,
  groupAccountsForMappingKey,
  mappingCodeClassViolation,
  MAPPING_ACCOUNT_FILTERS,
  XERO_ACCOUNT_MAPPING_DEFINITIONS,
  XERO_ITEM_ONLY_MAPPING_DEFINITIONS,
  XERO_MAPPING_WRITABLE_KEYS,
  isAccountMappingKey,
  mappingWriteViolation,
  normalizeMappingCode,
  resolveAccountMappingSource,
  type AccountMappingKey,
  type MappingAccountFilter,
} from "@/lib/xero-account-mapping-keys";
import {
  XERO_ACCOUNT_CLASSES,
  normalizeXeroAccountClass,
} from "@/lib/xero-account-class";
import {
  getResolvedAccountMapping,
  getResolvedAccountMappingWithFallback,
  isCodeExplicitlyConfigured,
} from "@/lib/xero-mappings";

/**
 * Xero's `Type` values that belong to each `Class`, for the narrowings this
 * product declares. Deliberately NOT a full provider taxonomy: the registry
 * filters on class and narrows only where a key asks for less, so this table
 * only has to cover the types the definitions actually name.
 */
const TYPES_BY_CLASS: Record<string, readonly string[]> = {
  REVENUE: ["REVENUE", "SALES", "OTHERINCOME"],
  EXPENSE: ["EXPENSE", "OVERHEADS", "DIRECTCOSTS", "DEPRECIATN"],
  ASSET: ["BANK", "CURRENT", "FIXED", "INVENTORY", "NONCURRENT", "PREPAYMENT"],
};

/** One row of every kind the save check has to tell apart. */
const MIXED_CHART = [
  { code: "200", name: "Hut Fees", type: "REVENUE", class: "REVENUE" },
  { code: "260", name: "Other Revenue", type: "OTHERINCOME", class: "REVENUE" },
  { code: "404", name: "Refunds Paid", type: "EXPENSE", class: "EXPENSE" },
  { code: "429", name: "General Expenses", type: "OVERHEADS", class: "EXPENSE" },
  { code: "606", name: "Business Bank Account", type: "BANK", class: "ASSET" },
  { code: "620", name: "Prepayments", type: "PREPAYMENT", class: "ASSET" },
  { code: "800", name: "Accounts Payable", type: "CURRLIAB", class: "LIABILITY" },
  { code: "970", name: "Owner Funds", type: "EQUITY", class: "EQUITY" },
];

describe("INV-INT-021: every account mapping key carries an account filter", () => {
  it("names at least one Xero account CLASS per key, each class once, with no key left out", () => {
    for (const definition of XERO_ACCOUNT_MAPPING_DEFINITIONS) {
      const filters: readonly MappingAccountFilter[] = definition.accepts;
      expect(filters.length, definition.key).toBeGreaterThan(0);
      const classes = filters.map((filter) => filter.accountClass);
      for (const accountClass of classes) {
        expect(XERO_ACCOUNT_CLASSES).toContain(accountClass);
      }
      // Two entries for one class would make "which heading does this account
      // sit under?" depend on entry order.
      expect(new Set(classes).size, definition.key).toBe(classes.length);
      // The picker reads the derived record, so a key missing from it would
      // render an unfiltered account list — every Xero account, of every kind.
      expect(MAPPING_ACCOUNT_FILTERS[definition.key]).toEqual(filters);
    }
    expect(Object.keys(MAPPING_ACCOUNT_FILTERS).sort()).toEqual(
      [...ACCOUNT_MAPPING_KEYS].sort(),
    );
  });

  it("keeps every declared type narrowing INSIDE its declared class", () => {
    // A narrowing that stepped outside its class would silently offer the wrong
    // kind of account while the registry still claimed the right class.
    for (const definition of XERO_ACCOUNT_MAPPING_DEFINITIONS) {
      const filters: readonly MappingAccountFilter[] = definition.accepts;
      for (const filter of filters) {
        for (const type of filter.accountTypes ?? []) {
          expect(TYPES_BY_CLASS[filter.accountClass] ?? []).toContain(type);
        }
      }
    }
  });

  it("describes each filter in a word the setup screen can put in a sentence", () => {
    expect(describeMappingAccountFilter("stripeFees")).toBe("expense");
    expect(describeMappingAccountFilter("goodwillWriteOffs")).toBe("revenue or expense");
    expect(describeMappingAccountFilter("stripeBankAccount")).toBe("bank");
    expect(describeMappingAccountFilter("hutFeesIncome")).toBe("revenue");
    expect(describeMappingAccountFilter("hutFeeRefunds")).toBe("revenue or expense");
  });

  it("gives every key a label and a description the setup screen can render", () => {
    for (const key of XERO_MAPPING_WRITABLE_KEYS) {
      expect(MAPPING_LABELS[key]?.length ?? 0).toBeGreaterThan(0);
      expect(MAPPING_DESCRIPTIONS[key]?.length ?? 0).toBeGreaterThan(0);
    }
  });

  it("gives every key a default-code entry — null meaning optional, never absent", () => {
    for (const definition of XERO_ACCOUNT_MAPPING_DEFINITIONS) {
      expect(Object.keys(ACCOUNT_MAPPING_DEFAULTS)).toContain(definition.key);
      expect(ACCOUNT_MAPPING_DEFAULTS[definition.key]).toBe(definition.defaultCode);
    }
  });

  it("keeps every key unique across the account and item-only registries", () => {
    const keys = XERO_MAPPING_WRITABLE_KEYS;
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys.length).toBe(
      XERO_ACCOUNT_MAPPING_DEFINITIONS.length +
        XERO_ITEM_ONLY_MAPPING_DEFINITIONS.length,
    );
  });

  it("resolves a fallback in ONE hop, to a real account key that has none itself", () => {
    for (const [key, fallbackKey] of Object.entries(ACCOUNT_MAPPING_FALLBACK_KEYS)) {
      expect(isAccountMappingKey(fallbackKey as string)).toBe(true);
      expect(fallbackKey).not.toBe(key);
      // A chain would make "where do my goodwill entries go?" unanswerable from
      // one row of the setup screen, and the resolver deliberately does not walk
      // one — so a definition that needed a chain must fail here instead.
      expect(
        ACCOUNT_MAPPING_FALLBACK_KEYS[fallbackKey as AccountMappingKey],
      ).toBeUndefined();
    }
  });
});

describe("goodwillWriteOffs — the owner's decisions of 10 Aug 2026 and 20 Dec 2026 (#5917), pinned", () => {
  it("takes an income or an expense account, as Hut Fee Refunds does (#5917)", () => {
    // Owner, 20 Dec 2026, replacing the 10 Aug 2026 expense-only rule: a club
    // may show goodwill as a reduction of income or as a cost it chose to bear.
    expect(MAPPING_ACCOUNT_FILTERS.goodwillWriteOffs).toEqual(MAPPING_ACCOUNT_FILTERS.hutFeeRefunds);
    expect(MAPPING_ACCOUNT_FILTERS.goodwillWriteOffs.map((filter) => filter.accountClass)).toEqual(["REVENUE", "EXPENSE"]);
    expect(MAPPING_DESCRIPTIONS.goodwillWriteOffs).toMatch(/revenue account .* or an expense account/);
    expect(MAPPING_DESCRIPTIONS.goodwillWriteOffs).toMatch(/Sales tax on expenses/);
  });

  it("offers the WHOLE expense class, not just accounts typed EXPENSE", () => {
    // The bug this pins: Xero's type enumeration has four expense-class values,
    // and on the standard New Zealand chart the range a treasurer puts
    // write-offs in is typed OVERHEADS. Narrowed to type EXPENSE the picker
    // renders only its empty-state message, with no explanation and no
    // override, and the club stays on the fallback for ever — which arrives at
    // "you may not configure this", the neighbour of the option the owner
    // explicitly rejected.
    expect(MAPPING_ACCOUNT_FILTERS.goodwillWriteOffs.find((filter) => filter.accountClass === "EXPENSE")?.accountTypes).toBeUndefined();
    const nzStandardChart = [
      { code: "200", name: "Sales", type: "REVENUE", class: "REVENUE" },
      { code: "404", name: "Bank Fees", type: "OVERHEADS", class: "EXPENSE" },
      { code: "429", name: "General Expenses", type: "OVERHEADS", class: "EXPENSE" },
      { code: "310", name: "Cost of Goods Sold", type: "DIRECTCOSTS", class: "EXPENSE" },
      { code: "620", name: "Prepayments", type: "PREPAYMENT", class: "ASSET" },
    ];
    expect(
      accountsForMappingKey("goodwillWriteOffs", nzStandardChart).map((a) => a.code),
    ).toEqual(["200", "404", "429", "310"]);
  });

  it("still offers a class-less chart row to a key that declares its types", () => {
    // A snapshot Xero returned without a Class must not empty a picker that has
    // worked since before #2717; the narrower type question still answers it.
    const noClass = [{ code: "200", name: "Hut Fees", type: "REVENUE", class: "" }];
    expect(accountsForMappingKey("hutFeesIncome", noClass).map((a) => a.code)).toEqual([
      "200",
    ]);
    // A two-class key answers it through the entry that declares its types.
    expect(accountsForMappingKey("hutFeeRefunds", noClass).map((a) => a.code)).toEqual([
      "200",
    ]);
    expect(accountsForMappingKey("goodwillWriteOffs", noClass).map((a) => a.code)).toEqual(["200"]);
    // An entry that asks the broad class question cannot judge it, and does not guess.
    expect(accountsForMappingKey("stripeFees", noClass)).toEqual([]);
    expect(normalizeXeroAccountClass("")).toBeNull();
  });

  it("falls back to hutFeeRefunds and ships with no default code of its own", () => {
    expect(ACCOUNT_MAPPING_FALLBACK_KEYS.goodwillWriteOffs).toBe("hutFeeRefunds");
    expect(ACCOUNT_MAPPING_DEFAULTS.goodwillWriteOffs).toBeNull();
  });

  it("offers the picker income and expense accounts, and never a bank one (#5917)", () => {
    const chartOfAccounts = [
      { code: "200", name: "Hut Fees", type: "REVENUE", class: "REVENUE" },
      { code: "404", name: "Goodwill", type: "EXPENSE", class: "EXPENSE" },
      { code: "477", name: "Donations Made", type: "OVERHEADS", class: "EXPENSE" },
      { code: "606", name: "Business Bank Account", type: "BANK", class: "ASSET" },
    ];
    expect(
      accountsForMappingKey("goodwillWriteOffs", chartOfAccounts).map((a) => a.code),
    ).toEqual(["200", "404", "477"]);
    // The income mapping still offers revenue accounts only.
    expect(
      accountsForMappingKey("hutFeesIncome", chartOfAccounts).map((a) => a.code),
    ).toEqual(["200"]);
  });

  it("is offered in the setup screen, so the unset state is discoverable", () => {
    expect(ACCOUNT_MAPPING_KEYS).toContain("goodwillWriteOffs");
  });

  it("leaves the ordinary refund mapping with no fallback of its own", () => {
    expect(ACCOUNT_MAPPING_FALLBACK_KEYS.hutFeeRefunds).toBeUndefined();
  });
});

describe("stripeFees: the whole expense class (#5567, owner decision 29 Nov 2026)", () => {
  // One account of each expense type Xero has. Bank Fees, where a club books
  // card fees, is typed OVERHEADS on the standard New Zealand chart.
  const chart = [
    { code: "200", name: "Sales", type: "REVENUE", class: "REVENUE" },
    { code: "310", name: "Cost of Goods Sold", type: "DIRECTCOSTS", class: "EXPENSE" },
    { code: "404", name: "Bank Fees", type: "OVERHEADS", class: "EXPENSE" },
    { code: "416", name: "Depreciation", type: "DEPRECIATN", class: "EXPENSE" },
    { code: "493", name: "Merchant Fees", type: "EXPENSE", class: "EXPENSE" },
    { code: "606", name: "Business Bank Account", type: "BANK", class: "ASSET" },
    { code: "800", name: "Accounts Payable", type: "CURRLIAB", class: "LIABILITY" },
  ];

  it("offers every expense account whatever its type, and no account of another class", () => {
    // The bug this pins: narrowed to type EXPENSE, the picker hid Bank Fees.
    expect(accountsForMappingKey("stripeFees", chart).map((a) => a.code)).toEqual([
      "310",
      "404",
      "416",
      "493",
    ]);
  });

  it("lets the save keep an overhead account, and refuses a bank or liability one by name", () => {
    for (const code of ["310", "404", "416", "493"]) {
      expect(mappingCodeClassViolation("stripeFees", code, chart), code).toBeNull();
    }
    expect(mappingCodeClassViolation("stripeFees", "606", chart)).toBe(
      "Stripe Fees needs an expense account, and the code chosen for it is an asset account in the connected Xero organisation.",
    );
    expect(mappingCodeClassViolation("stripeFees", "800", chart)).toContain("is a liability account");
  });
});

describe("memberReceiptsBankAccount: the bank Stripe pays out to (#4997)", () => {
  const chart = [
    { code: "606", name: "Stripe", type: "BANK", class: "ASSET" },
    { code: "090", name: "Club cheque account", type: "BANK", class: "ASSET" },
    { code: "610", name: "Accounts receivable", type: "CURRENT", class: "ASSET" },
  ];

  it("is a setting with no default, accepts only a bank account, and asks to be decided while unset", () => {
    expect(isAccountMappingKey("memberReceiptsBankAccount")).toBe(true);
    expect(ACCOUNT_MAPPING_DEFAULTS.memberReceiptsBankAccount).toBeNull();
    expect(mappingCodeClassViolation("memberReceiptsBankAccount", "090", chart)).toBeNull();
    expect(mappingCodeClassViolation("memberReceiptsBankAccount", "610", chart)).toContain("type CURRENT");
    expect(ACCOUNT_MAPPING_KEYS_ASKING_WHILE_UNSET).toEqual(expect.arrayContaining(["memberReceiptsBankAccount", "stripeFees"]));
  });
});

describe("stripeFeeInputGst: a GST account, not the bank (#4520)", () => {
  const chart = [
    { code: "606", name: "Business Bank Account", type: "BANK", class: "ASSET" },
    { code: "610", name: "GST paid", type: "CURRENT", class: "ASSET" },
    { code: "800", name: "GST", type: "CURRLIAB", class: "LIABILITY" },
    { code: "404", name: "Bank Fees", type: "OVERHEADS", class: "EXPENSE" },
  ];

  it("accepts a liability and a current asset, and refuses the bank and an expense", () => {
    expect(mappingCodeClassViolation("stripeFeeInputGst", "800", chart)).toBeNull();
    expect(mappingCodeClassViolation("stripeFeeInputGst", "610", chart)).toBeNull();
    expect(mappingCodeClassViolation("stripeFeeInputGst", "606", chart)).toContain("type BANK");
    expect(mappingCodeClassViolation("stripeFeeInputGst", "404", chart)).toContain("expense account");
    expect(ACCOUNT_MAPPING_DEFAULTS.stripeFeeInputGst).toBeNull();
  });
});

describe("hutFeeRefunds: revenue or expense, the club's choice (#5235)", () => {
  it("accepts revenue-type accounts and the whole expense class, and keeps its default", () => {
    expect(MAPPING_ACCOUNT_FILTERS.hutFeeRefunds).toEqual([
      { accountClass: "REVENUE", accountTypes: ["REVENUE", "SALES", "OTHERINCOME"] },
      { accountClass: "EXPENSE" },
    ]);
    // An existing club sees no change: the default is still the income account.
    expect(ACCOUNT_MAPPING_DEFAULTS.hutFeeRefunds).toBe("200");
    expect(ACCOUNT_MAPPING_DEFAULTS.hutFeeRefunds).toBe(ACCOUNT_MAPPING_DEFAULTS.hutFeesIncome);
  });

  it("offers revenue and expense accounts, and never a bank, asset, liability or equity one", () => {
    expect(accountsForMappingKey("hutFeeRefunds", MIXED_CHART).map((a) => a.code)).toEqual([
      "200",
      "260",
      "404",
      "429",
    ]);
  });

  it("groups the offered accounts under a heading per class, in the registry's order", () => {
    const groups = groupAccountsForMappingKey("hutFeeRefunds", MIXED_CHART);
    expect(groups.map((group) => [group.heading, group.accounts.map((a) => a.code)])).toEqual([
      // Other income is income (owner decision, 28 Nov 2026); 606 (bank) sits under neither heading.
      ["Revenue accounts", ["200", "260"]],
      ["Expense accounts", ["404", "429"]],
    ]);
  });

  it("leaves a class the chart has no account for without a heading", () => {
    const revenueOnly = MIXED_CHART.filter((account) => account.class === "REVENUE");
    expect(groupAccountsForMappingKey("hutFeeRefunds", revenueOnly).map((group) => group.heading)).toEqual([
      "Revenue accounts",
    ]);
  });

  it("gives a single-class key one block with no heading", () => {
    expect(groupAccountsForMappingKey("stripeFees", MIXED_CHART)).toEqual([
      { accountClass: "EXPENSE", heading: null, accounts: accountsForMappingKey("stripeFees", MIXED_CHART) },
    ]);
  });

  it("heads goodwill's two classes as it heads the refund mapping's (#5917)", () => {
    expect(
      groupAccountsForMappingKey("goodwillWriteOffs", MIXED_CHART).map((group) => [group.heading, group.accounts.map((a) => a.code)]),
    ).toEqual([
      ["Revenue accounts", ["200", "260"]],
      ["Expense accounts", ["404", "429"]],
    ]);
  });

  it("groups exactly the accounts the key offers, for every key", () => {
    for (const key of ACCOUNT_MAPPING_KEYS) {
      const grouped = groupAccountsForMappingKey(key, MIXED_CHART).flatMap((group) => group.accounts);
      expect(new Set(grouped), key).toEqual(new Set(accountsForMappingKey(key, MIXED_CHART)));
      expect(grouped, key).toHaveLength(accountsForMappingKey(key, MIXED_CHART).length);
    }
  });

  it("matches on ANY accepted entry, not only the first", () => {
    // Mutation probe (#5235): reading only `accepts[0]` leaves every
    // single-class key green and silently drops the expense accounts here.
    const expenseOnly = MIXED_CHART.filter((account) => account.class === "EXPENSE");
    expect(accountsForMappingKey("hutFeeRefunds", expenseOnly)).toEqual(expenseOnly);
    for (const account of expenseOnly) {
      expect(mappingCodeClassViolation("hutFeeRefunds", account.code, MIXED_CHART)).toBeNull();
    }
  });

  it("leaves Opening Credits, which falls back to it, on its own single class", () => {
    expect(accountsForMappingKey("openingCredits", MIXED_CHART).map((a) => a.code)).toEqual(["800"]);
  });
});

describe("mappingCodeClassViolation: the class is checked on save (#5235, owner decision 22 Nov 2026)", () => {
  it("allows a revenue or an expense account on the refund mapping", () => {
    expect(mappingCodeClassViolation("hutFeeRefunds", "200", MIXED_CHART)).toBeNull();
    expect(mappingCodeClassViolation("hutFeeRefunds", "404", MIXED_CHART)).toBeNull();
    expect(mappingCodeClassViolation("hutFeeRefunds", "429", MIXED_CHART)).toBeNull();
  });

  it.each([
    ["606", "an asset account"],
    ["620", "an asset account"],
    ["800", "a liability account"],
    ["970", "an equity account"],
  ])("refuses %s on the refund mapping, naming the key and what it accepts", (code, kind) => {
    const violation = mappingCodeClassViolation("hutFeeRefunds", code, MIXED_CHART);
    expect(violation).toContain("Hut Fee Refunds needs a revenue or expense account");
    expect(violation).toContain(`is ${kind} in the connected Xero organisation`);
  });

  it("names the mapping and never the account code, which the screen could misread", () => {
    // The mapping screen reads a bare "403" in a refusal as "not permitted".
    const chart = [{ code: "403", name: "403 Clearing", type: "BANK", class: "ASSET" }];
    const violation = mappingCodeClassViolation("hutFeeRefunds", "403", chart);
    expect(violation).toContain("Hut Fee Refunds");
    expect(violation).not.toMatch(/\d/);
  });

  it("names the type, not the class, when the class is accepted and the type is not", () => {
    // "needs a bank account, and 620 is an asset account" would read as a contradiction.
    expect(mappingCodeClassViolation("stripeBankAccount", "620", MIXED_CHART)).toBe(
      "Stripe Bank Account needs a bank account, and the code chosen for it is an account of type PREPAYMENT in the connected Xero organisation.",
    );
  });

  // Owner decision, 28 Nov 2026 (#5235 review): a revenue mapping takes every income type.
  it.each(["hutFeesIncome", "hutFeeRefunds", "subscriptionIncome", "membershipCancellationCredit"] as const)(
    "%s accepts a SALES and an OTHERINCOME account, offered and saved alike",
    (key) => {
      const chart = [
        { code: "201", name: "Sales", type: "SALES", class: "REVENUE" },
        { code: "260", name: "Other Revenue", type: "OTHERINCOME", class: "REVENUE" },
        { code: "270", name: "Interest Income", type: "OTHERINCOME", class: "" },
      ];
      expect(accountsForMappingKey(key, chart).map((a) => a.code)).toEqual(["201", "260", "270"]);
      for (const account of chart) expect(mappingCodeClassViolation(key, account.code, chart)).toBeNull();
    },
  );

  it("judges every account key by its own entries, with nothing spelt out per key", () => {
    for (const key of ACCOUNT_MAPPING_KEYS) {
      const offered = new Set(accountsForMappingKey(key, MIXED_CHART).map((a) => a.code));
      for (const account of MIXED_CHART) {
        const violation = mappingCodeClassViolation(key, account.code, MIXED_CHART);
        // The picker and the save agree on every row: offered means allowed.
        expect(violation === null, `${key} ${account.code}`).toBe(offered.has(account.code));
      }
    }
  });

  it("has nothing to judge without a chart, a code, or a chart row for the code", () => {
    expect(mappingCodeClassViolation("hutFeeRefunds", "606", null)).toBeNull();
    expect(mappingCodeClassViolation("hutFeeRefunds", "606", undefined)).toBeNull();
    expect(mappingCodeClassViolation("hutFeeRefunds", null, MIXED_CHART)).toBeNull();
    expect(mappingCodeClassViolation("hutFeeRefunds", "  ", MIXED_CHART)).toBeNull();
    // A code the cached chart does not list may be newer than the cache.
    expect(mappingCodeClassViolation("hutFeeRefunds", "999", MIXED_CHART)).toBeNull();
    expect(mappingCodeClassViolation("hutFeeRefunds", " 606 ", MIXED_CHART)).not.toBeNull();
  });

  it("does not refuse a row whose class the snapshot does not carry, unless a type entry settles it", () => {
    const noClass = [
      { code: "429", name: "General Expenses", type: "OVERHEADS", class: "" },
      { code: "606", name: "Bank", type: "BANK", class: null },
    ];
    // The expense entry asks the class question and cannot tell: allowed.
    expect(mappingCodeClassViolation("hutFeeRefunds", "429", noClass)).toBeNull();
    expect(mappingCodeClassViolation("hutFeeRefunds", "606", noClass)).toBeNull();
    // A key whose every entry names its types can still tell.
    expect(mappingCodeClassViolation("hutFeesIncome", "606", noClass)).toContain("type BANK");
    expect(mappingCodeClassViolation("stripeBankAccount", "606", noClass)).toBeNull();
  });
});

describe("openingCredits: the owner's 16 Nov 2026 decision on #4988, pinned", () => {
  it("offers the whole LIABILITY class, falls back to hutFeeRefunds and has no default", () => {
    expect(MAPPING_ACCOUNT_FILTERS.openingCredits).toEqual([{ accountClass: "LIABILITY" }]);
    expect(ACCOUNT_MAPPING_FALLBACK_KEYS.openingCredits).toBe("hutFeeRefunds");
    expect(ACCOUNT_MAPPING_DEFAULTS.openingCredits).toBeNull();
  });

  it("is offered on the mapping screen and asks to be decided while unset", () => {
    expect(ACCOUNT_MAPPING_KEYS).toContain("openingCredits");
    expect(ACCOUNT_MAPPING_KEYS_ASKING_WHILE_UNSET).toContain("openingCredits");
    expect(describeMappingAccountFilter("openingCredits")).toBe("liability");
  });

  it("offers liability accounts only, never revenue, expense or bank", () => {
    const chart = [
      { code: "200", name: "Hut Fees", type: "REVENUE", class: "REVENUE" },
      { code: "404", name: "Goodwill", type: "EXPENSE", class: "EXPENSE" },
      { code: "606", name: "Bank", type: "BANK", class: "ASSET" },
      { code: "2100", name: "Member credits held", type: "CURRLIAB", class: "LIABILITY" },
    ];
    expect(accountsForMappingKey("openingCredits", chart).map((a) => a.code)).toEqual(["2100"]);
  });

  it("refuses an item code, which would re-route the line away from the chosen account", () => {
    expect(mappingWriteViolation("openingCredits", { code: "2100" })).toBeNull();
    expect(mappingWriteViolation("openingCredits", { itemCode: "ITEM" })).toMatch(/does not carry/);
  });
});

describe("bankTransferRefundAccount — the second INV-INT-021 instance (#3529, INV-PAY-101)", () => {
  it("wants a BANK account and nothing else, exactly as the Stripe account key does", () => {
    expect(MAPPING_ACCOUNT_FILTERS.bankTransferRefundAccount).toEqual(
      MAPPING_ACCOUNT_FILTERS.stripeBankAccount,
    );
    const chartOfAccounts = [
      { code: "200", name: "Hut Fees", type: "REVENUE", class: "REVENUE" },
      { code: "090", name: "Club Cheque Account", type: "BANK", class: "ASSET" },
      { code: "606", name: "Stripe Clearing", type: "BANK", class: "ASSET" },
      { code: "620", name: "Prepayments", type: "PREPAYMENT", class: "ASSET" },
    ];
    expect(
      accountsForMappingKey("bankTransferRefundAccount", chartOfAccounts).map((a) => a.code),
    ).toEqual(["090", "606"]);
  });

  it("has NO fallback and no default: unset, a bank-transfer refund note is left unsettled rather than posted to Stripe (owner decision, 20 Sep 2026)", () => {
    expect(ACCOUNT_MAPPING_FALLBACK_KEYS.bankTransferRefundAccount).toBeUndefined();
    expect(ACCOUNT_MAPPING_DEFAULTS.bankTransferRefundAccount).toBeNull();
    expect(resolveAccountMappingSource("bankTransferRefundAccount", false)).toEqual({
      sourceKey: "bankTransferRefundAccount",
      usingFallback: false,
    });
  });

  it("still asks to be decided while unset, on the setup checklist and the row (INV-INT-021)", () => {
    expect(ACCOUNT_MAPPING_KEYS).toContain("bankTransferRefundAccount");
    expect(ACCOUNT_MAPPING_KEYS_ASKING_WHILE_UNSET).toContain("bankTransferRefundAccount");
    // ...and the fallback-carrying key is on the same list, so the snapshot
    // reads one list to find both kinds - and tells them apart by whether the
    // key has its OWN sentence (no fallback) or a fallback key (no sentence).
    expect(ACCOUNT_MAPPING_KEYS_ASKING_WHILE_UNSET).toContain("goodwillWriteOffs");
    expect(describeMappingOwnWhileUnset("bankTransferRefundAccount")).toMatch(
      /raised in Xero without a settling payment/,
    );
    expect(ACCOUNT_MAPPING_FALLBACK_KEYS.bankTransferRefundAccount).toBeUndefined();
    expect(describeMappingOwnWhileUnset("goodwillWriteOffs")).toBeNull();
    expect(ACCOUNT_MAPPING_FALLBACK_KEYS.goodwillWriteOffs).toBe("hutFeeRefunds");
  });
});

describe("resolveAccountMappingSource — one rule, shared by runtime and setup", () => {
  it("uses the key's own mapping once the club has configured it", () => {
    expect(resolveAccountMappingSource("goodwillWriteOffs", true)).toEqual({
      sourceKey: "goodwillWriteOffs",
      usingFallback: false,
    });
  });

  it("uses the registered fallback while the key is unset", () => {
    expect(resolveAccountMappingSource("goodwillWriteOffs", false)).toEqual({
      sourceKey: "hutFeeRefunds",
      usingFallback: true,
    });
  });

  it("never reports a fallback for a key that registers none", () => {
    expect(resolveAccountMappingSource("stripeFees", false)).toEqual({
      sourceKey: "stripeFees",
      usingFallback: false,
    });
  });
});

describe("isCodeExplicitlyConfigured — the one definition of a club's own choice", () => {
  it("is true only for a row carrying a code", () => {
    expect(isCodeExplicitlyConfigured({ code: "404" })).toBe(true);
    expect(isCodeExplicitlyConfigured({ code: null })).toBe(false);
    expect(isCodeExplicitlyConfigured(null)).toBe(false);
    expect(isCodeExplicitlyConfigured(undefined)).toBe(false);
  });

  it("treats a BLANK code as unset, not as a choice", () => {
    // Stored blank it used to read as configured, which disengaged the key's
    // fallback and sent an empty accountCode to Xero — rejected, so the outbox
    // retried for ever. True of every key, so the one normalisation fixes all.
    expect(isCodeExplicitlyConfigured({ code: "" })).toBe(false);
    expect(isCodeExplicitlyConfigured({ code: "   " })).toBe(false);
    expect(normalizeMappingCode(" 404 ")).toBe("404");
    expect(normalizeMappingCode("")).toBeNull();
  });
});

describe("getResolvedAccountMappingWithFallback (INV-INT-021)", () => {
  beforeEach(() => {
    h.rows.clear();
  });

  it("returns the club's chosen expense account once goodwill is configured", async () => {
    h.rows.set("hutFeeRefunds", { code: "200", itemCode: "REFUND-ITEM" });
    h.rows.set("goodwillWriteOffs", { code: "404", itemCode: null });
    const resolved = await getResolvedAccountMappingWithFallback("goodwillWriteOffs");
    expect(resolved).toEqual({
      code: "404",
      itemCode: null,
      codeExplicitlyConfigured: true,
      sourceKey: "goodwillWriteOffs",
      usingFallback: false,
    });
  });

  it("returns the hutFeeRefunds mapping VERBATIM while goodwill is unset", async () => {
    // Upgrade safety: the item code and the configured-ness flag come across
    // too, because the call site's line-coding decision reads both. Anything
    // less than verbatim changes where an existing club's entries land.
    h.rows.set("hutFeeRefunds", { code: "202", itemCode: "REFUND-ITEM" });
    const resolved = await getResolvedAccountMappingWithFallback("goodwillWriteOffs");
    expect(resolved).toEqual({
      code: "202",
      itemCode: "REFUND-ITEM",
      codeExplicitlyConfigured: true,
      sourceKey: "hutFeeRefunds",
      usingFallback: true,
    });
    expect(resolved).toMatchObject(
      await getResolvedAccountMapping("hutFeeRefunds"),
    );
  });

  it("falls through to the fallback's application default when neither is set", async () => {
    const resolved = await getResolvedAccountMappingWithFallback("goodwillWriteOffs");
    expect(resolved).toEqual({
      code: "200",
      itemCode: null,
      codeExplicitlyConfigured: false,
      sourceKey: "hutFeeRefunds",
      usingFallback: true,
    });
  });

  it("treats a row whose code is null as unset, not as a choice", async () => {
    h.rows.set("goodwillWriteOffs", { code: null, itemCode: null });
    h.rows.set("hutFeeRefunds", { code: "202", itemCode: null });
    const resolved = await getResolvedAccountMappingWithFallback("goodwillWriteOffs");
    expect(resolved.usingFallback).toBe(true);
    expect(resolved.code).toBe("202");
  });

  it("behaves exactly like the plain resolver for a key with no fallback", async () => {
    h.rows.set("hutFeesIncome", { code: "201", itemCode: null });
    await expect(
      getResolvedAccountMappingWithFallback("hutFeesIncome"),
    ).resolves.toEqual({
      ...(await getResolvedAccountMapping("hutFeesIncome")),
      sourceKey: "hutFeesIncome",
      usingFallback: false,
    });
  });
});

/**
 * The picker and the finance reports must not hold two answers to "is this an
 * expense account?" (#2717, `INV-SSOT-001`).
 *
 * Before #2717 they did: the picker compared the account TYPE to "EXPENSE"
 * while the profit-and-loss view and the ratio explorer classified by the
 * account CLASS — and the two disagree on the very range a treasurer puts
 * write-offs in. Read from disk because the rule is about which helper each
 * module NAMES; no behavioural test states it as plainly.
 */
describe("INV-SSOT-001: one reading of a Xero account's class", () => {
  const CLASS_READERS = [
    "src/lib/finance-monthly-pnl.ts",
    "src/lib/finance-ratio-insights.ts",
    "src/lib/xero-account-mapping-keys.ts",
  ];

  it.each(CLASS_READERS)("%s reads the class through the one module", async (file) => {
    const { readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    const source = readFileSync(resolve(file), "utf-8");
    expect(
      source.includes("normalizeXeroAccountClass"),
      `${file} classifies a Xero account without the one helper (INV-SSOT-001)`,
    ).toBe(true);
    expect(
      /accountClass\?\.toUpperCase\(\)\s*===/.test(source),
      `${file} compares a raw account class string; route it through ` +
        "normalizeXeroAccountClass so the admin pickers and these reports " +
        "cannot drift apart (INV-SSOT-001, #2717)",
    ).toBe(false);
  });
});

/**
 * What the write path refuses, and what `INV-INT-021` does NOT claim.
 *
 * The registry knows which keys hold an account code and which hold an item
 * code, so the mix-up is refused rather than stored as an edit that does
 * nothing. It does NOT know a club's chart of accounts, so it cannot say
 * whether a code names an expense account: that is `mappingCodeClassViolation`'s
 * question, asked with the chart in hand.
 */
describe("mappingWriteViolation (#2717)", () => {
  it("refuses an account code on an item-only key", () => {
    expect(mappingWriteViolation("hutFeeItem", { code: "200" })).toMatch(
      /never read/,
    );
  });

  it("refuses an item code on a key that does not carry one", () => {
    expect(
      mappingWriteViolation("goodwillWriteOffs", { itemCode: "REFUND-ITEM" }),
    ).toMatch(/never read/);
    expect(mappingWriteViolation("stripeFees", { itemCode: "X" })).not.toBeNull();
  });

  it("refuses a key the registry does not know", () => {
    expect(mappingWriteViolation("entranceFeeAmountCents", { code: "5000" }))
      .toMatch(/not a Xero mapping key/);
  });

  it("allows the writes each key really supports", () => {
    expect(mappingWriteViolation("goodwillWriteOffs", { code: "429" })).toBeNull();
    expect(
      mappingWriteViolation("membershipCancellationCredit", {
        code: "203",
        itemCode: "CANCEL-CREDIT",
      }),
    ).toBeNull();
    expect(mappingWriteViolation("hutFeeItem", { itemCode: "HUT" })).toBeNull();
  });

  it("always allows clearing a column, on every key", () => {
    for (const key of XERO_MAPPING_WRITABLE_KEYS) {
      expect(mappingWriteViolation(key, { code: null, itemCode: null })).toBeNull();
    }
  });

  it("does NOT judge whether a code names the right kind of account", () => {
    // A bank code on the goodwill key passes THIS check, because answering
    // needs the connected org's chart. The check that has the chart refuses it.
    expect(mappingWriteViolation("goodwillWriteOffs", { code: "606" })).toBeNull();
    expect(mappingCodeClassViolation("goodwillWriteOffs", "606", MIXED_CHART)).toContain(
      "Goodwill & Write-Offs needs a revenue or expense account",
    );
    // #5917: an income account is one it takes.
    expect(mappingCodeClassViolation("goodwillWriteOffs", "200", MIXED_CHART)).toBeNull();
  });
});

describe("the picker's credit-item rows stay anchored to the registry (#2717)", () => {
  it("lists only writable keys that really carry an item code", async () => {
    const { CREDIT_ITEM_MAPPING_KEYS } = await import(
      "@/app/(admin)/admin/finance/xero/_components/shared"
    );
    for (const key of CREDIT_ITEM_MAPPING_KEYS) {
      expect(XERO_MAPPING_WRITABLE_KEYS).toContain(key);
      expect(mappingWriteViolation(key, { itemCode: "SOME-ITEM" })).toBeNull();
    }
  });
});
