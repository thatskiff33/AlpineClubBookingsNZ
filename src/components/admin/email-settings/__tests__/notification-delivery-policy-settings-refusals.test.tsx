// @vitest-environment jsdom

/**
 * A refused delivery policy change reads the one way every admin save does
 * (#5347): a worded 403 keeps its own sentence, a bare 403 shows the shared
 * reason, never the raw word "Forbidden"; a 4xx shows the route's sentence; a
 * 5xx or an unreadable reply shows the panel's own message.
 */

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, vi } from "vitest";
import {
  itShowsEveryRefusal,
  itWordsA403Save,
} from "@/lib/__tests__/support/failed-write-cases";

vi.mock("sonner", async () => (await import("@/lib/__tests__/support/toast-to-document")).sonnerToDocument);
vi.mock("@/hooks/use-admin-area-edit-access", () => ({
  ADMIN_VIEW_ONLY_ACTION_REASON: "View-only",
  useAdminAreaEditAccess: () => true,
}));
// A native select, so the test can change the mode without Radix's popper.
vi.mock("@/components/ui/select", () => ({
  Select: ({
    value,
    onValueChange,
    children,
  }: {
    value?: string;
    onValueChange?: (value: string) => void;
    children?: React.ReactNode;
  }) => (
    <select aria-label="Delivery mode" value={value} onChange={(event) => onValueChange?.(event.target.value)}>
      {children}
    </select>
  ),
  SelectTrigger: () => null,
  SelectValue: () => null,
  SelectContent: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
  SelectItem: ({ value, children }: { value: string; children?: React.ReactNode }) => (
    <option value={value}>{children}</option>
  ),
}));

import { NotificationDeliveryPolicySettings } from "@/components/admin/email-settings/notification-delivery-policy-settings";

const POLICIES = [
  {
    templateName: "WELCOME",
    label: "Welcome",
    mode: "always" as const,
    defaultMode: "always" as const,
    deliveryEditable: true,
  },
];

async function save(answer: () => Response | Promise<Response>) {
  vi.stubGlobal("fetch", vi.fn(async () => answer()));
  render(<NotificationDeliveryPolicySettings initialPolicies={POLICIES} />);
  fireEvent.change(screen.getByLabelText("Delivery mode"), { target: { value: "disabled" } });
}

afterEach(() => {
  cleanup();
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

describe("a refused delivery policy change", () => {
  itShowsEveryRefusal({ submit: save, fallback: "Failed to update delivery policy" });
  itWordsA403Save({ submit: save });
});
