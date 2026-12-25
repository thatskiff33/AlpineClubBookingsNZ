// @vitest-environment jsdom

/** ALP-1119: an action pressed in these panels clears the page's last message, and with it what Retry Active Failed skipped. */

import "@testing-library/jest-dom/vitest";
import { fireEvent, render, screen, waitFor } from "@/lib/__tests__/support/club-time-render";
import { beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ fetchJson: vi.fn(), postJson: vi.fn() }));
vi.mock("../api", () => ({ fetchJson: mocks.fetchJson, postJson: mocks.postJson }));

import { HealthAndDiagnosticsPanels } from "../health-diagnostics-panel";

beforeEach(() => {
  mocks.fetchJson.mockReset().mockRejectedValue(new Error("not loaded"));
  mocks.postJson.mockReset().mockRejectedValue(new Error("not reached"));
});

it.each([["group", 0], ["link", 1]] as const)("MUTATION: a re-sync of the contacts flagged for a %s mismatch", async (which, position) => {
  const onMessage = vi.fn();
  render(<HealthAndDiagnosticsPanels connected shortCode={null} currentXeroPath="/admin/xero" healthOpen={false} contactGroupMismatchesOpen={false} contactLinkMismatchesOpen={false} onToggle={vi.fn()} onMessage={onMessage} onRefreshOperations={vi.fn()} refreshToken={0} scrollToSection={vi.fn()} />);
  expect(onMessage).not.toHaveBeenCalled();
  fireEvent.click(screen.getAllByTitle(/^Re-fetches the flagged contacts from Xero/)[position]!);
  expect(onMessage).toHaveBeenCalledWith("");
  await waitFor(() => expect(mocks.postJson).toHaveBeenCalledTimes(1));
  expect(mocks.postJson.mock.calls[0]![0]).toBe(`/api/admin/xero/contact-${which}-mismatches`);
});
