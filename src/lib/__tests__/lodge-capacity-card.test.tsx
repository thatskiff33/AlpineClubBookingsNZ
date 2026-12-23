// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const lodgeOptions = {
  lodges: [
    { id: "lodge-a", name: "Lodge A" },
    { id: "lodge-b", name: "Lodge B" },
  ],
  loading: false,
  failed: false,
  forbidden: false,
  reload: vi.fn(),
};

vi.mock("@/components/lodge-select", async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import("@/components/lodge-select");
  const React = await import("react");
  return {
    ...actual,
    useLodgeOptions: () => lodgeOptions,
    LodgeSelect: ({ lodges, value, onChange }: {
      lodges: Array<{ id: string; name: string }>;
      value: string | null;
      onChange: (value: string | null) => void;
    }) => {
      React.useEffect(() => {
        if (!value && lodges[0]) onChange(lodges[0].id);
      }, [lodges, onChange, value]);
      return (
        <div>
          {lodges.map((lodge) => (
            <button key={lodge.id} onClick={() => onChange(lodge.id)}>
              Choose {lodge.name}
            </button>
          ))}
        </div>
      );
    },
  };
});

// #1940: the card reads the session permission matrix for view-only gating;
// provide an edit-level admin session so the pre-existing cases keep working.
vi.mock("next-auth/react", () => ({
  useSession: () => ({
    data: {
      user: {
        id: "admin-1",
        adminPermissionMatrix: {
          overview: "edit",
          bookings: "edit",
          membership: "edit",
          finance: "edit",
          lodge: "edit",
          content: "edit",
          support: "edit",
        },
      },
    },
  }),
}));
vi.mock("@/components/club-identity-provider", () => ({
  useClubIdentity: () => ({ hutLeaderLabel: "Hut Leader" }),
}));
import { LodgeCapacityCard } from "@/components/admin/lodge-capacity-card";
import { expectRecoveryAlertToHoldFocus } from "@/lib/__tests__/helpers/focus";
import { htmlErrorPage, itWordsA403Save } from "@/lib/__tests__/support/failed-write-cases";

function settings(capacity: number) {
  return {
    capacity,
    hutLeaderLookaheadDays: 14,
    schoolGroupSoftCap: 12,
    clubConfigCapacity: 30,
  };
}

function response(status: number, body: Record<string, unknown>) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as Response;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolver) => {
    resolve = resolver;
  });
  return { promise, resolve };
}

function stubFetch(status: number, body: Record<string, unknown> = {}) {
  const fetchMock = vi.fn(async () => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  })) as unknown as typeof fetch;
  vi.stubGlobal("fetch", fetchMock);
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

beforeEach(() => {
  lodgeOptions.lodges = [
    { id: "lodge-a", name: "Lodge A" },
    { id: "lodge-b", name: "Lodge B" },
  ];
  lodgeOptions.loading = false;
  lodgeOptions.failed = false;
  lodgeOptions.forbidden = false;
});

describe("LodgeCapacityCard — graceful cross-area 403 (#1548)", () => {
  it("renders nothing on a 403 and shows no error box", async () => {
    stubFetch(403, { error: "Forbidden" });
    render(<LodgeCapacityCard />);

    // The card is briefly visible while loading, then unmounts to null once the
    // forbidden status resolves — never the red error box.
    await waitFor(() => {
      expect(screen.queryByText("Lodge settings")).toBeNull();
    });
    expect(screen.queryByText("Failed to load lodge settings")).toBeNull();
  });

  it("keeps a worded 403's own sentence in the error box instead of hiding the card (#5347)", async () => {
    stubFetch(403, { error: "Confirm it's you before continuing." });
    render(<LodgeCapacityCard />);

    expect(await screen.findByText("Confirm it's you before continuing.")).toBeTruthy();
    expect(screen.getByText("Lodge settings")).toBeTruthy();
  });

  it("renders nothing on a 401 and shows no error box", async () => {
    stubFetch(401, { error: "Unauthorized" });
    render(<LodgeCapacityCard />);

    await waitFor(() => {
      expect(screen.queryByText("Lodge settings")).toBeNull();
    });
    expect(screen.queryByText("Unauthorized")).toBeNull();
  });

  it("keeps the error box on a genuine 500 failure", async () => {
    stubFetch(500, {});
    render(<LodgeCapacityCard />);

    await waitFor(() => {
      expect(screen.getByText("Failed to load lodge settings")).toBeTruthy();
    });
    // #2934: the failure is the actionable target, so it takes focus.
    await expectRecoveryAlertToHoldFocus(screen.getByRole("alert"));
  });

  it("moves attention to the top of the card when a save succeeds (#2934)", async () => {
    const fetchMock = vi.fn((_input: RequestInfo | URL, init?: RequestInit) =>
      Promise.resolve(
        init?.method === "PUT" ? response(200, settings(15)) : response(200, settings(11)),
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    render(<LodgeCapacityCard />);
    await waitFor(() => expect(screen.getByLabelText("Capacity (beds/guests)")).toHaveValue(11));
    const capacity = screen.getByLabelText("Capacity (beds/guests)");
    fireEvent.change(capacity, { target: { value: "15" } });
    fireEvent.click(screen.getByRole("button", { name: /^save$/i }));

    await waitFor(() => expect(screen.getByText("Lodge settings saved.")).toBeInTheDocument());
    // Focus leaves the Save button for the card, whose top the success
    // positioned at — the confirmation and the saved values are what the admin
    // lands on.
    await waitFor(() => expect(document.activeElement).not.toBe(document.body));
    const card = document.activeElement as HTMLElement;
    expect(card).not.toBe(capacity);
    expect(card).toContainElement(screen.getByText("Lodge settings saved."));
    expect(card).toContainElement(capacity);
  });
});

describe("LodgeCapacityCard lodge-switch response ownership (#2701)", () => {
  it("keeps a slow Lodge A GET from replacing the newer Lodge B values", async () => {
    const lodgeA = deferred<Response>();
    const fetchMock = vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("lodgeId=lodge-a")) return lodgeA.promise;
      if (url.includes("lodgeId=lodge-b")) {
        return Promise.resolve(response(200, settings(22)));
      }
      throw new Error(`Unexpected fetch ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<LodgeCapacityCard />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining("lodgeId=lodge-a"),
      expect.anything(),
    ));

    fireEvent.click(screen.getByRole("button", { name: "Choose Lodge B" }));
    await waitFor(() => expect(screen.getByLabelText("Capacity (beds/guests)")).toHaveValue(22));

    await act(async () => {
      lodgeA.resolve(response(200, settings(11)));
      await lodgeA.promise;
    });
    expect(screen.getByLabelText("Capacity (beds/guests)")).toHaveValue(22);
  });

  it("does not let a Lodge A save response overwrite Lodge B or claim it was saved", async () => {
    const lodgeASave = deferred<Response>();
    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === "PUT") return lodgeASave.promise;
      if (url.includes("lodgeId=lodge-a")) {
        return Promise.resolve(response(200, settings(11)));
      }
      if (url.includes("lodgeId=lodge-b")) {
        return Promise.resolve(response(200, settings(22)));
      }
      throw new Error(`Unexpected fetch ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<LodgeCapacityCard />);
    await waitFor(() => expect(screen.getByLabelText("Capacity (beds/guests)")).toHaveValue(11));
    fireEvent.change(screen.getByLabelText("Capacity (beds/guests)"), {
      target: { value: "15" },
    });
    fireEvent.click(screen.getByRole("button", { name: /^save$/i }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
      "/api/admin/lodge-settings",
      expect.objectContaining({ method: "PUT" }),
    ));

    fireEvent.click(screen.getByRole("button", { name: "Choose Lodge B" }));
    await waitFor(() => expect(screen.getByLabelText("Capacity (beds/guests)")).toHaveValue(22));

    await act(async () => {
      lodgeASave.resolve(response(200, settings(99)));
      await lodgeASave.promise;
    });
    expect(screen.getByLabelText("Capacity (beds/guests)")).toHaveValue(22);
    expect(screen.queryByText("Lodge settings saved.")).not.toBeInTheDocument();
  });
});

describe("LodgeCapacityCard reads the shared capacity bounds (#2724)", () => {
  it("refuses a figure above the server's maximum instead of sending it", async () => {
    // This card writes the SAME `LodgeSettings.capacity` through the SAME
    // route as the lodge configuration screen's capacity field, and it carried
    // its own copy of the rule with no upper bound at all: a figure above the
    // schema's 100,000 passed here and came back a bare "Invalid input".
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "PUT") throw new Error("PUT must not be attempted");
      return response(200, settings(22));
    }) as unknown as typeof fetch;
    vi.stubGlobal("fetch", fetchMock);

    render(<LodgeCapacityCard />);
    const field = await screen.findByLabelText("Capacity (beds/guests)");
    expect(field).toHaveAttribute("max", "100000");

    fireEvent.change(field, { target: { value: "100001" } });
    fireEvent.click(screen.getByRole("button", { name: /Save/ }));

    expect(
      await screen.findByText(
        "Enter a whole number from 1 to 100,000, or clear it to fall back.",
      ),
    ).toBeInTheDocument();
  });
});

describe("LodgeCapacityCard — a refused save (#5347)", () => {
  async function refuseSave(answer: () => Response | Promise<Response>) {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) =>
        init?.method === "PUT" ? answer() : Response.json(settings(11)),
      ),
    );
    render(<LodgeCapacityCard />);
    await waitFor(() => expect(screen.getByLabelText("Capacity (beds/guests)")).toHaveValue(11));
    fireEvent.change(screen.getByLabelText("Capacity (beds/guests)"), { target: { value: "15" } });
    fireEvent.click(screen.getByRole("button", { name: /^save$/i }));
  }

  itWordsA403Save({ submit: refuseSave });

  it("shows the card's own sentence for an HTML 502", async () => {
    await refuseSave(() => htmlErrorPage(502));
    expect(await screen.findByText("Failed to save lodge settings")).toBeInTheDocument();
  });
});
