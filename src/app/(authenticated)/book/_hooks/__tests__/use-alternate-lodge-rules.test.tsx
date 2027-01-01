// @vitest-environment jsdom

/**
 * ALP-1327 (`INV-CAP-046`): the other lodges a member may tick while joining the
 * waitlist. A tick the offer pass would skip must come off and not be sent, and
 * an answer for dates or a lodge they have left must change nothing.
 */
import { act, renderHook, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { useAlternateLodgeRules } from "../use-alternate-lodge-rules";

const TOO_SHORT = "Bookings including a Tuesday night require a minimum stay of 3 nights. Your booking is 2 nights.";
type Asked = { lodge: string; checkOut: string; answer: (body: unknown, ok?: boolean) => Promise<void> };

function stubRules() {
  const asked: Asked[] = [];
  vi.stubGlobal("fetch", (url: string) => {
    const query = new URL(url, "http://localhost").searchParams;
    return new Promise((resolve) => {
      asked.push({
        lodge: query.get("lodgeId")!,
        checkOut: query.get("checkOut")!,
        answer: (body, ok = true) =>
          act(async () => resolve({ ok, status: ok ? 200 : 500, json: async () => body, text: async () => JSON.stringify(body) })),
      });
    });
  });
  return asked;
}

const START = { waitlistOpen: true, lodgeId: "a" as string | null, checkIn: "2026-09-01", checkOut: "2026-09-03" };
const LODGES = ["a", "b", "c"].map((id) => ({ id, name: `Lodge ${id}` }));
/** As the wizard holds it: the ticks can already be there, restored from kept work. */
function mount(ticked: string[], props: Partial<typeof START> = {}) {
  return renderHook(
    (current: typeof START) => {
      const [selectedIds, setSelectedIds] = useState(ticked);
      // A new array each render, as an unmemoised list would be.
      return { selectedIds, setSelectedIds, ...useAlternateLodgeRules({ ...current, lodges: [...LODGES], selectedIds, setSelectedIds }) };
    },
    { initialProps: { ...START, ...props } },
  );
}

afterEach(() => vi.unstubAllGlobals());

it("takes a restored tick off the lodge the stay is too short for, and keeps the other", async () => {
  const asked = stubRules();
  const { result } = mount(["b", "c"]);
  expect(asked.map((one) => one.lodge)).toEqual(["b", "c"]);
  await asked[0]!.answer({ valid: false, message: TOO_SHORT });
  await asked[1]!.answer({ valid: true });
  await waitFor(() => expect(result.current.selectedIds).toEqual(["c"]));
  expect(result.current).toMatchObject({ selectableIds: ["c"], tooShortReasons: { b: TOO_SHORT } });
  expect(asked).toHaveLength(2);
  // Put back by a late restore: still never sent.
  act(() => result.current.setSelectedIds(["b", "c"]));
  expect(result.current.selectableIds).toEqual(["c"]);
});

it("names a lodge as taken off only when it was ticked, and only for those dates", async () => {
  const asked = stubRules();
  const { result, rerender } = mount(["b"]);
  await asked[0]!.answer({ valid: false, message: TOO_SHORT });
  await asked[1]!.answer({ valid: false, message: TOO_SHORT });
  expect(result.current.takenOffIds).toEqual(["b"]);
  rerender({ ...START, checkOut: "2026-09-04" });
  expect(result.current.takenOffIds).toEqual([]);
  await asked[2]!.answer({ valid: false, message: TOO_SHORT });
  expect(result.current.takenOffIds).toEqual([]);
});

it("asks again for new dates, and ignores the answer for the old ones", async () => {
  const asked = stubRules();
  const { result, rerender } = mount(["b"]);
  rerender({ ...START, checkOut: "2026-09-04" });
  expect(asked.slice(2).map((one) => [one.lodge, one.checkOut])).toEqual([["b", "2026-09-04"], ["c", "2026-09-04"]]);
  await asked[0]!.answer({ valid: false, message: TOO_SHORT });
  expect(result.current).toMatchObject({ selectableIds: ["b"], tooShortReasons: {} });
  await asked[2]!.answer({ valid: true });
  expect(result.current).toMatchObject({ selectableIds: ["b"], tooShortReasons: {} });
});

it("drops a reason as soon as the dates or the lodge change", async () => {
  const asked = stubRules();
  const { result, rerender } = mount([]);
  await asked[0]!.answer({ valid: false, message: TOO_SHORT });
  expect(result.current.tooShortReasons).toEqual({ b: TOO_SHORT });
  rerender({ ...START, checkOut: "2026-09-04" });
  expect(result.current.tooShortReasons).toEqual({});
  rerender({ ...START, lodgeId: "b" });
  expect(asked.slice(4).map((one) => one.lodge)).toEqual(["a", "c"]);
});

it("allows the lodge again when the same dates are asked about after its rule is lifted", async () => {
  const asked = stubRules();
  const { result, rerender } = mount([]);
  await asked[0]!.answer({ valid: false, message: TOO_SHORT });
  rerender({ ...START, checkOut: "2026-09-04" });
  rerender(START);
  await asked[4]!.answer({ valid: true });
  expect(result.current.tooShortReasons).toEqual({});
});

it("allows the lodge when its check fails", async () => {
  const asked = stubRules();
  const { result } = mount(["b"]);
  await asked[0]!.answer({ error: "down" }, false);
  expect(result.current).toMatchObject({ selectableIds: ["b"], tooShortReasons: {} });
});

it("asks nothing until the waitlist is open to them", () => {
  const asked = stubRules();
  mount(["b"], { waitlistOpen: false });
  expect(asked).toHaveLength(0);
});
