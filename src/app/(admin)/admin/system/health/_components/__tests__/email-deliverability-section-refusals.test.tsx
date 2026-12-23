// @vitest-environment jsdom

// #5347: a refused clear, archive, retry or reissue on the email deliverability
// section words itself the one way every admin screen does. A worded 403 keeps
// its own sentence, a bare 403 shows the shared reason (never the raw word
// "Forbidden"), a 4xx shows the server's sentence, and a 5xx or an unreadable
// reply shows the action's own message. The section hands the sentence to its
// page's `onError`; here that is shown as the page's banner would.

import "@testing-library/jest-dom/vitest";
import { useState } from "react";
import { cleanup, fireEvent, render, screen, within } from "@/lib/__tests__/support/club-time-render";
import { afterEach, beforeEach, describe, vi } from "vitest";
import {
  itShowsEveryRefusal,
  itWordsA403Save,
} from "@/lib/__tests__/support/failed-write-cases";
import { EmailDeliverabilitySection } from "../email-deliverability-section";
import type { HealthData } from "../types";

const dialog = vi.hoisted(() => ({ confirm: vi.fn(), prompt: vi.fn() }));

vi.mock("@/components/confirm-dialog", () => ({
  useConfirm: () => ({ ...dialog, confirmDialog: null }),
}));
vi.mock("@/hooks/use-admin-area-edit-access", () => ({
  ADMIN_VIEW_ONLY_ACTION_REASON: "Your admin role can view this area but cannot make changes.",
  useAdminAreaEditAccess: () => true,
}));

type Answer = () => Response | Promise<Response>;
type Failure = HealthData["emailFailures"]["failures"][number];

const failure: Failure = {
  id: "email-1",
  to: "retry@example.com",
  subject: "Booking confirmation",
  templateName: "booking-confirmation",
  attempts: 3,
  lastAttemptAt: "2026-08-01T01:00:00.000Z",
  errorMessage: null,
  createdAt: "2026-08-01T00:00:00.000Z",
  bookingId: null,
  bookingExists: false,
  bookingRecipientMemberId: null,
  recovery: "retry",
  freshCopyHref: null,
  deliveryUnconfirmed: false,
  reviewedAt: null,
  reviewedById: null,
  reviewNote: null,
};

function Page() {
  const [message, setMessage] = useState("");
  return (
    <>
      <p role="alert">{message}</p>
      <EmailDeliverabilitySection
        emailDeliverability={{
          summary: { activeCount: 1, bounceCount: 1, complaintCount: 0, eventsLast24h: 0 },
          suppressions: [
            {
              id: "suppression-1",
              email: "bounced@example.com",
              reason: "BOUNCE",
              eventCount: 1,
              suppressedAt: "2026-08-01T00:00:00.000Z",
              lastEventAt: "2026-08-01T00:00:00.000Z",
              lastEventType: "Bounce",
              lastBounceType: null,
              lastBounceSubType: null,
              lastComplaintFeedbackType: null,
              lastProviderMessageId: null,
            },
          ],
        }}
        emailFailures={{
          summary: {
            activeCount: 1,
            reviewedCount: 0,
            scannedCount: 1,
            totalExhaustedCount: 1,
            scanLimit: 200,
            scanCapped: false,
            maxAttempts: 3,
          },
          failures: [failure],
          recentlyReviewed: [],
        }}
        adminAlertDelivery={{ summary: { recentCount: 0, lookbackDays: 7 }, escalations: [] }}
        tokenEmailRecovery={{
          summary: { activeCount: 1, reissuedCount: 0, scannedCount: 1 },
          failures: [
            {
              id: "token-1",
              to: "token@example.com",
              subject: "Set up your account",
              templateName: "member-setup-invite",
              status: "FAILED",
              lastAttemptAt: "2026-08-01T01:00:00.000Z",
              errorMessage: null,
              createdAt: "2026-08-01T00:00:00.000Z",
              reissuedAt: null,
              reissuedById: null,
            },
          ],
          recentlyReissued: [],
        }}
        onRefresh={vi.fn()}
        onError={setMessage}
      />
    </>
  );
}

beforeEach(() => {
  dialog.confirm.mockReset();
  dialog.confirm.mockResolvedValue(true);
  dialog.prompt.mockReset();
  dialog.prompt.mockResolvedValue("Reviewed");
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const pressing = (name: string, fallback: string) => {
  const submit = async (answer: Answer) => {
    vi.stubGlobal("fetch", vi.fn(async () => answer()));
    render(<Page />);
    fireEvent.click(
      name === "Try again" || name === "Archive"
        ? within(screen.getByRole("group", { name: "Email failure for retry@example.com" })).getByRole("button", { name })
        : screen.getByRole("button", { name }),
    );
  };
  itWordsA403Save({ submit });
  itShowsEveryRefusal({ submit, fallback });
};

describe("clearing a suppression", () => pressing("Clear", "Failed to clear suppression"));
describe("archiving an exhausted failure", () => pressing("Archive", "Failed to archive exhausted email failure"));
describe("handing an email back to the retry job", () =>
  pressing("Try again", "Failed to hand the email back to the retry job"));
describe("reissuing a token email", () => pressing("Reissue", "Failed to reissue token email"));
