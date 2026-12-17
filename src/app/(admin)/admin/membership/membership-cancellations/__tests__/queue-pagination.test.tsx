// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { fireEvent, render, screen, waitFor, within } from "@/lib/__tests__/support/club-time-render";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ChangeEvent, ReactNode } from "react";
import { adminTabHref, adminHref } from "@/lib/admin-hubs";
import { ownAddressWrites, startAt } from "@/test/own-address";

/**
 * #4960 / INV-OPS-020: the cancellation and archive queues are each capped at
 * 25 rows a page by their routes. Each shows its total, pages on its own,
 * keeps its page in the URL, and the cancellation filter restarts at page 1.
 */

// One router for every render, as Next's is (#5295); the address is jsdom's,
// and the navigation hooks follow the page's own writes to it.
const router = vi.hoisted(() => ({ replace: () => {}, push: () => {}, refresh: () => {} }));

vi.mock("next/navigation", async () => ({
  ...(await import("@/test/own-address")).addressNavigation,
  useRouter: () => router,
}));

let writes: ReturnType<typeof ownAddressWrites>;

/** Opens the page at `href`, counting address writes from then on. */
function openAt(href: string) {
  startAt(href);
  writes = ownAddressWrites();
}
vi.mock("next-auth/react", () => ({
  useSession: () => ({
    status: "authenticated",
    data: { user: { id: "admin-1", adminPermissionMatrix: { membership: "edit" } } },
  }),
}));

// The filter is a Radix Select, which jsdom cannot drive; a native select
// keeps its value and change wiring.
vi.mock("@/components/ui/select", () => ({
  Select: ({
    children,
    value,
    onValueChange,
  }: {
    children?: ReactNode;
    value?: string;
    onValueChange?: (value: string) => void;
  }) => (
    <select
      aria-label="Filter requests"
      value={value}
      onChange={(event: ChangeEvent<HTMLSelectElement>) => onValueChange?.(event.target.value)}
    >
      {children}
    </select>
  ),
  SelectTrigger: () => null,
  SelectValue: () => null,
  SelectContent: ({ children }: { children?: ReactNode }) => <>{children}</>,
  SelectItem: ({ children, value }: { children?: ReactNode; value: string }) => (
    <option value={value}>{children}</option>
  ),
}));

import MembershipCancellationsPage from "@/app/(admin)/admin/membership/membership-cancellations/page";

function cancellationRequest(id: string) {
  return {
    id,
    status: "COMPLETED",
    reason: `Moving overseas (${id})`,
    adminNote: null,
    submittedAt: "2026-06-01T00:00:00.000Z",
    reviewedAt: null,
    completedAt: null,
    requestedBy: { id: "admin-2", name: "Other Admin", email: "o@a.test" },
    reviewedBy: null,
    participants: [],
  };
}

function archiveRequest(id: string) {
  return {
    id,
    memberId: `member-${id}`,
    action: "ARCHIVE",
    status: "REQUESTED",
    reason: `Duplicate record (${id})`,
    reviewNote: null,
    requestedAt: "2026-06-01T00:00:00.000Z",
    reviewedAt: null,
    processedAt: null,
    requestedBy: { id: "admin-2", name: "Other Admin", email: "o@a.test" },
    reviewedBy: null,
    member: null,
  };
}

function envelope(rows: unknown[], page: number, total: number, pendingCount: number) {
  return { requests: rows, pendingCount, page, pageSize: 25, total, totalPages: Math.ceil(total / 25) };
}

let cancellationUrls: URL[];
let archiveUrls: URL[];

beforeEach(() => {
  vi.clearAllMocks();
  openAt(adminHref("membership-cancellations"));
  cancellationUrls = [];
  archiveUrls = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), "http://localhost");
      const page = Number(url.searchParams.get("page"));
      if (url.pathname === "/api/admin/member-lifecycle-action-requests") {
        archiveUrls.push(url);
        return { ok: true, json: async () => envelope([archiveRequest(`a${page}`)], page, 30, 30) };
      }
      cancellationUrls.push(url);
      return { ok: true, json: async () => envelope([cancellationRequest(`c${page}`)], page, 60, 0) };
    }),
  );
});

describe("membership cancellation queue paging (#4960)", () => {
  it("shows each queue's total and pages the cancellation queue on its own", async () => {
    render(<MembershipCancellationsPage />);

    expect(await screen.findByText("Showing 1–25 of 60")).toBeInTheDocument();
    expect(await screen.findByText("Showing 1–25 of 30")).toBeInTheDocument();
    expect(cancellationUrls[0].searchParams.get("page")).toBe("1");
    expect(archiveUrls[0].searchParams.get("page")).toBe("1");

    const cancellationPager = screen.getByRole("navigation", { name: "Cancellation request pages" });
    fireEvent.click(cancellationPager.querySelector('[aria-label="Next page"]')!);
    expect(await screen.findByText("Showing 26–50 of 60")).toBeInTheDocument();
    expect(cancellationUrls.at(-1)!.searchParams.get("page")).toBe("2");
    // The archive queue stays where it was.
    expect(screen.getByText("Showing 1–25 of 30")).toBeInTheDocument();
    await waitFor(() => expect(writes.last()).toBe(`${adminHref("membership-cancellations")}?page=2`));

    fireEvent.change(screen.getByLabelText("Filter requests"), { target: { value: "ALL" } });
    await waitFor(() => expect(cancellationUrls.at(-1)!.searchParams.get("status")).toBe("ALL"));
    expect(cancellationUrls.at(-1)!.searchParams.get("page")).toBe("1");
  });

  it("pages the archive queue and keeps its page in the URL", async () => {
    render(<MembershipCancellationsPage />);

    const archivePager = await screen.findByRole("navigation", { name: "Archive request pages" });
    fireEvent.click(archivePager.querySelector('[aria-label="Next page"]')!);
    expect(await screen.findByText("Showing 26–30 of 30")).toBeInTheDocument();
    expect(archiveUrls.at(-1)!.searchParams.get("page")).toBe("2");
    expect(archiveUrls.at(-1)!.searchParams.get("status")).toBe("REQUESTED");
    await waitFor(() => expect(writes.last()).toBe(`${adminHref("membership-cancellations")}?archivePage=2`));
  });

  // #5295: writing the address already shown was a soft navigation that
  // dropped the page's <title> until the server streamed it back (#5155).
  it.each([
    ["no query", ""],
    ["a filter and pages", "status=COMPLETED&page=3&archivePage=2"],
  ])("writes nothing when opened at its own address (%s), once after a filter change", async (_label, search) => {
    const own = adminTabHref("membership-cancellations", "requests");
    openAt(`${own}?${search}`);
    render(<MembershipCancellationsPage />);

    await screen.findByText(/Showing \d+–\d+ of 60/);
    await screen.findByText(/Showing \d+–\d+ of 30/);
    expect(writes.spy).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText("Filter requests"), { target: { value: "ALL" } });
    await waitFor(() => expect(cancellationUrls.at(-1)!.searchParams.get("status")).toBe("ALL"));
    await screen.findByText("Showing 1–25 of 60");
    expect(writes.spy).toHaveBeenCalledTimes(1);
    const written = new URL(writes.addresses()[0], "http://localhost");
    expect(written.pathname).toBe(own);
    expect(written.searchParams.get("status")).toBe("ALL");
    expect(written.searchParams.has("page")).toBe(false);
  });

  it("opens on the filter and pages the URL names", async () => {
    openAt(`${adminHref("membership-cancellations")}?status=COMPLETED&page=3&archivePage=2`);
    render(<MembershipCancellationsPage />);

    expect(await screen.findByText("Showing 51–60 of 60")).toBeInTheDocument();
    expect(await screen.findByText("Showing 26–30 of 30")).toBeInTheDocument();
    expect(cancellationUrls[0].searchParams.get("status")).toBe("COMPLETED");
  });
});

/*
  The page-2 read of one queue is held while the officer goes back to page 1.
  Its late answer must not put page 2's rows under page 1's pager, and the pager
  is the same focused button through the load (INV-OPS-020). Each queue has its
  own guard, so each is proved on its own.
*/
describe("membership queue paging under a slow read (#4960)", () => {
  const queues = [
    {
      name: "cancellation",
      path: "/api/admin/membership-cancellation-requests",
      pager: "Cancellation request pages",
      row: (page: number) => cancellationRequest(`c${page}`),
      reason: (page: number) => new RegExp(`Moving overseas \\(c${page}\\)`),
      pendingCount: 0,
    },
    {
      name: "archive",
      path: "/api/admin/member-lifecycle-action-requests",
      pager: "Archive request pages",
      row: (page: number) => archiveRequest(`a${page}`),
      reason: (page: number) => new RegExp(`Duplicate record \\(a${page}\\)`),
      pendingCount: 100,
    },
  ];

  function serveSlowSecondPage(path: string, row: (page: number) => unknown, pendingCount: number, failure: boolean) {
    const slow: { release?: () => void } = {};
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = new URL(String(input), "http://localhost");
        const page = Number(url.searchParams.get("page"));
        if (url.pathname === path && page === 2) {
          await new Promise<void>((resolve) => {
            slow.release = resolve;
          });
          if (failure) return { ok: false, json: async () => ({ error: "Stale read failed" }) };
        }
        const isArchive = url.pathname === "/api/admin/member-lifecycle-action-requests";
        const rowFor = url.pathname === path ? row(page) : isArchive ? archiveRequest(`a${page}`) : cancellationRequest(`c${page}`);
        return { ok: true, json: async () => envelope([rowFor], page, 100, pendingCount) };
      }),
    );
    return slow;
  }

  it.each(queues)("$name queue: keeps its pager focused through a load and ignores a slower read for a page left", async ({ path, pager, row, reason, pendingCount }) => {
    const slow = serveSlowSecondPage(path, row, pendingCount, false);
    render(<MembershipCancellationsPage />);
    const nav = await screen.findByRole("navigation", { name: pager });
    await waitFor(() => expect(within(nav).getByText("Showing 1–25 of 100")).toBeInTheDocument());

    const next = within(nav).getByRole("button", { name: "Next page" });
    next.focus();
    fireEvent.click(next);
    await waitFor(() => expect(slow.release).toBeDefined());
    expect(within(screen.getByRole("navigation", { name: pager })).getByRole("button", { name: "Next page" })).toBe(next);
    expect(document.activeElement).toBe(next);

    fireEvent.click(within(screen.getByRole("navigation", { name: pager })).getByRole("button", { name: "Previous page" }));
    expect(await screen.findByText(reason(1))).toBeInTheDocument();

    slow.release!();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.queryByText(reason(2))).not.toBeInTheDocument();
    expect(screen.getByText(reason(1))).toBeInTheDocument();
    expect(within(screen.getByRole("navigation", { name: pager })).getByText("Showing 1–25 of 100")).toBeInTheDocument();
  });

  it.each(queues)("$name queue: a slower failed read for a page left shows no error", async ({ path, pager, row, reason, pendingCount }) => {
    const slow = serveSlowSecondPage(path, row, pendingCount, true);
    render(<MembershipCancellationsPage />);
    const nav = await screen.findByRole("navigation", { name: pager });
    await waitFor(() => expect(within(nav).getByText("Showing 1–25 of 100")).toBeInTheDocument());

    fireEvent.click(within(nav).getByRole("button", { name: "Next page" }));
    await waitFor(() => expect(slow.release).toBeDefined());
    fireEvent.click(within(screen.getByRole("navigation", { name: pager })).getByRole("button", { name: "Previous page" }));
    expect(await screen.findByText(reason(1))).toBeInTheDocument();

    slow.release!();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.queryByText("Stale read failed")).not.toBeInTheDocument();
    expect(screen.getByText(reason(1))).toBeInTheDocument();
  });
});

/**
 * #5361: after a failed list read each membership queue shows no rows and no
 * range of rows it is not holding; its pager stays on the page asked for.
 */
describe("membership queues show no rows after a failed read (#5361)", () => {
  const queues = [
    {
      name: "cancellation",
      path: "/api/admin/membership-cancellation-requests",
      pager: "Cancellation request pages",
      reason: (page: number) => new RegExp(`Moving overseas \\(c${page}\\)`),
    },
    {
      name: "archive",
      path: "/api/admin/member-lifecycle-action-requests",
      pager: "Archive request pages",
      reason: (page: number) => new RegExp(`Duplicate record \\(a${page}\\)`),
    },
  ];

  /** Both queues answer 100 rows a page; `fails` decides which reads fail. */
  function serve(fails: (path: string, page: number, read: number) => boolean) {
    const reads = new Map<string, number>();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input), "http://localhost");
        if (init?.method === "PATCH") return { ok: true, json: async () => ({}) };
        const page = Number(url.searchParams.get("page"));
        const read = (reads.get(url.pathname) ?? 0) + 1;
        reads.set(url.pathname, read);
        if (fails(url.pathname, page, read)) {
          return { ok: false, json: async () => ({ error: "The queue is unavailable." }) };
        }
        const isArchive = url.pathname === "/api/admin/member-lifecycle-action-requests";
        const row = isArchive ? archiveRequest(`a${page}`) : cancellationRequest(`c${page}`);
        return { ok: true, json: async () => envelope([row], page, 100, isArchive ? 100 : 7) };
      }),
    );
  }

  it.each(queues)("$name queue: a failed second-page read drops page 1's rows and range", async ({ path, pager, reason }) => {
    serve((readPath, page) => readPath === path && page === 2);
    render(<MembershipCancellationsPage />);
    const nav = await screen.findByRole("navigation", { name: pager });
    await waitFor(() => expect(within(nav).getByText("Showing 1–25 of 100")).toBeInTheDocument());
    expect(screen.getByText(reason(1))).toBeInTheDocument();

    fireEvent.click(within(nav).getByRole("button", { name: "Next page" }));
    const after = screen.getByRole("navigation", { name: pager });
    expect(await within(after).findByText("Page 2 of 4")).toBeInTheDocument();
    expect(screen.queryByText(reason(1))).not.toBeInTheDocument();
    expect(within(after).queryByText(/^Showing /)).not.toBeInTheDocument();
    expect(screen.getByText("The queue is unavailable.")).toBeInTheDocument();
  });

  it("archive queue: a failed refresh after a review drops the rows it can no longer vouch for", async () => {
    serve((readPath, _page, read) => readPath === "/api/admin/member-lifecycle-action-requests" && read > 1);
    render(<MembershipCancellationsPage />);
    expect(await screen.findByText(/Duplicate record \(a1\)/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Approve Archive" }));

    expect(await screen.findByText("The queue is unavailable.")).toBeInTheDocument();
    expect(screen.queryByText(/Duplicate record \(a1\)/)).not.toBeInTheDocument();
    const nav = screen.getByRole("navigation", { name: "Archive request pages" });
    expect(within(nav).getByText("Page 1 of 4")).toBeInTheDocument();
    // The cancellation queue's own page was not touched.
    expect(screen.getByText(/Moving overseas \(c1\)/)).toBeInTheDocument();
  });

  // PR #5658 review: each queue says its own failed read, with its own Try
  // again, and neither queue's read clears or hides the other's.
  const errorIds = {
    cancellation: "cancellation-requests-load-error",
    archive: "archive-requests-load-error",
  } as const;

  it.each(queues)("$name queue: a failed first read says so, and Try again reads it again", async ({ name, path, reason }) => {
    serve((readPath, _page, read) => readPath === path && read === 1);
    render(<MembershipCancellationsPage />);

    const error = await screen.findByTestId(errorIds[name as keyof typeof errorIds]);
    expect(error).toHaveTextContent("The queue is unavailable.");
    expect(screen.queryByText(reason(1))).not.toBeInTheDocument();

    fireEvent.click(within(error).getByRole("button", { name: "Try again" }));
    expect(await screen.findByText(reason(1))).toBeInTheDocument();
    expect(screen.queryByTestId(errorIds[name as keyof typeof errorIds])).not.toBeInTheDocument();
  });

  it.each(queues)("$name queue: a failed second page can be tried again from that page", async ({ name, path, pager, reason }) => {
    serve((readPath, page, read) => readPath === path && page === 2 && read === 2);
    render(<MembershipCancellationsPage />);
    const nav = await screen.findByRole("navigation", { name: pager });
    await waitFor(() => expect(within(nav).getByText("Showing 1–25 of 100")).toBeInTheDocument());

    fireEvent.click(within(nav).getByRole("button", { name: "Next page" }));
    const error = await screen.findByTestId(errorIds[name as keyof typeof errorIds]);
    fireEvent.click(within(error).getByRole("button", { name: "Try again" }));

    expect(await screen.findByText(reason(2))).toBeInTheDocument();
    expect(
      within(screen.getByRole("navigation", { name: pager })).getByText("Showing 26–50 of 100"),
    ).toBeInTheDocument();
  });

  it("one queue's failed read is not cleared, or hidden, by a read of the other queue", async () => {
    serve((readPath, page) => readPath === "/api/admin/membership-cancellation-requests" && page === 2);
    render(<MembershipCancellationsPage />);
    const cancellationNav = await screen.findByRole("navigation", { name: "Cancellation request pages" });
    await waitFor(() => expect(within(cancellationNav).getByText("Showing 1–25 of 100")).toBeInTheDocument());
    fireEvent.click(within(cancellationNav).getByRole("button", { name: "Next page" }));
    await screen.findByTestId(errorIds.cancellation);

    // The archive queue reads its next page, successfully.
    const archiveNav = screen.getByRole("navigation", { name: "Archive request pages" });
    fireEvent.click(within(archiveNav).getByRole("button", { name: "Next page" }));
    expect(await screen.findByText(/Duplicate record \(a2\)/)).toBeInTheDocument();

    // The cancellation queue still says it could not be read, with its Try again.
    const error = screen.getByTestId(errorIds.cancellation);
    expect(within(error).getByRole("button", { name: "Try again" })).toBeInTheDocument();
    expect(screen.queryByText(/Moving overseas/)).not.toBeInTheDocument();
  });

  it("the archive queue's failed read is not cleared by a read of the cancellation queue either", async () => {
    serve((readPath, page) => readPath === "/api/admin/member-lifecycle-action-requests" && page === 2);
    render(<MembershipCancellationsPage />);
    const archiveNav = await screen.findByRole("navigation", { name: "Archive request pages" });
    await waitFor(() => expect(within(archiveNav).getByText("Showing 1–25 of 100")).toBeInTheDocument());
    fireEvent.click(within(archiveNav).getByRole("button", { name: "Next page" }));
    await screen.findByTestId(errorIds.archive);

    const cancellationNav = screen.getByRole("navigation", { name: "Cancellation request pages" });
    fireEvent.click(within(cancellationNav).getByRole("button", { name: "Next page" }));
    expect(await screen.findByText(/Moving overseas \(c2\)/)).toBeInTheDocument();

    expect(screen.getByTestId(errorIds.archive)).toBeInTheDocument();
    expect(screen.queryByText(/Duplicate record/)).not.toBeInTheDocument();
  });

  it("the cancellation card draws no total beside its error, nor the previous filter's total", async () => {
    serve((readPath, _page, read) => readPath === "/api/admin/membership-cancellation-requests" && read === 2);
    render(<MembershipCancellationsPage />);
    expect(await screen.findByText("100 requests")).toBeInTheDocument();

    // The next filter's read fails: the Open filter's total must not stay.
    fireEvent.change(screen.getByLabelText("Filter requests"), { target: { value: "COMPLETED" } });
    await screen.findByTestId(errorIds.cancellation);
    expect(screen.queryByText("100 requests")).not.toBeInTheDocument();
    expect(screen.queryByText("Loading requests")).not.toBeInTheDocument();

    // Try again succeeds, and the total comes back.
    fireEvent.click(within(screen.getByTestId(errorIds.cancellation)).getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("100 requests")).toBeInTheDocument();
  });

  // PR #5658 review: the header's summary states a queue's count only while
  // that queue's read stands; a failed read is neither a count nor "none".
  const summary = () => screen.getByRole("heading", { name: "Requests" }).parentElement as HTMLElement;

  it("the header says nothing is waiting only when both queues have been read", async () => {
    serve(() => true);
    render(<MembershipCancellationsPage />);
    await screen.findByTestId(errorIds.cancellation);
    await screen.findByTestId(errorIds.archive);

    expect(screen.queryByText(/No membership lifecycle requests awaiting review/)).not.toBeInTheDocument();
    expect(summary()).not.toHaveTextContent(/awaiting review/);
    expect(summary()).not.toHaveTextContent(/Loading/);
  });

  it("the header states only the queue that was read, and not a failed queue's last count", async () => {
    serve((readPath, _page, read) => readPath === "/api/admin/membership-cancellation-requests" && read > 1);
    render(<MembershipCancellationsPage />);
    await waitFor(() => expect(summary()).toHaveTextContent("7 cancellation requests and 100 archive requests awaiting review"));

    // The next filter's read fails: the 7 from the Open filter's read goes,
    // and the archive queue's 100 stays, without implying the other is empty.
    fireEvent.change(screen.getByLabelText("Filter requests"), { target: { value: "COMPLETED" } });
    await screen.findByTestId(errorIds.cancellation);
    expect(summary()).toHaveTextContent("100 archive requests awaiting review");
    expect(summary()).not.toHaveTextContent(/cancellation request/);
    expect(summary()).not.toHaveTextContent(/No membership lifecycle/);
  });

  it("the header drops a failed archive queue's count and does not say the other is empty", async () => {
    serve((readPath, _page, read) => readPath === "/api/admin/member-lifecycle-action-requests" && read > 1);
    render(<MembershipCancellationsPage />);
    await waitFor(() => expect(summary()).toHaveTextContent("7 cancellation requests and 100 archive requests awaiting review"));

    fireEvent.click(screen.getByRole("button", { name: "Refresh membership lifecycle requests" }));
    await screen.findByTestId(errorIds.archive);
    expect(summary()).toHaveTextContent("7 cancellation requests awaiting review");
    expect(summary()).not.toHaveTextContent(/archive request/);
  });
});
