// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { Suspense } from "react";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@/lib/__tests__/support/club-time-render";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { itWordsA403Save } from "./support/failed-write-cases";
import {
  expectRecoveryAlertToHoldFocus,
  installScrollIntoViewSpy,
  removeScrollIntoViewSpy,
} from "./helpers/focus";
const { push, success } = vi.hoisted(() => ({
  push: vi.fn(),
  success: vi.fn(),
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push }),
  useSearchParams: () => new URLSearchParams("loser=duplicate"),
}));
vi.mock("sonner", () => ({ toast: { success, error: vi.fn() } }));
vi.mock("@/components/confirm-its-you", () => ({
  fetchWithRecentAuth: (...args: Parameters<typeof fetch>) => fetch(...args),
}));
import MemberMergePage from "@/app/(admin)/admin/membership/members/[id]/merge/page";
import { servedAdminPathname } from "@/lib/admin-hubs";
const response = (body: unknown, ok = true) => ({ ok, status: ok ? 200 : 400, json: async () => body });
const preview = {
  masterId: "master",
  loserId: "duplicate",
  masterName: "Test Member",
  loserName: "Duplicate Member",
  confirmationPhrase: "MERGE",
  previewToken: "test-preview",
  fieldMerge: [],
  relationMoves: [],
  collisions: [],
  blockers: [],
  warnings: [],
};
const fetchMock = vi.fn();
let scroll: ReturnType<typeof installScrollIntoViewSpy>;
beforeEach(() => {
  scroll = installScrollIntoViewSpy();
  push.mockReset();
  success.mockReset();
  fetchMock
    .mockReset()
    .mockImplementation(async (url: string) =>
      response(
        url.includes("?")
          ? { members: [] }
          : {
              member: {
                id: url.endsWith("duplicate") ? "duplicate" : "master",
                firstName: "Test",
                lastName: "Member",
                email: "member@example.test",
              },
            },
      ),
    );
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  removeScrollIntoViewSpy();
  vi.unstubAllGlobals();
});
async function mount() {
  const params = Promise.resolve({ id: "master" });
  await act(async () => {
    render(
      <Suspense fallback="Loading">
        <MemberMergePage params={params} />
      </Suspense>,
    );
  });
  return screen.findByRole("button", { name: "Preview merge" });
}
async function buildPreview() {
  const button = await mount();
  fetchMock.mockResolvedValueOnce(response(preview));
  fireEvent.click(button);
  fireEvent.change(await screen.findByPlaceholderText("MERGE"), {
    target: { value: "MERGE" },
  });
  return screen.getByRole("button", { name: "Merge and delete duplicate" });
}

describe("Member merge action attention", () => {
  it("focuses and reveals preview failures, including a repeated identical failure", async () => {
    const button = await mount();
    const alert = screen.getByRole("alert");
    expect(alert).toBeEmptyDOMElement();
    expect(alert).toHaveAttribute("role", "alert");
    expect(scroll).not.toHaveBeenCalled();
    fetchMock.mockResolvedValue(response({ error: "Preview failed" }, false));
    for (let attempt = 0; attempt < 2; attempt++) {
      button.focus();
      fireEvent.click(button);
      await expectRecoveryAlertToHoldFocus(alert);
      expect(alert).toHaveTextContent("Preview failed");
    }
    expect(scroll).toHaveBeenCalledTimes(2);
  });

  it("focuses the execute failure above the preview without navigating", async () => {
    const button = await buildPreview();
    fetchMock.mockResolvedValueOnce(response({ error: "Merge failed" }, false));
    fireEvent.click(button);
    const alert = screen.getByRole("alert");
    await expectRecoveryAlertToHoldFocus(alert);
    expect(alert).toHaveTextContent("Merge failed");
    expect(scroll.mock.instances).toContain(alert);
    expect(push).not.toHaveBeenCalled();
    expect(success).not.toHaveBeenCalled();
  });

  it("focuses a preview request that fails before any response arrives", async () => {
    const button = await mount();
    const alert = screen.getByRole("alert");
    fetchMock.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    fireEvent.click(button);
    await expectRecoveryAlertToHoldFocus(alert);
    expect(alert).toHaveTextContent("Failed to build the merge preview.");
    expect(scroll.mock.instances).toContain(alert);
    expect(button).toBeEnabled();
  });

  it("focuses an execute request that fails before any response arrives, and says the outcome is unconfirmed", async () => {
    const button = await buildPreview();
    fetchMock.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    fireEvent.click(button);
    const alert = screen.getByRole("alert");
    await expectRecoveryAlertToHoldFocus(alert);
    expect(alert).toHaveTextContent("The merge could not be confirmed.");
    expect(scroll.mock.instances).toContain(alert);
    expect(push).not.toHaveBeenCalled();
    expect(success).not.toHaveBeenCalled();
    expect(button).toBeEnabled();
  });

  it("retains the existing success toast and navigation without positioning", async () => {
    const button = await buildPreview();
    fetchMock.mockResolvedValueOnce(response({}));
    fireEvent.click(button);
    await screen.findByRole("button", { name: "Merge and delete duplicate" });
    // Wait for the async action rather than asserting before it resumes.
    await waitFor(() =>
      expect(push).toHaveBeenCalledWith(servedAdminPathname("/admin/members/master")),
    );
    expect(success).toHaveBeenCalledWith(
      "Members merged. The duplicate has been deleted.",
    );
    expect(scroll).not.toHaveBeenCalled();
  });
});

// #5347: a refused preview or merge words itself the way every admin write does.
describe("Member merge refusals", () => {
  const answerNext = (answer: () => Response | Promise<Response>) =>
    fetchMock.mockImplementationOnce(async () => answer());

  async function refusePreview(answer: () => Response | Promise<Response>) {
    const button = await mount();
    answerNext(answer);
    fireEvent.click(button);
  }

  async function refuseMerge(answer: () => Response | Promise<Response>) {
    const button = await buildPreview();
    answerNext(answer);
    fireEvent.click(button);
  }

  describe("building the preview", () => {
    itWordsA403Save({ submit: refusePreview });

    it("shows the page's own sentence for a 500, never the server's text", async () => {
      await refusePreview(() => Response.json({ error: "db exploded" }, { status: 500 }));
      expect(await screen.findByText("Failed to build the merge preview.")).toBeInTheDocument();
      expect(screen.queryByText("db exploded")).not.toBeInTheDocument();
    });
  });

  describe("running the merge", () => {
    itWordsA403Save({ submit: refuseMerge });

    it("shows the server's sentence for a 409", async () => {
      await refuseMerge(() => Response.json({ error: "The preview is out of date." }, { status: 409 }));
      expect(await screen.findByText("The preview is out of date.")).toBeInTheDocument();
    });

    it("shows the page's own sentence for a 500, never the server's text", async () => {
      await refuseMerge(() => Response.json({ error: "db exploded" }, { status: 500 }));
      expect(await screen.findByText("The merge could not be completed.")).toBeInTheDocument();
      expect(screen.queryByText("db exploded")).not.toBeInTheDocument();
    });
  });
});
