// @vitest-environment jsdom

// #5347: the backups screen's one-off writes (the status card's run button, the
// credentials save, the local card's run and restore) word a refused write the
// one way every admin screen does. A worded 403 keeps its own sentence, a bare
// 403 shows the shared reason (never the raw word "Forbidden"), a 4xx shows the
// server's sentence, and a 5xx or an unreadable reply shows the control's own
// message.

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@/lib/__tests__/support/club-time-render";
import { afterEach, describe, vi } from "vitest";
import {
  itShowsEveryRefusal,
  itWordsA403Save,
} from "@/lib/__tests__/support/failed-write-cases";
import { BackupsClient } from "../backups-client";
import { LocalBackupCard } from "../local-backup-card";

vi.mock("@/components/confirm-its-you", () => ({
  fetchWithRecentAuth: (...args: Parameters<typeof fetch>) => fetch(...args),
}));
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

type Answer = () => Response | Promise<Response>;

const STATUS = {
  enabled: true,
  bucket: "club-backups",
  region: "ap-southeast-2",
  retentionDays: 30,
  accessKeyIdSet: true,
  secretAccessKeySet: true,
  restoreValidationUrlSet: false,
  localEnabled: true,
  localPath: "/var/backups",
  localPathFromEnv: false,
  anyDestinationEnabled: true,
  localBackups: [
    { filename: "club-2026-06-30.dump", sizeBytes: 2048, modifiedAt: "2026-06-30T02:00:00.000Z" },
  ],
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

/** The status read answers success; the write under test is answered by `answer`. */
function stubFetch(refuse: (url: string) => boolean, answer: Answer) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (refuse(url)) return answer();
      if (url.includes("/backups/status")) return Response.json(STATUS);
      return Response.json({});
    }),
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const renderLocalCard = () =>
  render(
    <LocalBackupCard
      status={STATUS}
      canEdit={true}
      canManageDestination={true}
      onSaved={async () => null}
    />,
  );

describe("status card run button", () => {
  const submit = async (answer: Answer) => {
    stubFetch((url) => url.endsWith("/backups/run"), answer);
    render(<BackupsClient />);
    fireEvent.click(await screen.findByRole("button", { name: "Run backup now" }));
  };
  itWordsA403Save({ submit });
  itShowsEveryRefusal({ submit, fallback: "Could not start a backup." });
});

describe("credentials save", () => {
  const submit = async (answer: Answer) => {
    stubFetch((url) => url.endsWith("/integrations/credentials"), answer);
    render(<BackupsClient />);
    fireEvent.change(await screen.findByLabelText(/S3 access key ID/), { target: { value: "AKIAFAKE" } });
    fireEvent.click(screen.getByRole("button", { name: "Save credentials" }));
  };
  itWordsA403Save({ submit });
  itShowsEveryRefusal({ submit, fallback: "Could not save the credential." });
});

describe("local card manual backup", () => {
  const submit = async (answer: Answer) => {
    stubFetch((url) => url.endsWith("/backups/run"), answer);
    renderLocalCard();
    fireEvent.click(await screen.findByRole("button", { name: "Manual Backup" }));
  };
  itWordsA403Save({ submit });
  itShowsEveryRefusal({ submit, fallback: "Could not start the backup." });
});

describe("local card restore", () => {
  const submit = async (answer: Answer) => {
    stubFetch((url) => url.endsWith("/backups/restore"), answer);
    renderLocalCard();
    fireEvent.click(await screen.findByRole("button", { name: "Restore this backup…" }));
    fireEvent.click(screen.getByRole("button", { name: "Yes, overwrite the database" }));
  };
  itWordsA403Save({ submit });
  itShowsEveryRefusal({ submit, fallback: "The restore failed." });
});
