// @vitest-environment jsdom
import { act, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { toast } from "sonner";
import { Toaster } from "@/components/ui/sonner";
import { TOAST_SELECTOR } from "../../../../e2e/helpers/toast-selector";

// The browser audit (e2e/helpers/accessibility.ts) switches a toast's fades off
// while axe measures. That leans on two things the toast library decides, and
// CI runs no browser test of the fixture, so they are held here.
describe("what the E2E audit fixture assumes about a toast", () => {
  afterEach(() => act(() => { toast.dismiss(); }));

  // A named theme: with the default, "system", the library asks `matchMedia`
  // for the device's preference, and jsdom has none.
  const renderToaster = () => render(<Toaster theme="light" />);

  it("finds each toast the app's toaster renders by the fixture's selector", async () => {
    renderToaster();
    act(() => { toast.success("Details confirmed"); });
    const title = await screen.findByText("Details confirmed");
    expect(title.closest(TOAST_SELECTOR)).not.toBeNull();
  });

  // jsdom runs no CSS transition and so fires no `transitionend`: a library
  // that waited for its fade to end would never unmount here, and a toast held
  // still in the browser would never leave the page.
  it("unmounts a dismissed toast without waiting for its fade to end", async () => {
    renderToaster();
    act(() => { toast.success("Booking saved"); });
    await screen.findByText("Booking saved");
    act(() => { toast.dismiss(); });
    await waitFor(() => expect(screen.queryByText("Booking saved")).toBeNull());
  });
});
