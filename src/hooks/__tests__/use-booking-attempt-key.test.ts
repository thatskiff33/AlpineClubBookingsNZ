// @vitest-environment jsdom

/** ALP-1093 (`INV-PAY-182`): two presses of one page that overlap, whichever reply comes first. */
import { renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useBookingAttemptKey } from "@/hooks/use-booking-attempt-key";
import { BOOKING_ATTEMPT_DIFFERENT_CODE, BOOKING_CREATE_CONTENDED_CODE } from "@/lib/booking-create-attempt";

const SAVED = { status: 201, data: { id: "booking-1" } };
const REFUSED = { status: 409, data: { error: "Not on those dates." } };
const BUSY = { status: 503, data: { code: BOOKING_CREATE_CONTENDED_CODE } };

const SHOWN = { quotedPriceCents: 24_000, useCredit: false };

function page() {
  const startPress = renderHook(() => useBookingAttemptKey()).result.current;
  return () => startPress(SHOWN);
}

afterEach(() => vi.unstubAllGlobals());

describe("useBookingAttemptKey", () => {
  it("a late reply for a finished key leaves the next press's key alone", () => {
    const startPress = page();
    const [first, second] = [startPress(), startPress()];
    expect(second.attempt).toEqual(first.attempt);
    first.answered(SAVED);

    const third = startPress();
    expect(third.attempt?.key).not.toBe(first.attempt?.key);
    second.answered({ status: 409, data: { code: BOOKING_ATTEMPT_DIFFERENT_CODE, bookingId: "booking-1" } });
    expect(startPress().attempt?.key).toBe(third.attempt?.key);
  });

  it("a refusal does not vouch for a press that started after it and never answered", () => {
    const startPress = page();
    const first = startPress();
    startPress();
    first.answered(REFUSED);
    expect(startPress().answered(BUSY)).toBe(true);
  });

  it("does not trust a busy reply that a later press has overtaken", () => {
    const startPress = page();
    const first = startPress();
    startPress();
    expect(first.answered(BUSY)).toBe(true);
  });

  it("trusts a busy reply again once both overlapping presses were refused, in either order", () => {
    for (const inOrder of [true, false]) {
      const startPress = page();
      const pair = [startPress(), startPress()];
      for (const press of inOrder ? pair : pair.reverse()) press.answered(REFUSED);
      expect(startPress().answered(BUSY)).toBe(false);
    }
  });

  it("does not trust a busy reply for a key another press has settled", () => {
    const startPress = page();
    const [first, second] = [startPress(), startPress()];
    first.answered(SAVED);
    startPress();
    expect(second.answered(BUSY)).toBe(true);
  });

  it("trusts a busy reply while every press has had a plain answer", () => {
    const startPress = page();
    startPress().answered(REFUSED);
    expect(startPress().answered(BUSY)).toBe(false);
    expect(startPress().answered(BUSY)).toBe(false);
  });

  it("sends what the page was showing with its key", () => {
    expect(page()().attempt).toEqual({ ...SHOWN, key: expect.stringMatching(/^[0-9a-f-]{36}$/) });
  });

  it.each([["no randomUUID", {}], ["no crypto at all", undefined]])("with %s, as over plain HTTP, presses without a key and still doubts a busy reply after a lost one", (_name, crypto) => {
    vi.stubGlobal("crypto", crypto);
    const startPress = page();
    const first = startPress();
    expect(first.attempt).toBeUndefined();
    expect(first.answered(BUSY)).toBe(false);
    startPress();
    expect(startPress().answered(BUSY)).toBe(true);
  });
});
