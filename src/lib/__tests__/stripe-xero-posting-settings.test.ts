import { beforeEach, describe, expect, it, vi } from "vitest";
import { adminMenuPath } from "@/lib/admin-menu-path";
import { calendarDateOfDateOnlyInstant, requireCalendarDate, requireInstant } from "@/lib/club-time";
import type { StripeXeroPostingFact, StripeXeroPrerequisite } from "@/lib/stripe-xero-posting-eligibility";
import { STRIPE_XERO_HELD_WHILE_ON, STRIPE_XERO_SWITCH_ON_FIRST, STRIPE_XERO_WHILE_OFF } from "@/lib/stripe-xero-posting-payload";
import { STRIPE_XERO_POSTING_NOT_RELEASED_MESSAGE } from "@/lib/stripe-xero-posting-release";

// #4997 PR 2b: the Stripe fee and payout poster's settings: the view, the preview, the one writer of the start date
// and the Stripe supplier contact, and the health line. Every refusal of a start date is reached here, each on its
// own; the eligibility reader, Xero and the database are mocked, and the rules under them have their own suites.

const POST_FROM = requireCalendarDate("2026-06-01");
const OPERATIONS = adminMenuPath("xero", { within: ["Xero Operations"] });
const CONTACT = "contact-stripe";

const fee = (stripeId: string, amountCents: number, stripeDate: string): StripeXeroPostingFact =>
  ({ queueType: "STRIPE_FEE_POSTING", stripeId, amountCents, stripeDate, correlationKey: `fee:${stripeId}` });
const payout = (stripeId: string, amountCents: number, stripeDate: string): StripeXeroPostingFact =>
  ({ queueType: "STRIPE_PAYOUT_TRANSFER", stripeId, amountCents, stripeDate, correlationKey: `payout:${stripeId}` });
const payoutReturn = (stripeId: string, amountCents: number, stripeDate: string): StripeXeroPostingFact =>
  ({ queueType: "STRIPE_PAYOUT_RETURN_TRANSFER", stripeId, amountCents, stripeDate, correlationKey: `return:${stripeId}` });

const h = vi.hoisted(() => {
  const state = {
    released: true,
    row: null as { postFrom: Date | null; stripeContactId: string | null } | null,
    /** What the row reads as inside the transaction, when another save landed first. */
    rowInTransaction: undefined as { postFrom: Date | null; stripeContactId: string | null } | null | undefined,
    grant: { state: "granted" } as { state: "granted" } | { state: "missing"; missing: string[] } | { state: "unknown" } | { state: "not-connected" },
    prerequisites: [] as StripeXeroPrerequisite[],
    chart: { kind: "chart", accounts: [] } as { kind: "chart"; accounts: Array<{ code: string; name: string; type: string; class: string }> } | { kind: "not-connected" } | { kind: "unavailable" },
    contact: { contactID: "contact-stripe", name: "Stripe", contactStatus: "ACTIVE" } as Record<string, unknown> | null | "throws",
    taxHealth: { checked: true, problems: [] as string[] } as { checked: boolean; problems: string[] } | "throws",
    lastSweepAt: new Date("2026-06-30T00:00:00.000Z") as Date | null,
    oldestEvidenceAt: new Date("2026-05-01T00:00:00.000Z") as Date | null,
    lockDay: null as string | null | "throws",
    facts: [] as StripeXeroPostingFact[],
    truncated: false,
    failedOps: [] as Array<{ queueType: string; lastErrorCode: string | null; _count: { _all: number } }>,
    feeTaxTreatment: "STRIPE_FEES" as "STRIPE_FEES" | "INPUT_GST",
  };
  const prisma = {
    stripeXeroPostingSettings: {
      findUnique: vi.fn(async () => state.row),
      upsert: vi.fn(async () => ({})),
    },
    cronJobRun: { findFirst: vi.fn(async () => (state.lastSweepAt ? { startedAt: state.lastSweepAt } : null)) },
    stripeBalanceTransactionEvidence: { aggregate: vi.fn(async () => ({ _min: { stripeCreatedAt: state.oldestEvidenceAt } })) },
    xeroSyncOperation: { groupBy: vi.fn(async () => state.failedOps) },
    auditLog: { create: vi.fn(async () => ({})) },
    $transaction: vi.fn(async (work: (tx: unknown) => Promise<unknown>) => work({
      ...prisma,
      stripeXeroPostingSettings: { ...prisma.stripeXeroPostingSettings, findUnique: vi.fn(async () => (state.rowInTransaction === undefined ? state.row : state.rowInTransaction)) },
    })),
  };
  return {
    state,
    prisma,
    getContact: vi.fn(async () => {
      if (state.contact === "throws") throw new Error("socket hang up");
      return { body: { contacts: state.contact ? [state.contact] : [] } };
    }),
    readEligibleStripeXeroFacts: vi.fn(async (input: { room: () => number; take: (fact: StripeXeroPostingFact) => Promise<void> }) => {
      for (const fact of state.facts) {
        if (input.room() <= 0) return { truncated: true };
        await input.take(fact);
      }
      return { truncated: state.truncated };
    }),
    readStripeXeroPostingPrerequisites: vi.fn(async () => state.prerequisites),
    readXeroTaxHealth: vi.fn(async () => {
      if (state.taxHealth === "throws") throw new Error("Xero is unreachable");
      return state.taxHealth;
    }),
    getXeroLockDates: vi.fn(async () => {
      if (state.lockDay === "throws") throw new Error("Xero is unreachable");
      return { periodLockDate: state.lockDay ? new Date(`${state.lockDay}T00:00:00.000Z`) : null, endOfYearLockDate: null };
    }),
  };
});

vi.mock("@/lib/prisma", () => ({ prisma: h.prisma }));
vi.mock("@/lib/stripe-xero-posting-release", async (importActual) => ({
  ...((await importActual()) as typeof import("@/lib/stripe-xero-posting-release")),
  stripeXeroPostingReleased: () => h.state.released,
}));
vi.mock("@/lib/stripe-xero-posting-eligibility", async (importActual) => {
  const actual = (await importActual()) as typeof import("@/lib/stripe-xero-posting-eligibility");
  return {
    unsetStripeXeroPrerequisites: actual.unsetStripeXeroPrerequisites,
    stripeDateOf: actual.stripeDateOf,
    readEligibleStripeXeroFacts: h.readEligibleStripeXeroFacts,
    readStripeXeroPostingPrerequisites: h.readStripeXeroPostingPrerequisites,
  };
});
vi.mock("@/lib/club-time-zone-runtime", () => ({ readClubTimeZoneOutsideRequest: vi.fn(async () => "Pacific/Auckland") }));
vi.mock("@/lib/stripe-fee-tax-treatment-settings", () => ({ readStripeFeeTaxTreatment: vi.fn(async () => h.state.feeTaxTreatment) }));
vi.mock("@/lib/xero-granted-scopes", async (importActual) => ({
  ...((await importActual()) as typeof import("@/lib/xero-granted-scopes")),
  readXeroScopeGrant: vi.fn(async () => h.state.grant),
}));
vi.mock("@/lib/xero-account-mapping-save", () => ({ readChartForMappingSave: vi.fn(async () => h.state.chart) }));
vi.mock("@/lib/xero-api-client", () => ({
  getAuthenticatedXeroClient: vi.fn(async () => ({ tenantId: "tenant-1", xero: { accountingApi: { getContact: h.getContact } } })),
  callXeroApi: vi.fn(async (call: () => Promise<unknown>) => call()),
}));
vi.mock("@/lib/xero-tax-health", () => ({ readXeroTaxHealth: h.readXeroTaxHealth }));
vi.mock("@/lib/xero-organisation", async (importActual) => ({
  getEffectiveXeroLockDate: ((await importActual()) as typeof import("@/lib/xero-organisation")).getEffectiveXeroLockDate,
  getXeroLockDates: h.getXeroLockDates,
}));

const settings = await import("@/lib/stripe-xero-posting-settings");
type Grant = typeof h.state.grant;

const account = (key: "stripeBankAccount" | "stripeFees" | "memberReceiptsBankAccount", code: string | null, neededBy: StripeXeroPrerequisite["neededBy"]): StripeXeroPrerequisite =>
  ({ name: `${key} account mapping`, account: { key, code }, neededBy, met: code !== null });
const allSet = (): StripeXeroPrerequisite[] => [
  account("stripeBankAccount", "606", ["fees", "transfers"]),
  account("stripeFees", "404", ["fees"]),
  account("memberReceiptsBankAccount", "090", ["transfers"]),
  { name: "Stripe supplier contact", neededBy: ["fees"], met: true },
];
const CHART = [
  { code: "606", name: "Stripe", type: "BANK", class: "ASSET" },
  { code: "404", name: "Bank Fees", type: "OVERHEADS", class: "EXPENSE" },
  { code: "090", name: "Cheque", type: "BANK", class: "ASSET" },
];
const CHANGED_ELSEWHERE = "These settings were changed by someone else after this page read them. Nothing was saved. Reload the page to see them, then try again.";
const request = () => new Request("http://localhost/api/admin/xero/stripe-postings", { method: "PUT" });
const dateOnly = (day: string) => new Date(`${day}T00:00:00.000Z`);

/** What a screen that has just read the stored row sends as `loaded`. */
const loadedNow = () => ({
  postFrom: h.state.row?.postFrom ? calendarDateOfDateOnlyInstant(requireInstant(h.state.row.postFrom)) : null,
  stripeContactId: h.state.row?.stripeContactId ?? null,
});

/** A save that switches posting on from `POST_FROM`, with the tick on and the digest of a preview just read. */
async function switchOn(overrides: Partial<Parameters<typeof settings.saveStripeXeroPostingSettings>[0]> = {}) {
  const previewDigest = (await settings.previewStripeXeroPostings({ postFrom: POST_FROM, stripeContactId: CONTACT })).digest;
  return settings.saveStripeXeroPostingSettings({ postFrom: POST_FROM, stripeContactId: CONTACT, confirmed: true, previewDigest, loaded: loadedNow(), actingMemberId: "member-treasurer", request: request(), ...overrides });
}

function expectNothingWritten() {
  expect(h.prisma.stripeXeroPostingSettings.upsert).not.toHaveBeenCalled();
  expect(h.prisma.auditLog.create).not.toHaveBeenCalled();
}

beforeEach(() => {
  vi.clearAllMocks();
  Object.assign(h.state, {
    released: true, row: null, rowInTransaction: undefined, grant: { state: "granted" }, prerequisites: allSet(),
    chart: { kind: "chart", accounts: CHART }, contact: { contactID: CONTACT, name: "Stripe", contactStatus: "ACTIVE" },
    taxHealth: { checked: true, problems: [] }, lastSweepAt: new Date("2026-06-30T00:00:00.000Z"),
    oldestEvidenceAt: new Date("2026-05-01T00:00:00.000Z"), lockDay: null, facts: [], truncated: false, failedOps: [],
    feeTaxTreatment: "STRIPE_FEES",
  });
});

describe("the settings view", () => {
  it("shows what is stored, the contact's name from Xero, and what posting needs, whether or not posting is released", async () => {
    h.state.released = false;
    h.state.row = { postFrom: null, stripeContactId: CONTACT };
    h.state.prerequisites = [account("stripeBankAccount", "606", ["fees", "transfers"]), account("stripeFees", null, ["fees"])];
    const view = await settings.readStripeXeroPostingSettingsView();
    expect(view).toMatchObject({ released: false, postFrom: null, stripeContact: { id: CONTACT, name: "Stripe", state: "active" }, feeTaxTreatment: "STRIPE_FEES" });
    expect(view.checks).toEqual([
      { name: "Xero connected, with permission to post bank transactions", met: true },
      { name: "stripeBankAccount account mapping", met: true },
      { name: "stripeFees account mapping", met: false },
      { name: "A finished sweep of Stripe's balance records", met: true },
    ]);
  });

  it("asks what a start today would need while no start date is stored, and the stored date once there is one", async () => {
    await settings.readStripeXeroPostingSettingsView();
    expect(h.readStripeXeroPostingPrerequisites).toHaveBeenLastCalledWith(null, "2026-07-01");
    h.state.row = { postFrom: dateOnly("2026-06-01"), stripeContactId: CONTACT };
    expect((await settings.readStripeXeroPostingSettingsView()).postFrom).toBe("2026-06-01");
    expect(h.readStripeXeroPostingPrerequisites).toHaveBeenLastCalledWith(CONTACT, "2026-06-01");
  });

  it("shows no contact name, and makes no Xero call, when Xero is not connected", async () => {
    h.state.row = { postFrom: null, stripeContactId: CONTACT };
    h.state.grant = { state: "not-connected" };
    const view = await settings.readStripeXeroPostingSettingsView();
    expect(view.stripeContact).toEqual({ id: CONTACT, name: null, state: "unreadable" });
    expect(view.checks[0]).toEqual({ name: "Xero connected, with permission to post bank transactions", met: false });
    expect(h.getContact).not.toHaveBeenCalled();
  });
});

describe("the preview", () => {
  it("counts and totals fees, payouts and returns apart, lists the fees a lock would re-date and the transfers it would hold", async () => {
    h.state.lockDay = "2026-06-15";
    h.state.facts = [
      payout("po_1", 10_000, "2026-06-12"), payout("po_2", 5_000, "2026-06-22"),
      payoutReturn("txn_r", 5_000, "2026-06-26"),
      fee("txn_1", 300, "2026-06-10"), fee("txn_2", 200, "2026-06-20"), fee("txn_3", -50, "2026-06-25"),
    ];
    const preview = await settings.previewStripeXeroPostings({ postFrom: POST_FROM, stripeContactId: CONTACT });
    expect(preview).toMatchObject({
      postFrom: POST_FROM, stripeContactId: CONTACT, truncated: false, blockers: [],
      lock: { state: "read", day: "2026-06-15" },
      fees: { count: 3, totalCents: 450, earliest: "2026-06-10", latest: "2026-06-25" },
      payouts: { count: 2, totalCents: 15_000, earliest: "2026-06-12", latest: "2026-06-22" },
      payoutReturns: { count: 1, totalCents: 5_000, earliest: "2026-06-26", latest: "2026-06-26" },
      redatedFeeCount: 1, heldTransferCount: 1,
      redatedFees: [{ stripeId: "txn_1", stripeDate: "2026-06-10", amountCents: 300, documentDate: "2026-06-16" }],
      heldTransfers: [{ stripeId: "po_1", stripeDate: "2026-06-12", amountCents: 10_000, kind: "payout" }],
    });
    // Both kinds are read whatever is missing: the preview is of everything that would post once the save passes.
    expect(h.readEligibleStripeXeroFacts).toHaveBeenCalledWith(expect.objectContaining({ postFrom: POST_FROM, fees: true, transfers: true }));
  });

  it("holds a returned payout in a locked period too, and re-dates nothing when Xero has no lock", async () => {
    h.state.facts = [payoutReturn("txn_r", 5_000, "2026-06-10"), fee("txn_1", 300, "2026-06-10")];
    expect(await settings.previewStripeXeroPostings({ postFrom: POST_FROM, stripeContactId: CONTACT })).toMatchObject({ redatedFees: [], heldTransfers: [], lock: { state: "read", day: null } });
    h.state.lockDay = "2026-06-30";
    expect((await settings.previewStripeXeroPostings({ postFrom: POST_FROM, stripeContactId: CONTACT })).heldTransfers).toEqual([{ stripeId: "txn_r", stripeDate: "2026-06-10", amountCents: 5_000, kind: "payout return" }]);
  });

  it("gives the same digest for the same answer and a new one when the date, contact, counts, totals, lock day or fee GST treatment move", async () => {
    h.state.facts = [fee("txn_1", 300, "2026-06-10")];
    const digestOf = async (postFrom = POST_FROM, contact: string | null = CONTACT) => (await settings.previewStripeXeroPostings({ postFrom, stripeContactId: contact })).digest;
    const first = await digestOf();
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(await digestOf()).toBe(first);
    const seen = new Set([first, await digestOf(requireCalendarDate("2026-06-02")), await digestOf(POST_FROM, "contact-other")]);
    h.state.facts = [fee("txn_1", 300, "2026-06-10"), fee("txn_2", 200, "2026-06-11")];
    seen.add(await digestOf());
    h.state.facts = [fee("txn_1", 301, "2026-06-10")];
    seen.add(await digestOf());
    h.state.facts = [payout("po_1", 300, "2026-06-10")];
    seen.add(await digestOf());
    h.state.facts = [fee("txn_1", 300, "2026-06-10")];
    h.state.lockDay = "2026-06-05";
    seen.add(await digestOf());
    // The fees would post under another treatment than the one the treasurer confirmed beside the preview.
    h.state.feeTaxTreatment = "INPUT_GST";
    seen.add(await digestOf());
    expect(seen.size).toBe(8);
  });

  it("says so when Xero's lock date cannot be read, rather than previewing as if nothing were locked", async () => {
    h.state.lockDay = "throws";
    const preview = await settings.previewStripeXeroPostings({ postFrom: POST_FROM, stripeContactId: CONTACT });
    expect(preview.lock).toEqual({ state: "unreadable" });
    expect(preview.blockers).toEqual(["Xero's lock date could not be read, so the app cannot say which fees would be re-dated or which payouts held. Try again."]);
  });

  it("stops at its limit and says the counts are a floor", async () => {
    h.state.facts = Array.from({ length: settings.STRIPE_XERO_PREVIEW_LIMIT + 5 }, (_, index) => fee(`txn_${index}`, 100, "2026-06-10"));
    const preview = await settings.previewStripeXeroPostings({ postFrom: POST_FROM, stripeContactId: CONTACT });
    expect(preview.truncated).toBe(true);
    expect(preview.fees.count).toBe(settings.STRIPE_XERO_PREVIEW_LIMIT);
  });

  it("lists at most a screenful of re-dated fees but counts them all", async () => {
    h.state.lockDay = "2026-06-15";
    h.state.facts = Array.from({ length: 150 }, (_, index) => fee(`txn_${index}`, 100, "2026-06-10"));
    const preview = await settings.previewStripeXeroPostings({ postFrom: POST_FROM, stripeContactId: CONTACT });
    expect(preview.redatedFeeCount).toBe(150);
    expect(preview.redatedFees).toHaveLength(100);
  });
});

describe("saving: switching posting on", () => {
  it("writes the start date, the contact and who saved, with an audit row, when everything is in place", async () => {
    h.state.facts = [fee("txn_1", 300, "2026-06-10")];
    const result = await switchOn();
    expect(result).toEqual({ ok: true, changed: true, postFrom: POST_FROM, stripeContactId: CONTACT });
    expect(h.prisma.$transaction).toHaveBeenCalledWith(expect.any(Function), { isolationLevel: "Serializable" });
    const written = { postFrom: dateOnly(POST_FROM), stripeContactId: CONTACT, updatedByMemberId: "member-treasurer" };
    expect(h.prisma.stripeXeroPostingSettings.upsert).toHaveBeenCalledWith({ where: { id: "default" }, create: { id: "default", ...written }, update: written });
    expect(h.prisma.auditLog.create).toHaveBeenCalledTimes(1);
    expect(h.prisma.auditLog.create.mock.calls[0]).toMatchObject([{ data: {
      action: "STRIPE_XERO_POSTING_SETTINGS_SAVED", memberId: "member-treasurer", entityType: "StripeXeroPostingSettings", entityId: "default",
      category: "admin", severity: "important", outcome: "success",
      metadata: { before: { postFrom: null, stripeContactId: null }, after: { postFrom: POST_FROM, stripeContactId: CONTACT } },
    } }]);
  });

  it("refuses while posting is not released, before reading anything", async () => {
    h.state.released = false;
    expect(await switchOn({ previewDigest: "any" })).toEqual({ ok: false, status: 400, error: STRIPE_XERO_POSTING_NOT_RELEASED_MESSAGE, reasons: [STRIPE_XERO_POSTING_NOT_RELEASED_MESSAGE] });
    expectNothingWritten();
  });

  it.each([
    [{ state: "not-connected" } satisfies Grant, `Xero is not connected. Connect it under ${adminMenuPath("xero-setup")} first.`],
    [{ state: "missing", missing: ["accounting.banktransactions"] } satisfies Grant, "Reconnect Xero: this connection was made before the app asked for accounting.banktransactions"],
    [{ state: "unknown" } satisfies Grant, "The Xero connection's permissions could not be read, so the app cannot tell whether it may post bank transactions. Reconnect Xero, then try again."],
  ])("refuses without the bank-transaction scope: %j", async (grant, reason) => {
    const previewDigest = (await settings.previewStripeXeroPostings({ postFrom: POST_FROM, stripeContactId: CONTACT })).digest;
    h.state.grant = grant;
    const result = await switchOn({ previewDigest });
    expect(result).toMatchObject({ ok: false, status: 400 });
    expect(result.ok === false && result.reasons.some((entry) => entry.startsWith(reason))).toBe(true);
    expectNothingWritten();
  });

  it("refuses while a fee or a transfer prerequisite is unset, naming each once", async () => {
    h.state.prerequisites = [
      account("stripeBankAccount", null, ["fees", "transfers"]), account("stripeFees", "404", ["fees"]),
      account("memberReceiptsBankAccount", null, ["transfers"]), { name: "Stripe supplier contact", neededBy: ["fees"], met: false },
    ];
    expect(await switchOn({ stripeContactId: null })).toMatchObject({
      ok: false, status: 400,
      reasons: ["Set these first: stripeBankAccount account mapping; memberReceiptsBankAccount account mapping; Stripe supplier contact."],
    });
    expectNothingWritten();
  });

  it("refuses a mapped account the chart no longer lists, or lists as the wrong kind", async () => {
    h.state.chart = { kind: "chart", accounts: [{ code: "606", name: "Stripe", type: "REVENUE", class: "REVENUE" }, CHART[1]!] };
    const result = await switchOn();
    expect(result).toMatchObject({ ok: false, status: 400 });
    expect(result.ok === false && result.reasons).toEqual([
      expect.stringMatching(/^Stripe Bank Account needs /),
      "The code chosen for Stripe Payouts Bank Account is not an active account in the connected Xero organisation; refresh the chart of accounts and choose again.",
    ]);
    expectNothingWritten();
  });

  it("refuses with 503 when the chart cannot be read", async () => {
    h.state.chart = { kind: "unavailable" };
    expect(await switchOn()).toMatchObject({ ok: false, status: 503, reasons: ["Xero's chart of accounts could not be read, so the mapped accounts could not be confirmed. Try again."] });
    expectNothingWritten();
  });

  it.each([
    [{ contactID: CONTACT, name: "Stripe", contactStatus: "ARCHIVED" }, 400, "The Stripe supplier contact \"Stripe\" is not active in Xero. Choose an active contact."],
    [null, 400, "The Stripe supplier contact chosen is not in the connected Xero organisation. Choose another."],
    // Xero answered, but about another contact: its name and standing are not the chosen one's.
    [{ contactID: "contact-someone-else", name: "A. Member", contactStatus: "ACTIVE" }, 400, "The Stripe supplier contact chosen is not in the connected Xero organisation. Choose another."],
    ["throws" as const, 503, "The Stripe supplier contact could not be read from Xero. Try again."],
  ])("refuses a contact that is not active in Xero: %j", async (contact, status, reason) => {
    h.state.contact = contact;
    expect(await switchOn()).toMatchObject({ ok: false, status, reasons: [reason] });
    expectNothingWritten();
  });

  it("refuses while Xero disagrees with the club's tax treatment, and with 503 when that cannot be checked", async () => {
    h.state.taxHealth = { checked: true, problems: ["The tax code in force is archived in Xero."] };
    expect(await switchOn()).toMatchObject({ ok: false, status: 400, reasons: ["The tax code in force is archived in Xero."] });
    h.state.taxHealth = { checked: false, problems: [] };
    expect(await switchOn()).toMatchObject({ ok: false, status: 503, reasons: ["Xero's tax settings could not be checked. Try again."] });
    h.state.taxHealth = "throws";
    expect(await switchOn()).toMatchObject({ ok: false, status: 503, reasons: ["Xero's tax settings could not be checked. Try again."] });
    expectNothingWritten();
  });

  it("refuses until a sweep of Stripe's balance records has finished", async () => {
    h.state.lastSweepAt = null;
    expect(await switchOn()).toMatchObject({ ok: false, status: 400, reasons: ["No sweep of Stripe's balance records has finished yet, so the app does not hold the fees and payouts to post. It runs with the payments cron; try again after its next run."] });
    expectNothingWritten();
  });

  it("refuses a start date before the oldest Stripe record held, and accepts that day itself", async () => {
    h.state.oldestEvidenceAt = new Date("2026-06-02T00:00:00.000Z");
    expect(await switchOn()).toMatchObject({ ok: false, status: 400, reasons: ["The start date is before the oldest Stripe record the app holds (2026-06-02). Choose 2026-06-02 or later."] });
    expectNothingWritten();
    h.state.oldestEvidenceAt = new Date("2026-06-01T00:00:00.000Z");
    expect(await switchOn()).toMatchObject({ ok: true, changed: true });
  });

  it("refuses a start date before today while no Stripe record is held at all", async () => {
    h.state.oldestEvidenceAt = null;
    expect(await switchOn()).toMatchObject({ ok: false, status: 400, reasons: ["The app holds no Stripe records yet, so the start date cannot be before today (2026-07-01)."] });
    expectNothingWritten();
  });

  it("refuses with 503 when Xero's lock date cannot be read", async () => {
    const previewDigest = (await settings.previewStripeXeroPostings({ postFrom: POST_FROM, stripeContactId: CONTACT })).digest;
    h.state.lockDay = "throws";
    expect(await switchOn({ previewDigest })).toMatchObject({ ok: false, status: 503, reasons: [expect.stringMatching(/^Xero's lock date could not be read/)] });
    expectNothingWritten();
  });

  it("refuses without the confirmation tick", async () => {
    expect(await switchOn({ confirmed: false })).toMatchObject({ ok: false, status: 400, reasons: ["Read the preview and tick the confirmation before saving a start date."] });
    expectNothingWritten();
  });

  it("refuses with 409 a preview that is no longer what would post", async () => {
    h.state.facts = [fee("txn_1", 300, "2026-06-10")];
    const previewDigest = (await settings.previewStripeXeroPostings({ postFrom: POST_FROM, stripeContactId: CONTACT })).digest;
    h.state.facts = [fee("txn_1", 300, "2026-06-10"), fee("txn_2", 200, "2026-06-30")];
    const stale = "What would post has changed since the preview was read. Read the new preview, then save again.";
    expect(await switchOn({ previewDigest })).toEqual({ ok: false, status: 409, error: stale, reasons: [stale] });
    expect(await switchOn({ previewDigest: null })).toMatchObject({ ok: false, status: 409 });
    expectNothingWritten();
  });

  it("holds a changed start date to the same rules as a first one", async () => {
    h.state.row = { postFrom: dateOnly("2026-06-10"), stripeContactId: CONTACT };
    h.state.lastSweepAt = null;
    expect(await switchOn()).toMatchObject({ ok: false, status: 400 });
    expectNothingWritten();
  });

  it("refuses with 409 when another save landed while this one was being checked", async () => {
    h.state.rowInTransaction = { postFrom: dateOnly("2026-06-20"), stripeContactId: CONTACT };
    expect(await switchOn()).toMatchObject({ ok: false, status: 409, reasons: [CHANGED_ELSEWHERE] });
    expectNothingWritten();
  });
});

describe("saving: only over the settings the screen read", () => {
  const save = (input: { postFrom: typeof POST_FROM | null; stripeContactId: string | null; loaded: ReturnType<typeof loadedNow> }) =>
    settings.saveStripeXeroPostingSettings({ ...input, confirmed: false, previewDigest: null, actingMemberId: "member-treasurer", request: request() });

  it("refuses with 409 a screen left open while someone else switched posting on: its stale empty date switches nothing off", async () => {
    // The screen read "off, no contact"; since then another officer saved a start date and a contact.
    h.state.row = { postFrom: dateOnly(POST_FROM), stripeContactId: CONTACT };
    const result = await save({ postFrom: null, stripeContactId: "contact-new", loaded: { postFrom: null, stripeContactId: null } });
    expect(result).toEqual({ ok: false, status: 409, error: CHANGED_ELSEWHERE, reasons: [CHANGED_ELSEWHERE] });
    expectNothingWritten();
  });

  it("refuses a screen that read another contact, and saves the same change from one that read the row as it is", async () => {
    h.state.row = { postFrom: null, stripeContactId: CONTACT };
    expect(await save({ postFrom: null, stripeContactId: null, loaded: { postFrom: null, stripeContactId: "contact-old" } })).toMatchObject({ ok: false, status: 409 });
    expectNothingWritten();
    expect(await save({ postFrom: null, stripeContactId: null, loaded: loadedNow() })).toMatchObject({ ok: true, changed: true });
  });

  it("answers a save that is already what is stored as unchanged, whatever the screen read: a repeated save is not a conflict", async () => {
    h.state.row = { postFrom: null, stripeContactId: CONTACT };
    expect(await save({ postFrom: null, stripeContactId: CONTACT, loaded: { postFrom: null, stripeContactId: null } })).toEqual({ ok: true, changed: false, postFrom: null, stripeContactId: CONTACT });
    expectNothingWritten();
  });
});

describe("saving: what needs none of the checks", () => {
  const save = (input: { postFrom: typeof POST_FROM | null; stripeContactId: string | null }) =>
    settings.saveStripeXeroPostingSettings({ ...input, confirmed: false, previewDigest: null, loaded: loadedNow(), actingMemberId: "member-treasurer", request: request() });

  beforeEach(() => {
    // Everything a start date needs is missing, and posting is not released.
    Object.assign(h.state, { released: false, grant: { state: "not-connected" }, prerequisites: [], chart: { kind: "unavailable" }, contact: "throws", taxHealth: "throws", lastSweepAt: null, lockDay: "throws" });
  });

  it("clears the start date, which switches posting off", async () => {
    h.state.row = { postFrom: dateOnly(POST_FROM), stripeContactId: CONTACT };
    expect(await save({ postFrom: null, stripeContactId: CONTACT })).toEqual({ ok: true, changed: true, postFrom: null, stripeContactId: CONTACT });
    const written = { postFrom: null, stripeContactId: CONTACT, updatedByMemberId: "member-treasurer" };
    expect(h.prisma.stripeXeroPostingSettings.upsert).toHaveBeenCalledWith({ where: { id: "default" }, create: { id: "default", ...written }, update: written });
    expect(h.prisma.auditLog.create.mock.calls[0]).toMatchObject([{ data: { metadata: { before: { postFrom: POST_FROM, stripeContactId: CONTACT }, after: { postFrom: null, stripeContactId: CONTACT } } } }]);
    expect(h.getContact).not.toHaveBeenCalled();
    expect(h.readEligibleStripeXeroFacts).not.toHaveBeenCalled();
  });

  it("switches posting off over a contact id stored by hand, writing that id back byte for byte", async () => {
    for (const handStored of [" abc ", ""]) {
      vi.clearAllMocks();
      h.state.row = { postFrom: dateOnly(POST_FROM), stripeContactId: handStored };
      expect(await save({ postFrom: null, stripeContactId: handStored })).toEqual({ ok: true, changed: true, postFrom: null, stripeContactId: handStored });
      const written = { postFrom: null, stripeContactId: handStored, updatedByMemberId: "member-treasurer" };
      expect(h.prisma.stripeXeroPostingSettings.upsert).toHaveBeenCalledWith({ where: { id: "default" }, create: { id: "default", ...written }, update: written });
    }
  });

  it("changes or clears the contact while posting is off", async () => {
    expect(await save({ postFrom: null, stripeContactId: "contact-new" })).toMatchObject({ ok: true, changed: true, stripeContactId: "contact-new" });
    h.state.row = { postFrom: null, stripeContactId: "contact-new" };
    expect(await save({ postFrom: null, stripeContactId: null })).toMatchObject({ ok: true, changed: true, stripeContactId: null });
    expect(h.getContact).not.toHaveBeenCalled();
  });

  it("writes nothing, and no audit row, when nothing changes", async () => {
    h.state.row = { postFrom: dateOnly(POST_FROM), stripeContactId: CONTACT };
    expect(await save({ postFrom: POST_FROM, stripeContactId: CONTACT })).toEqual({ ok: true, changed: false, postFrom: POST_FROM, stripeContactId: CONTACT });
    expectNothingWritten();
  });
});

describe("saving: a new contact while the start date stays", () => {
  const save = (stripeContactId: string | null) =>
    settings.saveStripeXeroPostingSettings({ postFrom: POST_FROM, stripeContactId, confirmed: false, previewDigest: null, loaded: loadedNow(), actingMemberId: "member-treasurer", request: request() });

  beforeEach(() => {
    h.state.row = { postFrom: dateOnly(POST_FROM), stripeContactId: CONTACT };
  });

  it("takes an active Xero contact with no preview and no tick", async () => {
    h.state.contact = { contactID: "contact-new", name: "Stripe Payments", contactStatus: "ACTIVE" };
    expect(await save("contact-new")).toEqual({ ok: true, changed: true, postFrom: POST_FROM, stripeContactId: "contact-new" });
    expect(h.readEligibleStripeXeroFacts).not.toHaveBeenCalled();
  });

  it("refuses an archived contact, and refuses to leave fees with no contact at all", async () => {
    h.state.contact = { contactID: "contact-new", name: "Old Stripe", contactStatus: "ARCHIVED" };
    expect(await save("contact-new")).toMatchObject({ ok: false, status: 400, reasons: ["The Stripe supplier contact \"Old Stripe\" is not active in Xero. Choose an active contact."] });
    expect(await save(null)).toMatchObject({ ok: false, status: 400, reasons: ["Fees cannot post without a Stripe supplier contact. Choose one, or clear the start date to switch posting off."] });
    expectNothingWritten();
  });
});

describe("the health line", () => {
  it("reads no setup while posting is off or not released, and reports nothing when nothing failed", async () => {
    expect(await settings.readStripeXeroPostingHealth()).toEqual({ problems: [] });
    h.state.row = { postFrom: dateOnly(POST_FROM), stripeContactId: CONTACT };
    h.state.released = false;
    expect(await settings.readStripeXeroPostingHealth()).toEqual({ problems: [] });
    expect(h.readStripeXeroPostingPrerequisites).not.toHaveBeenCalled();
  });

  it("pins the advice wording once: what Retry does while posting is on and while it is off", () => {
    expect(STRIPE_XERO_HELD_WHILE_ON).toBe("Unlock the period in Xero and press Retry, or, if it was already entered by hand, use Resolve in Xero with that entry's date and amount in the reason. Retry cancels a held payout dated before the current start date: enter that one in Xero by hand if it is not already there.");
    expect(STRIPE_XERO_WHILE_OFF).toBe("While posting is switched off, Retry sends nothing new: it adopts the document if Xero already holds one for this posting, and otherwise cancels the posting. Enter a cancelled one in Xero by hand.");
    expect(STRIPE_XERO_SWITCH_ON_FIRST).toBe("Or switch posting on again before pressing Retry.");
  });

  it("still reports held and failed postings after posting is switched off, with what Retry then does", async () => {
    h.state.failedOps = [
      { queueType: "STRIPE_PAYOUT_TRANSFER", lastErrorCode: "XERO_PERIOD_LOCKED", _count: { _all: 2 } },
      { queueType: "STRIPE_FEE_POSTING", lastErrorCode: "XERO_VALIDATION", _count: { _all: 1 } },
    ];
    // While off a retry adopts what Xero holds or cancels (`planStripeXeroCancel`); this release can switch on, so that is offered.
    const whileOff = `${STRIPE_XERO_WHILE_OFF} ${STRIPE_XERO_SWITCH_ON_FIRST}`;
    expect((await settings.readStripeXeroPostingHealth()).problems).toEqual([
      `2 Stripe payouts or payout returns are held because their period is locked in Xero: see ${OPERATIONS}. ${whileOff}`,
      `1 Stripe fee or payout posting failed: see ${OPERATIONS}. ${whileOff}`,
    ]);
    expect(h.readStripeXeroPostingPrerequisites).not.toHaveBeenCalled();
  });

  it("gives the switched-off advice while posting is not released, without offering to switch posting on", async () => {
    h.state.row = { postFrom: dateOnly(POST_FROM), stripeContactId: CONTACT };
    h.state.released = false;
    h.state.failedOps = [{ queueType: "STRIPE_PAYOUT_RETURN_TRANSFER", lastErrorCode: "XERO_PERIOD_LOCKED", _count: { _all: 1 } }];
    expect((await settings.readStripeXeroPostingHealth()).problems).toEqual([
      `1 Stripe payout or payout return is held because its period is locked in Xero: see ${OPERATIONS}. ${STRIPE_XERO_WHILE_OFF}`,
    ]);
  });

  it("counts a fee that failed with the period-locked code as failed, never held (the report's rule)", async () => {
    h.state.row = { postFrom: dateOnly(POST_FROM), stripeContactId: CONTACT };
    h.state.failedOps = [{ queueType: "STRIPE_FEE_POSTING", lastErrorCode: "XERO_PERIOD_LOCKED", _count: { _all: 1 } }];
    expect((await settings.readStripeXeroPostingHealth()).problems).toEqual([`1 Stripe fee or payout posting failed: see ${OPERATIONS}.`]);
  });

  it("is clean while posting is on and nothing is wrong", async () => {
    h.state.row = { postFrom: dateOnly(POST_FROM), stripeContactId: CONTACT };
    expect(await settings.readStripeXeroPostingHealth()).toEqual({ problems: [] });
    expect(h.prisma.xeroSyncOperation.groupBy).toHaveBeenCalledWith({
      by: ["queueType", "lastErrorCode"], _count: { _all: true },
      where: { status: "FAILED", manuallyResolvedAt: null, queueType: { in: ["STRIPE_FEE_POSTING", "STRIPE_PAYOUT_TRANSFER", "STRIPE_PAYOUT_RETURN_TRANSFER"] } },
    });
  });

  it("reports a missing prerequisite, a missing scope, held payouts and failed postings while posting is on", async () => {
    h.state.row = { postFrom: dateOnly(POST_FROM), stripeContactId: null };
    h.state.prerequisites = [account("stripeBankAccount", "606", ["fees", "transfers"]), { name: "Stripe supplier contact", neededBy: ["fees"], met: false }];
    h.state.grant = { state: "missing", missing: ["accounting.banktransactions"] };
    h.state.failedOps = [
      { queueType: "STRIPE_PAYOUT_TRANSFER", lastErrorCode: "XERO_PERIOD_LOCKED", _count: { _all: 1 } },
      { queueType: "STRIPE_PAYOUT_RETURN_TRANSFER", lastErrorCode: "XERO_PERIOD_LOCKED", _count: { _all: 1 } },
      { queueType: "STRIPE_FEE_POSTING", lastErrorCode: "XERO_VALIDATION", _count: { _all: 1 } },
      { queueType: "STRIPE_PAYOUT_TRANSFER", lastErrorCode: null, _count: { _all: 3 } },
    ];
    const { problems } = await settings.readStripeXeroPostingHealth();
    expect(problems).toEqual([
      "Stripe fee and payout posting is on but cannot post until these are set: Stripe supplier contact.",
      expect.stringMatching(/^Reconnect Xero: this connection was made before the app asked for accounting\.banktransactions/),
      `2 Stripe payouts or payout returns are held because their period is locked in Xero: see ${OPERATIONS}. ${STRIPE_XERO_HELD_WHILE_ON}`,
      `4 Stripe fee or payout postings failed: see ${OPERATIONS}.`,
    ]);
  });

  it("uses the singular for one held payout and one failed posting", async () => {
    h.state.row = { postFrom: dateOnly(POST_FROM), stripeContactId: CONTACT };
    h.state.failedOps = [{ queueType: "STRIPE_PAYOUT_RETURN_TRANSFER", lastErrorCode: "XERO_PERIOD_LOCKED", _count: { _all: 1 } }, { queueType: "STRIPE_FEE_POSTING", lastErrorCode: "OTHER", _count: { _all: 1 } }];
    expect((await settings.readStripeXeroPostingHealth()).problems).toEqual([
      `1 Stripe payout or payout return is held because its period is locked in Xero: see ${OPERATIONS}. ${STRIPE_XERO_HELD_WHILE_ON}`,
      `1 Stripe fee or payout posting failed: see ${OPERATIONS}.`,
    ]);
  });
});
