// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SetupPageClient } from "@/app/(admin)/admin/settings/setup/setup-page-client";
import { emptyAdminPermissionMatrix } from "@/lib/admin-permissions";
import type { FeatureFlags } from "@/config/schema";
import {
  expectRecoveryAlertToHoldFocus,
  expectToHoldFocus,
  installScrollIntoViewSpy,
  removeScrollIntoViewSpy,
  replyDelay,
  REPLY_SPEEDS,
} from "./helpers/focus";

// An editor: the write buttons are gated on support edit access (#4971).
vi.mock("@/hooks/use-admin-area-edit-access", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/hooks/use-admin-area-edit-access")),
  useAdminAreaEditAccess: () => true,
}));

const setup = {
  readiness: {
    status: "warning",
    summary: { total: 1, complete: 0, warning: 1, blocked: 0, skipped: 0 },
    categories: [
      {
        id: "providers",
        title: "Providers",
        description: "Provider readiness",
        status: "warning",
        checks: [
          {
            id: "smtp",
            title: "Email",
            description: "Email readiness",
            status: "warning",
            required: false,
            message: "Check email",
            details: [],
            progress: "completed",
            action: {
              type: "provider-test",
              provider: "smtp",
              label: "Test email",
            },
          },
        ],
      },
    ],
  },
  progress: {
    completedAt: null,
    completedStepIds: [],
    skippedStepIds: [],
    completedByMemberId: null,
  },
};
const completedSetup = {
  ...setup,
  progress: { ...setup.progress, completedAt: "2026-07-01T00:00:00.000Z" },
};
// The fixture with its one check at the given acknowledged/skipped/open progress.
function withStepProgress(progress: "open" | "completed" | "skipped") {
  const [category] = setup.readiness.categories;
  return {
    ...setup,
    readiness: {
      ...setup.readiness,
      categories: [
        { ...category!, checks: [{ ...category!.checks[0]!, progress }] },
      ],
    },
  };
}
const response = (body: unknown, ok = true) => ({ ok, json: async () => body });
const fetchMock = vi.fn();
let scroll: ReturnType<typeof installScrollIntoViewSpy>;
// The finish announcement; the view-only banner is the page's other status region.
function finishStatus() {
  const region = document.getElementById("setup-success");
  expect(region).toHaveAttribute("role", "status");
  return region!;
}
function mount() {
  return render(
    <SetupPageClient
      permissionMatrix={{ ...emptyAdminPermissionMatrix(), support: "edit" }}
      features={{} as FeatureFlags}
    />,
  );
}
// Mark Setup Complete is in the header from the first render, disabled until the
// first load lands, so finding it is not proof it can be clicked. A click on a
// disabled button never reaches its handler (#5198); wait until it can.
async function findEnabledButton(name: string) {
  const button = await screen.findByRole("button", { name });
  await waitFor(() => expect(button).toBeEnabled());
  return button;
}
beforeEach(() => {
  scroll = installScrollIntoViewSpy();
  fetchMock.mockReset().mockResolvedValue(response(setup));
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  removeScrollIntoViewSpy();
  vi.unstubAllGlobals();
});

describe("Setup action attention", () => {
  // The pressed button is focused, so its focus return is armed too; the
  // alert must still win, on a reply slower than jsdom's rendering tick.
  it.each(
    REPLY_SPEEDS.flatMap((speed) =>
      ["Test email", "Acknowledge", "Skip", "Reopen", "Mark Setup Complete"].map(
        (name) => ({ ...speed, name }),
      ),
    ),
  )("focuses and reveals a failed $name ($speed reply)", async ({ name, delayMs }) => {
    if (name === "Acknowledge") {
      fetchMock.mockResolvedValue(response(withStepProgress("open")));
    }
    mount();
    const button = await findEnabledButton(name);
    const alert = document.getElementById("setup-error");
    expect(alert).toBeEmptyDOMElement();
    expect(alert).toHaveAttribute("role", "alert");
    expect(scroll).not.toHaveBeenCalled();
    button.focus();
    fetchMock.mockImplementationOnce(async () => {
      await replyDelay(delayMs);
      return response({ error: "Action failed" }, false);
    });
    fireEvent.click(button);
    await expectRecoveryAlertToHoldFocus(alert);
    expect(alert).toHaveTextContent("Action failed");
    expect(scroll.mock.instances).toContain(alert);
    expect(scroll).toHaveBeenCalledTimes(1);
  });

  it("focuses a provider failure returned in a successful HTTP response", async () => {
    mount();
    const button = await screen.findByRole("button", { name: "Test email" });
    fetchMock.mockResolvedValueOnce(
      response({ ok: false, provider: "smtp", message: "Email failed" }),
    );
    fireEvent.click(button);
    await expectRecoveryAlertToHoldFocus(
      document.getElementById("setup-error"),
    );
    expect(document.getElementById("setup-error")).toHaveTextContent(
      "Email failed",
    );
  });

  // Refresh is disabled while it reloads, which drops focus to <body> on a
  // reply slower than jsdom's rendering tick (#5442); it must come back.
  it.each(REPLY_SPEEDS)(
    "retires an action error when the admin refreshes, without moving focus ($speed reply)",
    async ({ delayMs }) => {
      mount();
      const button = await screen.findByRole("button", { name: "Test email" });
      const alert = document.getElementById("setup-error");
      fetchMock.mockResolvedValueOnce(
        response({ error: "Action failed" }, false),
      );
      fireEvent.click(button);
      await expectRecoveryAlertToHoldFocus(alert);
      expect(alert).toHaveTextContent("Action failed");
      const refresh = screen.getByRole("button", { name: "Refresh" });
      refresh.focus();
      fetchMock.mockImplementationOnce(async () => {
        await replyDelay(delayMs);
        return response(setup);
      });
      fireEvent.click(refresh);
      await waitFor(() => expect(alert).toBeEmptyDOMElement());
      await waitFor(() => expect(refresh).toBeEnabled());
      await expectToHoldFocus(refresh, "Refresh");
      // The failure revealed its alert once; a focus return may bring Refresh
      // itself into view, but the refresh never scrolls anywhere else.
      const scrolled = scroll.mock.instances as unknown[];
      expect(scrolled.filter((target) => target === alert)).toHaveLength(1);
      expect(
        scrolled.filter((target) => target !== alert && target !== refresh),
      ).toEqual([]);
    },
  );

  // Every Setup action is disabled while its request runs, which drops focus to
  // <body> on a reply slower than jsdom's rendering tick (#5442); it must come
  // back. Test email stays mounted, so focus returns to it.
  it.each(REPLY_SPEEDS)(
    "returns focus to Test email after a successful test ($speed reply)",
    async ({ delayMs }) => {
      mount();
      const button = await findEnabledButton("Test email");
      button.focus();
      fetchMock.mockImplementationOnce(async () => {
        await replyDelay(delayMs);
        return response({
          ok: true,
          provider: "smtp",
          checkedAt: "2026-07-01T00:00:00.000Z",
          message: "Email sent",
        });
      });
      fireEvent.click(button);
      await screen.findByText("Email sent");
      await waitFor(() => expect(button).toBeEnabled());
      await expectToHoldFocus(button, "Test email");
    },
  );

  // A step action's button unmounts once the reload shows the new progress, so
  // focus goes to that check's card, a group named by its title; never to a
  // sibling button, where a stray Enter would undo the change.
  it.each(
    REPLY_SPEEDS.flatMap((speed) =>
      (
        [
          { name: "Acknowledge", before: "open", after: "completed" },
          { name: "Skip", before: "completed", after: "skipped" },
          { name: "Reopen", before: "completed", after: "open" },
        ] as const
      ).map((step) => ({ ...speed, ...step })),
    ),
  )(
    "returns focus to the check's card after a successful $name ($speed reply)",
    async ({ name, before, after, delayMs }) => {
      fetchMock.mockResolvedValue(response(withStepProgress(before)));
      mount();
      const button = await findEnabledButton(name);
      button.focus();
      fetchMock
        .mockImplementationOnce(async () => {
          await replyDelay(delayMs);
          return response({});
        })
        .mockResolvedValue(response(withStepProgress(after)));
      fireEvent.click(button);
      await waitFor(() => expect(button).not.toBeInTheDocument());
      const card = screen.getByRole("group", { name: "Email" });
      await expectToHoldFocus(card, "the Email check's card");
      expect(document.getElementById("setup-error")).toBeEmptyDOMElement();
    },
  );

  it.each(REPLY_SPEEDS)(
    "focuses the finish announcement after a successful finish ($speed reply)",
    async ({ delayMs }) => {
      mount();
      const finish = await findEnabledButton("Mark Setup Complete");
      finish.focus();
      fetchMock
        .mockImplementationOnce(async () => {
          await replyDelay(delayMs);
          return response({});
        })
        .mockResolvedValue(response(completedSetup));
      fireEvent.click(finish);
      await expectToHoldFocus(finishStatus(), "the finish announcement");
    },
  );

  // The finish was saved but the reload failed: nothing to announce, the
  // button stays Mark Setup Complete, and focus goes back to it.
  it.each(REPLY_SPEEDS)(
    "returns focus to Mark Setup Complete when the reload after a finish fails ($speed reply)",
    async ({ delayMs }) => {
      mount();
      const finish = await findEnabledButton("Mark Setup Complete");
      finish.focus();
      fetchMock
        .mockImplementationOnce(async () => {
          await replyDelay(delayMs);
          return response({});
        })
        .mockResolvedValue(response({ error: "Readiness unavailable" }, false));
      fireEvent.click(finish);
      await screen.findByText("Readiness unavailable");
      await waitFor(() => expect(finish).toBeEnabled());
      await expectToHoldFocus(finish, "Mark Setup Complete");
      expect(finishStatus()).toBeEmptyDOMElement();
    },
  );

  it.each(REPLY_SPEEDS)(
    "announces and positions an explicit finish, but does not position on a passive refresh ($speed reply)",
    async ({ delayMs }) => {
      const scrollTo = vi.fn();
      const { container } = render(
        <div style={{ overflowY: "auto" }}>
          <SetupPageClient
            permissionMatrix={{
              ...emptyAdminPermissionMatrix(),
              support: "edit",
            }}
            features={{} as FeatureFlags}
          />
        </div>,
      );
      Object.assign(container.firstElementChild!, { scrollTo });
      const finish = await findEnabledButton("Mark Setup Complete");
      const status = finishStatus();
      expect(status).toBeEmptyDOMElement();
      const completed = {
        ...setup,
        progress: {
          ...setup.progress,
          completedAt: "2026-07-01T00:00:00.000Z",
        },
      };
      fetchMock
        .mockResolvedValueOnce(response({}))
        .mockResolvedValue(response(completed));
      fireEvent.click(finish);
      await waitFor(() =>
        expect(status).toHaveTextContent("Setup has been marked complete."),
      );
      await waitFor(() => expect(scrollTo).toHaveBeenCalledTimes(1));
      const refresh = screen.getByRole("button", { name: "Refresh" });
      refresh.focus();
      fetchMock.mockImplementationOnce(async () => {
        await replyDelay(delayMs);
        return response(completed);
      });
      fireEvent.click(refresh);
      await waitFor(() => expect(refresh).toBeEnabled());
      await expectToHoldFocus(refresh, "Refresh");
      expect(scrollTo).toHaveBeenCalledTimes(1);
    },
  );

  it("drops the finish notice when a refresh finds setup reopened", async () => {
    mount();
    const finish = await findEnabledButton("Mark Setup Complete");
    const completed = response({
      ...setup,
      progress: { ...setup.progress, completedAt: "2026-07-01T00:00:00.000Z" },
    });
    fetchMock.mockResolvedValueOnce(response({})).mockResolvedValueOnce(completed);
    fireEvent.click(finish);
    const status = finishStatus();
    await waitFor(() =>
      expect(status).toHaveTextContent("Setup has been marked complete."),
    );
    // Another admin reopened setup; this page's Refresh reloads it.
    fetchMock.mockResolvedValue(response(setup));
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await waitFor(() => expect(status).toBeEmptyDOMElement());
    expect(
      screen.queryByText("Setup has been marked complete."),
    ).not.toBeInTheDocument();
  });

  it("shows saved completion as a banner without announcing it on load", async () => {
    fetchMock.mockResolvedValue(
      response({
        ...setup,
        progress: {
          ...setup.progress,
          completedAt: "2026-07-01T00:00:00.000Z",
        },
      }),
    );
    mount();
    await screen.findByText("Setup has been marked complete.");
    expect(finishStatus()).toBeEmptyDOMElement();
    expect(scroll).not.toHaveBeenCalled();
  });

  it("announces a passive load failure without taking focus", async () => {
    fetchMock.mockResolvedValue(
      response({ error: "Readiness unavailable" }, false),
    );
    mount();
    await screen.findByText("Readiness unavailable");
    expect(scroll).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(document.body);
  });
});
