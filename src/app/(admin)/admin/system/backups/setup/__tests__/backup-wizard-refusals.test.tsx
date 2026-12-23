// @vitest-environment jsdom

// #5347: the backup setup wizard's writes word a refused save the one way every
// admin screen does. A worded 403 keeps its own sentence, a bare 403 shows the
// shared reason (never the raw word "Forbidden"), a 4xx shows the server's
// sentence, and a 5xx or an unreadable reply shows the step's own message.

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  htmlErrorPage,
  itShowsEveryRefusal,
  itWordsA403Save,
} from "@/lib/__tests__/support/failed-write-cases";
import {
  CredentialsStep,
  DestinationStep,
  OperationalStep,
  VerificationStep,
} from "../backup-wizard-steps";
import type { BackupWizardContext } from "../use-backup-wizard-context";
import type { WizardStepHelpers } from "@/components/admin/integration-wizard";

vi.mock("@/components/confirm-its-you", () => ({
  fetchWithRecentAuth: (...args: Parameters<typeof fetch>) => fetch(...args),
}));
vi.mock("next/link", () => ({
  __esModule: true,
  default: ({ children, href }: { children: React.ReactNode; href: string }) => (
    <a href={href}>{children}</a>
  ),
}));

type Answer = () => Response | Promise<Response>;

const context: BackupWizardContext = {
  legacyEnvVars: [],
  legacyEnvUnmigrated: false,
  accessKeyIdSet: false,
  secretAccessKeySet: false,
  bucket: null,
  region: "ap-southeast-2",
  enabled: true,
  retentionDays: 7,
  durable: true,
  needsReentry: false,
  canManageDestination: true,
  running: false,
  latestRun: null,
  verified: false,
  verifiedS3Key: null,
  verifiedSizeBytes: null,
  latestRunFailed: false,
  latestRunError: null,
};

const helpers: WizardStepHelpers = {
  canEdit: true,
  refresh: vi.fn(),
  goNext: vi.fn(),
  isVerified: false,
  optional: false,
  acknowledged: false,
  skip: vi.fn(),
  reportSaving: vi.fn(),
  ancestorRendersViewOnlyBanner: true,
};

/**
 * The wizard's save steps word a request that never got an answer with their
 * own "Could not save." rather than the write's sentence, so the cases are
 * written out here instead of through {@link itShowsEveryRefusal}.
 */
function itShowsEveryRefusalOf(
  { submit, fallback }: Parameters<typeof itShowsEveryRefusal>[0],
  offline: string,
) {
  it("shows the route's own sentence from a JSON refusal", async () => {
    await submit(() => Response.json({ error: "That record no longer exists." }, { status: 404 }));
    expect(await screen.findAllByText("That record no longer exists.")).not.toHaveLength(0);
  });
  it.each([500, 502])("shows the step's own message for an HTML %i", async (status) => {
    await submit(() => htmlErrorPage(status));
    expect(await screen.findAllByText(fallback)).not.toHaveLength(0);
  });
  it("shows the step's own message when the request never gets an answer", async () => {
    await submit(() => Promise.reject(new TypeError("Failed to fetch")));
    expect(await screen.findAllByText(offline)).not.toHaveLength(0);
    expect(screen.queryByText("Failed to fetch")).not.toBeInTheDocument();
  });
}

const answerWith = (answer: Answer) => vi.stubGlobal("fetch", vi.fn(async () => answer()));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("credentials step", () => {
  const submit = async (answer: Answer) => {
    answerWith(answer);
    render(<CredentialsStep context={context} helpers={helpers} />);
    fireEvent.change(screen.getByLabelText(/S3 access key ID/i), { target: { value: "AKIAFAKE" } });
    fireEvent.click(screen.getByRole("button", { name: /save credentials/i }));
  };
  itWordsA403Save({ submit });
  itShowsEveryRefusalOf({ submit, fallback: "Could not save access_key_id." }, "Could not save.");
});

describe("destination step", () => {
  const submit = async (answer: Answer) => {
    answerWith(answer);
    render(<DestinationStep context={context} helpers={helpers} />);
    fireEvent.change(screen.getByLabelText(/Bucket/i), { target: { value: "club-backups" } });
    fireEvent.click(screen.getByRole("button", { name: /save destination/i }));
  };
  itWordsA403Save({ submit });
  itShowsEveryRefusalOf({ submit, fallback: "Could not save the configuration." }, "Could not save.");
});

describe("operational step", () => {
  const submit = async (answer: Answer) => {
    answerWith(answer);
    render(<OperationalStep context={context} helpers={helpers} />);
    fireEvent.click(screen.getByLabelText(/Enable nightly database backups/i));
    fireEvent.click(screen.getByRole("button", { name: /^save$/i }));
  };
  itWordsA403Save({ submit });
  itShowsEveryRefusalOf({ submit, fallback: "Could not save the configuration." }, "Could not save.");
});

describe("verification step", () => {
  const submit = async (answer: Answer) => {
    answerWith(answer);
    render(<VerificationStep context={context} helpers={helpers} />);
    fireEvent.click(screen.getByRole("button", { name: /run verification backup/i }));
  };
  itWordsA403Save({ submit });
  itShowsEveryRefusal({ submit, fallback: "Could not start a verification backup." });
});
