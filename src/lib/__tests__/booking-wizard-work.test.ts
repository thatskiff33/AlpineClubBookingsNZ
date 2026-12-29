// @vitest-environment jsdom

import { afterEach, describe, expect, it } from "vitest";
import {
  clearWizardWork,
  loadWizardWork,
  peekWizardWork,
  reconcileRestoredWork,
  saveWizardWork,
  type SavedWizardWork,
} from "@/lib/booking-wizard-work";
import { parseCalendarDate, type CalendarDate } from "@/lib/club-time";
import { MEMBER_GUEST_CONSENT_PREVIEW_VALUES } from "@/lib/member-guest-consent-preview";
import { madeUpPressKey } from "./support/made-up-press-key";

const STORAGE_KEY = "booking-wizard-work";
const TODAY = parseCalendarDate("2026-07-01") as CalendarDate;

function work(overrides: Partial<SavedWizardWork> = {}): SavedWizardWork {
  return {
    memberId: "member-1",
    lodgeId: "lodge-a",
    checkIn: "2026-08-01",
    checkOut: "2026-08-03",
    step: "review",
    guests: [
      { firstName: "Jo", lastName: "Member", ageTier: "ADULT", isMember: true, memberId: "member-1" },
      {
        firstName: "Sam",
        lastName: "Friend",
        ageTier: "CHILD",
        isMember: false,
        stayStart: "2026-08-01",
        stayEnd: "2026-08-02",
      },
    ],
    notes: "",
    perGuestDatesEnabled: true,
    multiDateRangesEnabled: false,
    expectedArrivalTime: "18:00",
    requestedRoomId: null,
    cancelIfGuestsBumped: true,
    groupTrip: false,
    groupPaymentMode: "EACH_PAYS_OWN",
    memberReviewJustification: "",
    useCredit: false,
    attendingWorkParty: false,
    selectedWorkPartyEventId: null,
    waitlistAlternateLodgeIds: [],
    selfSeedSettled: true,
    attemptKey: null,
    ...overrides,
  };
}

afterEach(() => window.sessionStorage.clear());

describe("booking wizard work storage (#4950)", () => {
  it("can be looked at before the member is known, whoever's it is, and is left in place", () => {
    expect(peekWizardWork()).toBeNull();
    saveWizardWork(work({ memberId: "member-2" }));
    const raw = window.sessionStorage.getItem(STORAGE_KEY);
    expect(peekWizardWork()).toEqual(work({ memberId: "member-2" }));
    expect(window.sessionStorage.getItem(STORAGE_KEY)).toBe(raw);

    for (const unreadable of ["{not json", JSON.stringify({ version: 1 })]) {
      window.sessionStorage.setItem(STORAGE_KEY, unreadable);
      expect(peekWizardWork()).toBeNull();
      expect(window.sessionStorage.getItem(STORAGE_KEY)).toBe(unreadable);
    }
  });

  it("round-trips through sessionStorage and never localStorage", () => {
    saveWizardWork(work());
    expect(loadWizardWork("member-1")).toEqual(work());
    expect(window.localStorage.length).toBe(0);
  });

  it("keeps only the whitelisted guest fields", () => {
    const guest = { ...work().guests[1], dateOfBirth: "2018-01-01", passport: "X" };
    saveWizardWork(work({ guests: [guest] }));
    const raw = window.sessionStorage.getItem(STORAGE_KEY) ?? "";
    expect(raw).not.toContain("dateOfBirth");
    expect(raw).not.toContain("passport");
  });

  it.each(MEMBER_GUEST_CONSENT_PREVIEW_VALUES)(
    "keeps the %s consent preview of a member added from outside the family",
    (memberGuestConsentPreview) => {
      const outsider = {
        firstName: "Pat",
        lastName: "Outsider",
        ageTier: "ADULT" as const,
        isMember: true,
        memberId: "member-9",
        memberGuestConsentPreview,
      };
      saveWizardWork(work({ guests: [outsider] }));
      expect(loadWizardWork("member-1")?.guests).toEqual([outsider]);
    },
  );

  // `INV-PAY-182`: a press after a reload has to say which press it repeats.
  it("keeps the key of a press the server has not answered for, but nothing that is not one", () => {
    const attemptKey = madeUpPressKey(1);
    saveWizardWork(work({ attemptKey }));
    expect(loadWizardWork("member-1")).toEqual(work({ attemptKey }));
    saveWizardWork(work({ attemptKey: "1" }));
    expect(loadWizardWork("member-1")).toEqual(work({ attemptKey }));
  });

  it("does not keep the payment method, which is payment state", () => {
    saveWizardWork({ ...work(), paymentMethod: "internet_banking" } as SavedWizardWork);
    expect(window.sessionStorage.getItem(STORAGE_KEY)).not.toContain("paymentMethod");
    expect(loadWizardWork("member-1")).toEqual(work());
  });

  it("keeps the copy, minus the blank, when a guest's own date was cleared", () => {
    const sam = work().guests[1];
    saveWizardWork(work({ guests: [{ ...sam, stayStart: "", stayEnd: "" }] }));
    expect(loadWizardWork("member-1")?.guests).toEqual([
      { firstName: "Sam", lastName: "Friend", ageTier: "CHILD", isMember: false },
    ]);
  });

  it("leaves the earlier copy alone when a later state does not fit the saved shape", () => {
    saveWizardWork(work({ notes: "first" }));
    saveWizardWork(work({ notes: "second", checkIn: "not a date" }));
    expect(loadWizardWork("member-1")).toEqual(work({ notes: "first" }));
  });

  it("removes a copy for another member, with another version, or unreadable", () => {
    saveWizardWork(work());
    expect(loadWizardWork("member-2")).toBeNull();
    expect(window.sessionStorage.getItem(STORAGE_KEY)).toBeNull();

    window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify({ ...work(), version: 1 }));
    expect(loadWizardWork("member-1")).toBeNull();
    expect(window.sessionStorage.getItem(STORAGE_KEY)).toBeNull();

    window.sessionStorage.setItem(STORAGE_KEY, "{not json");
    expect(loadWizardWork("member-1")).toBeNull();
    expect(window.sessionStorage.getItem(STORAGE_KEY)).toBeNull();
  });

  it("never writes, and on read removes, a malformed date or a step the wizard cannot resume", () => {
    // Written straight to storage: `saveWizardWork` refuses to write these.
    for (const bad of [
      { checkIn: "2026-02-30" },
      { step: "pay" as SavedWizardWork["step"] },
    ]) {
      saveWizardWork(work(bad));
      expect(window.sessionStorage.getItem(STORAGE_KEY)).toBeNull();
      window.sessionStorage.setItem(
        STORAGE_KEY,
        JSON.stringify({ ...work(bad), version: 2 }),
      );
      expect(loadWizardWork("member-1")).toBeNull();
      expect(window.sessionStorage.getItem(STORAGE_KEY)).toBeNull();
    }
  });

  it("clears", () => {
    saveWizardWork(work());
    clearWizardWork();
    expect(loadWizardWork("member-1")).toBeNull();
  });
});

describe("reconcileRestoredWork (#4950)", () => {
  const context = { bookableLodgeIds: ["lodge-a"], today: TODAY };

  it("keeps work whose lodge and dates still stand", () => {
    expect(reconcileRestoredWork(work(), context)).toEqual(work());
  });

  it("keeps a stay starting today", () => {
    const today = work({ checkIn: "2026-07-01", checkOut: "2026-07-02" });
    expect(reconcileRestoredWork(today, context)).toEqual(today);
  });

  it("discards everything when the lodge is no longer bookable", () => {
    expect(reconcileRestoredWork(work({ lodgeId: "lodge-b" }), context)).toBeNull();
  });

  it.each([
    ["past", "2026-06-30", "2026-07-02"],
    ["reversed", "2026-08-03", "2026-08-01"],
    ["empty", "2026-08-01", "2026-08-01"],
  ])("drops %s dates and what hangs off them, keeping the party", (_label, checkIn, checkOut) => {
    const attemptKey = madeUpPressKey(1);
    const restored = reconcileRestoredWork(work({ checkIn, checkOut, attemptKey }), context);
    expect(restored).toMatchObject({
      checkIn: null,
      checkOut: null,
      step: "dates",
      perGuestDatesEnabled: false,
      multiDateRangesEnabled: false,
      expectedArrivalTime: "18:00",
    });
    expect(restored?.attemptKey).toBe(attemptKey);
    expect(restored?.guests).toEqual([
      work().guests[0],
      { firstName: "Sam", lastName: "Friend", ageTier: "CHILD", isMember: false },
    ]);
  });
});
