// @vitest-environment jsdom

// #5347: a refused webhook secret save or removal words itself the one way
// every admin screen does. A worded 403 keeps its own sentence, a bare 403
// shows the shared reason (never the raw word "Forbidden"), a 4xx shows the
// server's sentence, and a 5xx or an unreadable reply shows the card's own
// message.

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@/lib/__tests__/support/club-time-render";
import { afterEach, describe, vi } from "vitest";
import {
  itShowsEveryRefusal,
  itWordsA403Save,
} from "@/lib/__tests__/support/failed-write-cases";
import type { MailFeedbackSetup } from "@/lib/email/mail-feedback/setup";
import { MailFeedbackCard } from "../mail-feedback-card";

vi.mock("@/components/confirm-its-you", () => ({
  fetchWithRecentAuth: (...args: Parameters<typeof fetch>) => fetch(...args),
}));
vi.mock("next-auth/react", () => ({
  useSession: () => ({ data: { user: { accessRoles: ["ADMIN"] } }, status: "authenticated" }),
}));
vi.mock("@/lib/access-roles", () => ({ isFullAdmin: () => true }));

type Answer = () => Response | Promise<Response>;

const VERSION = "a".repeat(64);
const relay = (overrides: Record<string, unknown> = {}) =>
  ({
    kind: "relay",
    service: "smtp2go",
    serviceLabel: "SMTP2GO",
    webhookPath: "/api/webhooks/mail-feedback/smtp2go",
    credentialKey: "smtp2go_webhook_password",
    secretState: "not_set",
    secretSetAt: null,
    secretVersion: null,
    unusedSecrets: [],
    ...overrides,
  }) as MailFeedbackSetup;

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("saving the webhook password", () => {
  const submit = async (answer: Answer) => {
    vi.stubGlobal("fetch", vi.fn(async () => answer()));
    render(<MailFeedbackCard setup={relay()} />);
    fireEvent.click(screen.getByRole("button", { name: "Generate" }));
    fireEvent.click(screen.getByRole("button", { name: "Save webhook password" }));
  };
  itWordsA403Save({ submit });
  itShowsEveryRefusal({ submit, fallback: "Could not store the webhook password." });
});

describe("removing the stored webhook password", () => {
  const submit = async (answer: Answer) => {
    vi.stubGlobal("fetch", vi.fn(async () => answer()));
    render(
      <MailFeedbackCard
        setup={relay({
          secretState: "set",
          secretSetAt: "2026-06-30T00:00:00.000Z",
          secretVersion: VERSION,
        })}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Remove stored webhook password" }));
  };
  itWordsA403Save({ submit });
  itShowsEveryRefusal({ submit, fallback: "Could not remove the stored secret." });
});
