// @vitest-environment jsdom

/*
  #5347 — a bare 403 on a read of the backup status says the admin's role
  cannot view the backup settings, never the raw word "Forbidden". Three
  places read that route: the page's status panel, and the S3 and local cards'
  own loads, each held here on its own.
*/

import "@testing-library/jest-dom/vitest";
import {
  cleanup,
  render,
  screen,
  within,
} from "@/lib/__tests__/support/club-time-render";
import { afterEach, describe, expect, it, vi } from "vitest";
import { bareForbiddenReply } from "@/lib/__tests__/support/failed-write-cases";
import { STATUS_VIEW_FORBIDDEN_REASON } from "../backup-status";
import { BackupsClient } from "../backups-client";
import { LocalBackupCard } from "../local-backup-card";

vi.mock("next-auth/react", () => ({
  useSession: () => ({
    status: "authenticated",
    data: {
      user: {
        id: "admin-1",
        adminPermissionMatrix: {
          overview: "view",
          bookings: "view",
          membership: "view",
          finance: "view",
          lodge: "view",
          content: "view",
          support: "edit",
        },
      },
    },
  }),
}));

vi.mock("@/hooks/use-admin-area-edit-access", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/hooks/use-admin-area-edit-access")),
  useAdminAreaEditAccess: () => true,
}));

const STATUS = {
  enabled: true,
  bucket: "club-backups",
  region: "ap-southeast-2",
  retentionDays: 30,
  accessKeyIdSet: true,
  secretAccessKeySet: true,
  restoreValidationUrlSet: false,
  localEnabled: false,
  localPath: null,
  localPathFromEnv: false,
  anyDestinationEnabled: true,
  localBackups: [],
  localDiskSpace: null,
  localError: null,
  durable: true,
  needsReentry: false,
  running: false,
  activeRun: null,
  recentRuns: [],
  legacyEnvVars: [],
  legacyEnvUnmigrated: false,
  cronSchedule: "0 2 * * *",
  canManageDestination: true,
};

/** The page's own status read answers 200; every later read a bare 403. */
function firstStatusThenForbidden() {
  let reads = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      reads += 1;
      return reads === 1 ? Response.json(STATUS) : bareForbiddenReply();
    }),
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("a bare 403 on the backup status read (#5347)", () => {
  it("the status panel shows the view-forbidden sentence", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => bareForbiddenReply()));
    render(<BackupsClient />);

    expect(await screen.findByRole("alert")).toHaveTextContent(STATUS_VIEW_FORBIDDEN_REASON);
    expect(screen.queryByText("Forbidden")).not.toBeInTheDocument();
  });

  it("the S3 card's load shows the view-forbidden sentence", async () => {
    firstStatusThenForbidden();
    render(<BackupsClient />);

    const card = await screen.findByRole("region", { name: "AWS S3 Backup" });
    expect(await within(card).findByText(STATUS_VIEW_FORBIDDEN_REASON)).toBeInTheDocument();
    expect(within(card).queryByText("Forbidden")).not.toBeInTheDocument();
  });

  it("the local card's load shows the view-forbidden sentence", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => bareForbiddenReply()));
    render(
      <LocalBackupCard
        status={STATUS}
        canEdit={true}
        canManageDestination={true}
        onSaved={async () => null}
      />,
    );

    expect(await screen.findByText(STATUS_VIEW_FORBIDDEN_REASON)).toBeInTheDocument();
    expect(screen.queryByText("Forbidden")).not.toBeInTheDocument();
  });
});
