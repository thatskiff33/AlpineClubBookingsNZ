// @vitest-environment jsdom

/**
 * A refused fee-configuration load or save, or Xero list read, reads the one
 * way every admin screen does (#5347). The fee read needs Finance view access: a
 * worded 403 shows the route's own sentence in the notice and a bare 403 the
 * panel's own "no permission to view" sentence, never the raw word "Forbidden".
 * The save needs Finance edit access: a worded 403 keeps its sentence, a bare
 * one shows the shared reason, and a 5xx the panel's own message. The Xero
 * lists are optional pickers, so a refused read shows the amber note and
 * leaves the codes typable.
 */

import { cleanup, fireEvent, render, screen } from "@/lib/__tests__/support/club-time-render";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  bareForbiddenReply,
  itWordsA403Save,
} from "@/lib/__tests__/support/failed-write-cases";

vi.mock("sonner", async () => (await import("@/lib/__tests__/support/toast-to-document")).sonnerToDocument);

import { FinanceFeesSections } from "../finance-fees-sections";

const data = {
  canEdit: true,
  familyBillingMode: "BILL_FAMILY_VIA_BILLING_MEMBER",
  defaultInvoiceAccountCode: "203",
  membershipTypes: [{
    id: "type-1", key: "FULL", name: "Full", isActive: true,
    annualFees: [{ id: "fee-1", ageTier: null, amountCents: 10000, effectiveFrom: "2026-01-01", effectiveTo: null, billingBasis: "PER_MEMBER", prorationRule: "NONE" }],
    joiningFees: [],
  }],
  familyGroups: [],
  subscriptionCategories: [],
};

const VIEW_FORBIDDEN =
  "You don't have permission to view this section. Joining fees and annual membership fees are managed by finance admins; ask a finance admin if you need to see fee schedules.";
const WORDED = "Confirm it's you before continuing.";

type Answer = () => Response | Promise<Response>;

function stub({ load, save, xero }: { load?: Answer; save?: Answer; xero?: Answer }) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("chart-of-accounts")) return (xero ?? (() => Response.json({ accounts: [] })))();
      if (url.includes("/admin/xero/items")) return Response.json({ items: [] });
      if (init?.method === "POST") return (save ?? (() => Response.json(data)))();
      return (load ?? (() => Response.json(data)))();
    }),
  );
}

async function updateTheFee(answer: Answer) {
  stub({ save: answer });
  render(<FinanceFeesSections />);
  fireEvent.click(await screen.findByRole("button", { name: "Edit membership fees" }));
  fireEvent.click(screen.getByRole("button", { name: "Edit Full Flat (all ages) fee" }));
  fireEvent.click(screen.getByRole("button", { name: "Update annual fee" }));
}

beforeAll(() => {
  Element.prototype.scrollIntoView = vi.fn();
});

afterEach(() => {
  cleanup();
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

describe("fee configuration: a refused load", () => {
  it("shows the panel's own sentence for a bare 403, never the raw word", async () => {
    stub({ load: bareForbiddenReply });
    render(<FinanceFeesSections />);

    expect(await screen.findByText(VIEW_FORBIDDEN)).toBeInTheDocument();
    expect(screen.queryByText("Forbidden")).not.toBeInTheDocument();
  });

  it("keeps a worded 403's own sentence in the notice", async () => {
    stub({ load: () => Response.json({ error: WORDED }, { status: 403 }) });
    render(<FinanceFeesSections />);

    expect(await screen.findByText(WORDED)).toBeInTheDocument();
    expect(screen.queryByText(VIEW_FORBIDDEN)).not.toBeInTheDocument();
  });

  it("shows the panel's own message for a 5xx that carries a sentence", async () => {
    stub({ load: () => Response.json({ error: "connect ECONNREFUSED 10.0.0.4" }, { status: 500 }) });
    render(<FinanceFeesSections />);

    expect(await screen.findByText("Failed to load fee configuration")).toBeInTheDocument();
    expect(screen.queryByText(/ECONNREFUSED/)).not.toBeInTheDocument();
  });
});

describe("fee configuration: a refused save", () => {
  itWordsA403Save({ submit: updateTheFee });

  it("shows the panel's own message for a 5xx that carries a sentence", async () => {
    await updateTheFee(() => Response.json({ error: "connect ECONNREFUSED 10.0.0.4" }, { status: 500 }));

    expect(await screen.findAllByText("Failed to save fee configuration")).not.toHaveLength(0);
    expect(screen.queryByText(/ECONNREFUSED/)).not.toBeInTheDocument();
  });
});

describe("fee configuration: a refused Xero list read", () => {
  it.each([
    ["a bare 403", bareForbiddenReply],
    ["a worded 403", () => Response.json({ error: WORDED }, { status: 403 })],
  ])("keeps the fee editor and its manual codes for %s", async (_name, answer) => {
    stub({ xero: answer });
    render(<FinanceFeesSections />);
    fireEvent.click(await screen.findByRole("button", { name: "Edit membership fees" }));

    expect(await screen.findAllByText(/Could not load the Xero chart of accounts/)).not.toHaveLength(0);
    expect(screen.queryByText("Forbidden")).not.toBeInTheDocument();
  });
});
