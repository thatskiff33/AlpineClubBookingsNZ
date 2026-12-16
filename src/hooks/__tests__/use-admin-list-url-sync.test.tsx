// @vitest-environment jsdom

import { render } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { adminHref, getAdminPage } from "@/lib/admin-hubs";
import { useAdminListUrlSync } from "@/hooks/use-admin-list-url-sync";
import { ownAddressSettled, ownAddressWrites, startAt } from "@/test/own-address";

// Next keeps `useSearchParams` in step with the browser's address, including
// after a native `replaceState` (src/hooks/own-address.ts).
vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(window.location.search),
}));

function Harness({ target }: { target: string }) {
  useAdminListUrlSync(target);
  return null;
}

const PAYMENTS = adminHref("payments");

beforeEach(() => {
  startAt(PAYMENTS);
});

// #5295: writing the address already shown used to be a soft navigation,
// which dropped the page's <title> until the server streamed it back (#5155).
describe("useAdminListUrlSync", () => {
  it.each([
    ["with no query", PAYMENTS, PAYMENTS],
    ["with a query", `${PAYMENTS}?status=SUCCEEDED&page=2`, `${PAYMENTS}?status=SUCCEEDED&page=2`],
  ])("writes nothing when the address shown is already the target, %s", async (_label, shown, target) => {
    startAt(shown);
    const writes = ownAddressWrites();
    render(<Harness target={target} />);
    await ownAddressSettled();
    expect(writes.spy).not.toHaveBeenCalled();
  });

  // The Finance pages have moved into a hub: whichever of the two addresses the
  // browser shows, it is the page's own, and it keeps that path.
  it.each([
    ["the old address", getAdminPage("payments").oldPath],
    ["the hub address", getAdminPage("payments").hubPath],
  ])("treats %s as already there, and keeps its path when the query changes", async (_label, pathname) => {
    expect(getAdminPage("payments").moved).toBe(true);
    startAt(pathname);
    const writes = ownAddressWrites();
    const view = render(<Harness target={PAYMENTS} />);
    await ownAddressSettled();
    expect(writes.spy).not.toHaveBeenCalled();

    view.rerender(<Harness target={`${PAYMENTS}?page=2`} />);
    await ownAddressSettled();
    expect(writes.addresses()).toEqual([`${pathname}?page=2`]);
  });

  it("writes once to a different target, and again when the target changes", async () => {
    const writes = ownAddressWrites();
    const view = render(<Harness target={`${PAYMENTS}?page=2`} />);
    await ownAddressSettled();
    expect(writes.addresses()).toEqual([`${PAYMENTS}?page=2`]);

    view.rerender(<Harness target={`${PAYMENTS}?page=2`} />);
    await ownAddressSettled();
    expect(writes.spy).toHaveBeenCalledTimes(1);

    view.rerender(<Harness target={`${PAYMENTS}?page=3`} />);
    await ownAddressSettled();
    expect(writes.addresses()).toEqual([`${PAYMENTS}?page=2`, `${PAYMENTS}?page=3`]);
  });

  it("rewrites the same query in another order to the target's order, once", async () => {
    startAt(`${PAYMENTS}?page=2&status=SUCCEEDED`);
    const writes = ownAddressWrites();
    render(<Harness target={`${PAYMENTS}?status=SUCCEEDED&page=2`} />);
    await ownAddressSettled();
    expect(writes.addresses()).toEqual([`${PAYMENTS}?status=SUCCEEDED&page=2`]);
  });
});
