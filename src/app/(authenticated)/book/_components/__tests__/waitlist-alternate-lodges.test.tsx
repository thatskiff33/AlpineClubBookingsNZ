// @vitest-environment jsdom

/** ALP-1327 (`INV-CAP-046`): a lodge the stay is too short for cannot be ticked, and says why. */
import "@testing-library/jest-dom/vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { WaitlistAlternateLodges } from "../waitlist-alternate-lodges";

it("disables only the lodge the stay is too short for, with the server's reason", () => {
  const setIds = vi.fn();
  render(
    <WaitlistAlternateLodges
      lodges={[
        { id: "a", name: "Lodge A" },
        { id: "b", name: "Lodge B" },
        { id: "c", name: "Lodge C" },
      ]}
      lodgeId="a"
      waitlistAlternateLodgeIds={[]}
      setWaitlistAlternateLodgeIds={setIds}
      rules={{ tooShortReasons: { b: "Bookings including a Tuesday night require a minimum stay of 3 nights. Your booking is 2 nights." }, takenOffIds: [] }}
      disabled={false}
    />,
  );
  const b = screen.getByRole("checkbox", { name: "Also waitlist me for Lodge B" });
  const c = screen.getByRole("checkbox", { name: "Also waitlist me for Lodge C" });
  expect(b).toBeDisabled();
  expect(b).toHaveAccessibleDescription(
    "Your stay is too short for this lodge. Bookings including a Tuesday night require a minimum stay of 3 nights. Your booking is 2 nights.",
  );
  expect(c).toBeEnabled();
  expect(c).not.toHaveAccessibleDescription();
  fireEvent.click(c);
  expect(setIds).toHaveBeenCalledTimes(1);
  expect(setIds.mock.calls[0]![0]([])).toEqual(["c"]);
});

it("says aloud which lodge was taken off and why, in a region that was already there", () => {
  const show = (takenOffIds: string[]) => (
    <WaitlistAlternateLodges
      lodges={[{ id: "a", name: "Lodge A" }, { id: "b", name: "Lodge B" }, { id: "c", name: "Lodge C" }]}
      lodgeId="a"
      waitlistAlternateLodgeIds={[]}
      setWaitlistAlternateLodgeIds={vi.fn()}
      rules={{ tooShortReasons: takenOffIds.length > 0 ? { b: "Three nights or more.", c: "Four nights or more." } : {}, takenOffIds: takenOffIds }}
      disabled={false}
    />
  );
  const { container, rerender } = render(show([]));
  const region = container.querySelector("[aria-live='polite']")!;
  expect(region).toBeEmptyDOMElement();
  rerender(show(["b"]));
  expect(region).toBeInTheDocument();
  expect(region).toHaveTextContent(
    /^Lodge B was taken off your waitlist choices. Your stay is too short for this lodge. Three nights or more.$/,
  );
});
