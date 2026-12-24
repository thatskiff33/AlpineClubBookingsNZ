// @vitest-environment jsdom

import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ComponentProps, ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { MemberImportDialog } from "@/app/(admin)/admin/membership/members/_components/member-import-dialog";
import { ClubTimeProvider } from "@/components/club-time-provider";
import type { ImportResult } from "@/app/(admin)/admin/membership/members/_types";
import { CLUB_FORMAT_TEST } from "@/lib/__tests__/support/club-format-fixture";

const fetchMock = vi.fn();

// #2941: the dialog reads the member-field flags (dietary column on/off) for
// its preview. Served from a mock so the settings read does not consume the
// import POST's queued fetch response.
vi.mock("@/lib/use-member-fields-settings", async () => {
  const { DEFAULT_MEMBER_FIELDS_SETTINGS } = await import("@/config/member-fields");
  return { useMemberFieldsSettings: () => DEFAULT_MEMBER_FIELDS_SETTINGS };
});

vi.mock("@/components/ui/badge", () => ({
  Badge: ({ children }: { children: ReactNode }) => <span>{children}</span>,
}));

vi.mock("@/components/ui/button", () => ({
  Button: ({ children, ...props }: ComponentProps<"button">) => (
    <button type="button" {...props}>
      {children}
    </button>
  ),
}));

vi.mock("@/components/ui/checkbox", () => ({
  Checkbox: ({
    checked,
    onCheckedChange,
    ...props
  }: Omit<ComponentProps<"input">, "onChange"> & {
    onCheckedChange?: (checked: boolean) => void;
  }) => (
    <input
      type="checkbox"
      checked={Boolean(checked)}
      onChange={(event) => onCheckedChange?.(event.currentTarget.checked)}
      {...props}
    />
  ),
}));

vi.mock("@/components/ui/dialog", () => ({
  Dialog: ({ children, open }: { children: ReactNode; open?: boolean }) =>
    open ? <div role="dialog">{children}</div> : null,
  DialogContent: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DialogDescription: ({ children }: { children: ReactNode }) => <p>{children}</p>,
  DialogFooter: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DialogHeader: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children: ReactNode }) => <h2>{children}</h2>,
}));

vi.mock("@/components/ui/input", () => ({
  Input: (props: ComponentProps<"input">) => <input {...props} />,
}));

vi.mock("@/components/ui/label", () => ({
  Label: (props: ComponentProps<"label">) => <label {...props} />,
}));

vi.mock("@/components/ui/select", () => ({
  Select: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  SelectContent: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  SelectItem: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  SelectTrigger: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  SelectValue: () => <span />,
}));

vi.mock("@/components/ui/table", () => ({
  Table: ({ children }: { children: ReactNode }) => <table>{children}</table>,
  TableBody: ({ children }: { children: ReactNode }) => <tbody>{children}</tbody>,
  TableCell: ({ children }: { children: ReactNode }) => <td>{children}</td>,
  TableHead: ({ children }: { children: ReactNode }) => <th>{children}</th>,
  TableHeader: ({ children }: { children: ReactNode }) => <thead>{children}</thead>,
  TableRow: ({ children }: { children: ReactNode }) => <tr>{children}</tr>,
}));

function jsonResponse(body: ImportResult) {
  return {
    ok: true,
    json: async () => body,
  };
}

function renderImportDialog() {
  const onImported = vi.fn();
  const onError = vi.fn();
  // #3123: the dialog's preview decides "cancelled date cannot be in the
  // future" against the CLUB's day, which it takes from `useClubTime()`. The
  // hook THROWS outside a provider rather than falling back to a plausible
  // wrong day, so a bare render is a hard failure by design — the zone is
  // supplied here, and `America/Denver` is chosen because it is not
  // `APP_TIME_ZONE`'s own fallback.
  render(
    <ClubTimeProvider zone="America/Denver" locale={CLUB_FORMAT_TEST.locale}>
      <MemberImportDialog
        open
        onOpenChange={vi.fn()}
        onImported={onImported}
        onError={onError}
      />
    </ClubTimeProvider>,
  );
  return { onImported, onError };
}

async function uploadValidCsv() {
  const file = new File(
    [
      [
        "First Name,Last Name,Email",
        "Existing,User,existing@test.com",
        "New,User,new@test.com",
      ].join("\n"),
    ],
    "members.csv",
    { type: "text/csv" },
  );

  fireEvent.change(screen.getByLabelText("CSV File"), {
    target: { files: [file] },
  });

  await screen.findByText("members.csv");
  fireEvent.click(screen.getByRole("button", { name: /Continue/ }));
  fireEvent.click(screen.getByRole("button", { name: /Validate/ }));
  await screen.findByText("Rows Ready");
}

describe("MemberImportDialog", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    global.fetch = fetchMock as typeof fetch;
  });

  it("treats zero-created imports as no-ops and keeps skipped details visible", async () => {
    const result: ImportResult = {
      created: 0,
      skipped: 2,
      skippedRows: [
        {
          row: 2,
          email: "existing@test.com",
          reason: "Matching member already exists for this email and name",
        },
        {
          row: 3,
          email: "new@test.com",
          reason: "Duplicate member identity already appears earlier in this import",
        },
      ],
      errors: [],
      total: 2,
    };
    fetchMock.mockResolvedValueOnce(jsonResponse(result));
    const { onImported, onError } = renderImportDialog();

    await uploadValidCsv();
    fireEvent.click(screen.getByRole("button", { name: /Import 2 Members/ }));

    expect(await screen.findByText("No members were imported. Review the skipped rows below."))
      .toBeTruthy();
    expect(screen.getByText(/Row 2: Matching member already exists for this email and name \(existing@test.com\)/))
      .toBeTruthy();
    expect(screen.getByText(/Row 3: Duplicate member identity already appears earlier in this import \(new@test.com\)/))
      .toBeTruthy();
    expect(onImported).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });

  it("reports created and skipped counts and passes successful results to the parent", async () => {
    const result: ImportResult = {
      created: 2,
      createdLoginEnabled: 1,
      createdNonLogin: 1,
      skipped: 1,
      skippedRows: [
        {
          row: 4,
          email: "skipped@test.com",
          reason: "Matching member already exists for this email and name",
        },
      ],
      rowNotes: [
        {
          row: 3,
          email: "shared@test.com",
          note: "Imported as Can't Login because an earlier row in this import uses this email for login",
        },
      ],
      errors: [],
      total: 3,
    };
    fetchMock.mockResolvedValueOnce(jsonResponse(result));
    const { onImported } = renderImportDialog();

    await uploadValidCsv();
    fireEvent.click(screen.getByRole("button", { name: /Import 2 Members/ }));

    expect(
      await screen.findByText(
        "Imported 2 member(s): 1 can log in, 1 Can't Login. Skipped 1.",
      ),
    ).toBeTruthy();
    expect(
      screen.getByText(
        /Row 3: Imported as Can't Login because an earlier row in this import uses this email for login \(shared@test.com\)/,
      ),
    ).toBeTruthy();
    await waitFor(() => expect(onImported).toHaveBeenCalledWith(result));
  });

  // ALP-1086. MUTATION PROOF. Remove `event.target.value = ""` or the name beside the
  // parse error and this goes red.
  it("names a file that cannot be parsed and empties the picker, so the corrected file can be chosen again", async () => {
    renderImportDialog();
    const input = screen.getByLabelText<HTMLInputElement>("CSV File");
    // jsdom cannot hold a chosen file's name, so watch the picker being emptied:
    // Safari stays silent when the file it still holds is chosen again.
    const emptied = vi.spyOn(input, "value", "set");
    const choose = (...files: File[]) => fireEvent.change(input, { target: { files } });

    choose(new File(['First Name,Last Name,Email\n"New,User,new@test.com'], "members.csv"));
    expect(await screen.findByText(/^Line \d+: /)).toBeTruthy();
    expect(emptied).toHaveBeenCalledWith("");
    expect(screen.getByText("members.csv")).toBeTruthy();

    // A cancelled file window changes nothing.
    choose();
    expect(screen.getByText(/^Line \d+: /)).toBeTruthy();
    expect(screen.getByText("members.csv")).toBeTruthy();

    choose(new File(["First Name,Last Name,Email\nNew,User,new@test.com"], "members.csv"));
    expect(await screen.findByText("new@test.com")).toBeTruthy();
    expect(screen.queryByText(/^Line \d+: /)).toBeNull();
  });
});
