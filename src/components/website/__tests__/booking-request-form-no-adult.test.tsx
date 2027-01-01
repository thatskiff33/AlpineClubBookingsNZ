// @vitest-environment jsdom

import { act, fireEvent, render, screen } from "@/lib/__tests__/support/club-time-render";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BookingRequestForm } from "@/components/website/booking-request-form";

vi.mock("@/lib/use-age-tier-options", () => ({
  useAgeTierOptions: () => [{ tier: "ADULT", label: "Adult" }, { tier: "CHILD", label: "Child" }],
}));

/** `INV-HOST-061`: the public form shows the nights, and never stops anybody. */
const club = { name: "Alpine Club", lodgeName: "The Lodge", lodgeCapacity: 20 } as unknown as Parameters<typeof BookingRequestForm>[0]["club"];
const NIGHTS = ["2026-09-04", "2026-09-05"];
type Quote = { resolve: (body: object, ok?: boolean) => Promise<void>; body: Record<string, unknown> };
let quotes: Quote[];
let submitted: unknown[];
let showPricing: boolean;
let lodges: object[];

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  quotes = [];
  submitted = [];
  showPricing = false;
  lodges = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: { body?: string }) => {
    if (url.endsWith("/settings")) return { ok: true, json: async () => ({ showPricingToNonMembers: showPricing, lodges, defaultLodgeCapacity: 20 }) };
    if (!url.endsWith("/quote")) {
      submitted.push(JSON.parse(init!.body!));
      return { ok: true, json: async () => ({}) };
    }
    return new Promise((resolve) => {
      quotes.push({
        body: JSON.parse(init!.body!),
        resolve: (body, ok = true) => act(async () => { resolve({ ok, json: async () => body }); }),
      });
    });
  }));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const wait = () => act(async () => { await vi.advanceTimersByTimeAsync(500); });
const fill = (id: string, value: string) => fireEvent.change(document.getElementById(id)!, { target: { value } });
async function childAlone() {
  render(<BookingRequestForm club={club} />);
  await wait();
  fill("checkIn", "2026-09-04");
  fill("checkOut", "2026-09-06");
  fill("guest-0-firstName", "Mia");
  fill("guest-0-lastName", "Reid");
  fill("guest-0-ageTier", "CHILD");
  await wait();
}
const box = () => screen.queryByText(/No adult is staying with a child on/);

describe.each([true, false])("with prices shown: %s", (shown) => {
  beforeEach(() => { showPricing = shown; });

  it("shows the nights as information, and the request can still be sent", async () => {
    await childAlone();
    expect(quotes.at(-1)!.body).toMatchObject({ checkIn: "2026-09-04", checkOut: "2026-09-06", guests: [{ ageTier: "CHILD" }] });
    await quotes.at(-1)!.resolve({ showPricing: shown, indicativePriceCents: shown ? 100 : null, uncoveredNights: NIGHTS });
    const shownIn = box()!.closest("[role=status]")!;
    expect(shownIn.textContent).toMatch(/4 Sept 2026 and .*5 Sept 2026/);
    expect(shownIn.textContent).toContain("You can still send this request. The club will look at it before approving.");
    expect(shownIn.textContent).not.toMatch(/Mia|hosting rules|joining/);
    await act(async () => { fireEvent.submit(document.querySelector("form")!); });
    expect(submitted).toHaveLength(1);
  });
});

it("takes the nights away as soon as the party changes, before the next answer", async () => {
  await childAlone();
  await quotes.at(-1)!.resolve({ uncoveredNights: NIGHTS });
  expect(box()).not.toBeNull();
  fill("guest-0-ageTier", "ADULT");
  expect(box()).toBeNull();
});

it.each([[[], NIGHTS], [NIGHTS, []]])("ignores an answer about an earlier party that arrives late (now %j, late %j)", async (now, earlier) => {
  await childAlone();
  const late = quotes.at(-1)!;
  fill("guest-0-ageTier", "ADULT");
  await wait();
  const current = quotes.at(-1)!;
  expect(current).not.toBe(late);
  await current.resolve({ uncoveredNights: now });
  await late.resolve({ uncoveredNights: earlier });
  expect(box() !== null).toBe(now.length > 0);
});

it.each([["refused", false, {}], ["from a server that does not send the nights", true, { showPricing: false }]] as const)("shows nothing when the answer is %s", async (_what, ok, body) => {
  await childAlone();
  await quotes.at(-1)!.resolve(body, ok);
  expect(box()).toBeNull();
});

it("drops the price with the party it was for, and says it is calculating until the new one comes", async () => {
  showPricing = true;
  await childAlone();
  await quotes.at(-1)!.resolve({ indicativePriceCents: 10_000 });
  const price = () => screen.queryByText("$100.00");
  const calculating = () => screen.queryByText("Calculating indicative price...");
  expect(price()).not.toBeNull();
  expect(calculating()).toBeNull();
  // Twice, the second while the first change's answer is still on its way.
  for (const tier of ["ADULT", "CHILD"]) {
    fill("guest-0-ageTier", tier);
    fill("guest-0-lastName", `Reid ${tier}`);
    expect(price()).toBeNull();
    expect(calculating()).not.toBeNull();
    await wait();
    expect(price()).toBeNull();
    expect(calculating()).not.toBeNull();
  }
  await quotes.at(-1)!.resolve({ indicativePriceCents: 20_000 });
  expect(screen.queryByText("$200.00")).not.toBeNull();
});

it("at a club with two lodges, asks nothing until one is chosen, then asks about that one", async () => {
  lodges = [{ id: "lodge-a", name: "Top Hut", capacity: 20 }, { id: "lodge-b", name: "Low Hut", capacity: 12 }];
  await childAlone();
  expect(quotes).toEqual([]);
  fill("lodgeId", "lodge-b");
  await wait();
  expect(quotes).toHaveLength(1);
  expect(quotes[0]!.body).toMatchObject({ lodgeId: "lodge-b", checkIn: "2026-09-04", checkOut: "2026-09-06" });
});
