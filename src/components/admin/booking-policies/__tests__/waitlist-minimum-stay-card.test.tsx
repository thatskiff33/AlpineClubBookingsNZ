// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@/lib/__tests__/support/club-time-render";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const access = vi.hoisted(() => ({ canEdit: true }));
const LODGES = vi.hoisted(() => [
  { id: "lodge-1", name: "Lodge One" },
  { id: "lodge-2", name: "Lodge Two" },
]);

vi.mock("@/hooks/use-admin-area-edit-access", () => ({
  useAdminAreaEditAccess: () => access.canEdit,
  ADMIN_VIEW_ONLY_ACTION_REASON: "View-only reason",
}));
// A native select drives the same onChange as the portalled one.
vi.mock("../policy-scope-select", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("../policy-scope-select")),
  usePolicyScopeOptions: (lodgeId: string | null) => ({
    state: lodgeId
      ? { kind: "lodge", lodgeId, lodgeName: LODGES.find((l) => l.id === lodgeId)?.name }
      : { kind: "club-wide" },
    lodges: LODGES,
    reload: vi.fn(),
  }),
  PolicyScopeSelect: ({
    value,
    onChange,
    disabled,
  }: {
    value: string | null;
    onChange: (lodgeId: string | null) => void;
    disabled?: boolean;
  }) => (
    <select
      aria-label="Rules for"
      value={value ?? ""}
      disabled={disabled}
      onChange={(event) => onChange(event.target.value || null)}
    >
      <option value="">Club-wide rules (default)</option>
      {LODGES.map((lodge) => (
        <option key={lodge.id} value={lodge.id}>
          {lodge.name}
        </option>
      ))}
    </select>
  ),
}));

import { MinimumStayPolicies } from "../minimum-night-stay-section";

const CLUB = {
  scopeKey: "club-wide",
  lodgeId: null,
  basis: "NIGHTS_ASKED_FOR",
  version: 0,
  configured: false,
  clubBasis: "NIGHTS_ASKED_FOR",
  effective: { basis: "NIGHTS_ASKED_FOR", source: "BUILT_IN_DEFAULT" },
};
const LODGE_ONE = {
  ...CLUB,
  scopeKey: "lodge-1",
  lodgeId: "lodge-1",
  basis: "NIGHTS_LEFT",
  version: 3,
  configured: true,
  effective: { basis: "NIGHTS_LEFT", source: "LODGE" },
};
const LODGE_TWO = { ...CLUB, scopeKey: "lodge-2", lodgeId: "lodge-2", basis: null };

/** Answers the setting by scope, everything else as an empty list. */
function serve(
  answers: Record<string, unknown>,
  put?: (body: Record<string, unknown>) => Response | Promise<Response>,
) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (!url.includes("waitlist-minimum-stay")) return Response.json([]);
    if (init?.method === "PUT") return put!(JSON.parse(String(init.body)));
    return Response.json(answers[new URL(url, "https://x.test").searchParams.get("lodgeId") ?? ""]);
  });
  vi.stubGlobal("fetch", fetchMock);
  return {
    puts: () =>
      fetchMock.mock.calls
        .filter(([, init]) => init?.method === "PUT")
        .map(([, init]) => JSON.parse(String(init!.body))),
  };
}

const card = async () =>
  (await screen.findByText("Waitlist: when a night has passed")).closest(
    "[role=region], section, div[data-slot=card]",
  ) as HTMLElement;
const edit = async () => {
  const region = await card();
  fireEvent.click(await within(region).findByRole("button", { name: "Edit" }));
  return region;
};

beforeEach(() => {
  access.canEdit = true;
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("the waitlist's minimum-stay card", () => {
  it("reads as text until Edit, and Save waits for a change", async () => {
    serve({ "": CLUB });
    render(<MinimumStayPolicies />);
    const region = await card();

    expect(await within(region).findByText("The nights they asked for (default)")).toBeVisible();
    expect(within(region).queryByRole("radio")).not.toBeInTheDocument();

    await edit();
    // The club has nothing above it to follow.
    expect(within(region).getAllByRole("radio")).toHaveLength(2);
    expect(within(region).getByRole("button", { name: "Save" })).toBeDisabled();
    fireEvent.click(within(region).getByRole("radio", { name: /^The nights that are left/ }));
    expect(within(region).getByRole("button", { name: "Save" })).toBeEnabled();
  });

  it("saves the club's first answer without a version", async () => {
    const server = serve({ "": CLUB }, () =>
      Response.json({ ...CLUB, basis: "NIGHTS_LEFT", version: 1, configured: true }),
    );
    render(<MinimumStayPolicies />);
    const region = await edit();
    fireEvent.click(within(region).getByRole("radio", { name: /^The nights that are left/ }));
    fireEvent.click(within(region).getByRole("button", { name: "Save" }));

    expect(await screen.findByText("Waitlist setting saved")).toBeVisible();
    expect(server.puts()).toEqual([{ basis: "NIGHTS_LEFT" }]);
    expect(within(region).getByText("The nights that are left")).toBeVisible();
  });

  it("puts the saved answer back on Cancel", async () => {
    const server = serve({ "": CLUB });
    render(<MinimumStayPolicies />);
    const region = await edit();
    fireEvent.click(within(region).getByRole("radio", { name: /^The nights that are left/ }));
    fireEvent.click(within(region).getByRole("button", { name: "Cancel" }));
    expect(within(region).getByText("The nights they asked for (default)")).toBeVisible();
    expect(server.puts()).toEqual([]);
  });

  it("follows the scope: each lodge's own answer, with the club's shown", async () => {
    const server = serve(
      { "": CLUB, "lodge-1": LODGE_ONE, "lodge-2": LODGE_TWO },
      () => Response.json({ ...LODGE_ONE, basis: null, version: 4 }),
    );
    render(<MinimumStayPolicies />);
    await screen.findByText("The nights they asked for (default)");

    fireEvent.change(screen.getByLabelText("Rules for"), { target: { value: "lodge-2" } });
    expect(await screen.findByText("Use the club's setting")).toBeVisible();
    expect(screen.getByText("The club's setting now: the nights they asked for.")).toBeVisible();

    fireEvent.change(screen.getByLabelText("Rules for"), { target: { value: "lodge-1" } });
    expect(await screen.findByText("The nights that are left")).toBeVisible();
    const region = await edit();
    fireEvent.click(within(region).getByRole("radio", { name: /Use the club's setting/ }));
    fireEvent.click(within(region).getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(server.puts()).toEqual([{ basis: null, version: 3, lodgeId: "lodge-1" }]),
    );
  });

  // One lodge lists "Use the club's setting" first, and reading shows one answer only.
  it("names each answer in the example, so it reads the same at every scope", async () => {
    serve({ "": CLUB, "lodge-2": LODGE_TWO });
    render(<MinimumStayPolicies />);
    const example = /"The nights they asked for" offers Sam the 2 nights left\. "The nights that are left" passes Sam over/;
    expect(await screen.findByText(example)).toBeVisible();
    fireEvent.change(screen.getByLabelText("Rules for"), { target: { value: "lodge-2" } });
    await screen.findByText("Use the club's setting");
    expect(screen.getByText(example)).toBeVisible();
  });

  it("holds the scope still while a save is out", async () => {
    let finish!: (response: Response) => void;
    serve({ "": CLUB }, () => new Promise<Response>((resolve) => (finish = resolve)));
    render(<MinimumStayPolicies />);
    const region = await edit();
    fireEvent.click(within(region).getByRole("radio", { name: /^The nights that are left/ }));
    fireEvent.click(within(region).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(screen.getByLabelText("Rules for")).toBeDisabled());
    finish(Response.json({ ...CLUB, basis: "NIGHTS_LEFT", version: 1, configured: true }));
    await waitFor(() => expect(screen.getByLabelText("Rules for")).toBeEnabled());
  });

  it("shows the latest answer and says why when somebody else saved first", async () => {
    const answers: Record<string, unknown> = { "": CLUB };
    serve(answers, () => {
      answers[""] = { ...CLUB, basis: "NIGHTS_LEFT", version: 1, configured: true };
      return Response.json(
        { error: "This waitlist setting changed since you opened it.", code: "POLICY_VERSION_CONFLICT" },
        { status: 409 },
      );
    });
    render(<MinimumStayPolicies />);
    const region = await edit();
    fireEvent.click(within(region).getByRole("radio", { name: /^The nights that are left/ }));
    fireEvent.click(within(region).getByRole("button", { name: "Save" }));
    expect(
      await screen.findByText("This waitlist setting changed since you opened it."),
    ).toBeVisible();
    expect(await within(region).findByText("The nights that are left")).toBeVisible();
  });

  it("hides an unsaved answer when a conflict reload fails, until retry succeeds", async () => {
    const answers: Record<string, unknown> = { "": CLUB };
    serve(answers, () => {
      answers[""] = null;
      return Response.json({ error: "The latest setting is shown below." }, { status: 409 });
    });
    render(<MinimumStayPolicies />);
    const region = await edit();
    fireEvent.click(within(region).getByRole("radio", { name: /^The nights that are left/ }));
    fireEvent.click(within(region).getByRole("button", { name: "Save" }));
    const retry = await within(region).findByRole("button", { name: "Try again" });
    expect(screen.queryByText(/latest setting/)).not.toBeInTheDocument();
    expect(within(region).queryByRole("radio")).not.toBeInTheDocument();
    expect(within(region).queryByRole("button", { name: "Save" })).not.toBeInTheDocument();
    answers[""] = CLUB;
    fireEvent.click(retry);
    expect(await within(region).findByRole("button", { name: "Edit" })).toBeVisible();
  });

  it("shows one view-only banner for the page and no way to edit", async () => {
    access.canEdit = false;
    serve({ "": CLUB });
    render(<MinimumStayPolicies />);
    const region = await card();
    expect(await within(region).findByRole("button", { name: "Edit" })).toBeDisabled();
    expect(
      screen.getAllByText(/Bookings edit access is required/),
    ).toHaveLength(1);
  });

  it("offers another try, not a guessed answer, when it cannot be read", async () => {
    const answers: Record<string, unknown> = { "": { basis: "NIGHTS_ASKED_FOR" } };
    serve(answers);
    render(<MinimumStayPolicies />);
    const region = await card();
    const again = await within(region).findByRole("button", { name: "Try again" });
    expect(within(region).queryByRole("button", { name: "Edit" })).not.toBeInTheDocument();
    answers[""] = CLUB;
    fireEvent.click(again);
    expect(await within(region).findByText("The nights they asked for (default)")).toBeVisible();
  });
});
