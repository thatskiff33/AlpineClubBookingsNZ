import type { Prisma } from "@prisma/client";
import { describe, expect, it } from "vitest";
import { newestLiveCanonicalRefundNoteId } from "@/lib/xero-refund-note-adoption";
import { mayRecordAsCanonicalRefundNote } from "@/lib/xero-refund-note-status";

// ALP-923 (INV-SSOT): the next-pointer choice and the adoption gate must apply
// one eligibility rule. Each case seeds one payment's refund-note links and
// checks the chosen note is one `mayRecordAsCanonicalRefundNote` accepts.

type Link = {
  id: string;
  xeroObjectId: string;
  active: boolean;
  createdAt: Date;
  metadata: Record<string, unknown> | null;
  role?: string;
};

const PAYMENT_ID = "payment-1";

// In-memory `xeroObjectLink.findMany` honouring the filters the two readers use.
function fakeDb(links: Link[]) {
  const rows = links.map((link) => ({
    localModel: "Payment",
    localId: PAYMENT_ID,
    xeroObjectType: "CREDIT_NOTE",
    xeroObjectNumber: null,
    role: "REFUND_CREDIT_NOTE",
    ...link,
  }));
  const findMany = async ({ where }: { where: Record<string, unknown> }) =>
    rows.filter((row) => {
      for (const [key, value] of Object.entries(where)) {
        const actual = (row as Record<string, unknown>)[key];
        if (value && typeof value === "object" && "not" in value) {
          if (actual === (value as { not: unknown }).not) return false;
        } else if (actual !== value) {
          return false;
        }
      }
      return true;
    });
  return { xeroObjectLink: { findMany } } as unknown as Prisma.TransactionClient;
}

const at = (minute: number) => new Date(Date.UTC(2026, 6, 1, 0, minute));

async function expectChoiceAgreesWithAdoption(links: Link[], expected: string | null) {
  const db = fakeDb(links);
  const chosen = await newestLiveCanonicalRefundNoteId(PAYMENT_ID, db);
  expect(chosen).toBe(expected);
  if (chosen !== null) expect(await mayRecordAsCanonicalRefundNote(PAYMENT_ID, chosen, db)).toBe(true);
}

describe("newestLiveCanonicalRefundNoteId (ALP-923)", () => {
  it("chooses the newest active note that is neither voided nor per-refund", async () => {
    await expectChoiceAgreesWithAdoption(
      [
        { id: "a", xeroObjectId: "N1", active: true, createdAt: at(1), metadata: { status: "AUTHORISED" } },
        { id: "b", xeroObjectId: "N2", active: true, createdAt: at(2), metadata: { status: "VOIDED" } },
        { id: "c", xeroObjectId: "N3", active: true, createdAt: at(3), metadata: { perDelta: true } },
      ],
      "N1",
    );
  });

  it("passes over a note whose clean active link is contradicted by another link of the same note", async () => {
    // N2's newest link looks live, but an older inactive link records Xero voided it
    // and a third marks it per-refund. The adoption gate judges the note across all
    // its links, so the choice must too; a per-link check would pick N2 here.
    // These rows are a guard, not a real state: XeroObjectLink's unique key allows one
    // refund-note link per note for a payment, so this fake holds rows the database forbids.
    await expectChoiceAgreesWithAdoption(
      [
        { id: "a", xeroObjectId: "N1", active: true, createdAt: at(1), metadata: { status: "AUTHORISED" } },
        { id: "b", xeroObjectId: "N2", active: false, createdAt: at(2), metadata: { status: "VOIDED" } },
        { id: "c", xeroObjectId: "N2", active: true, createdAt: at(3), metadata: { status: "AUTHORISED" } },
        { id: "d", xeroObjectId: "N3", active: false, createdAt: at(4), metadata: { perDelta: true } },
        { id: "e", xeroObjectId: "N3", active: true, createdAt: at(5), metadata: null },
      ],
      "N1",
    );
  });

  it("answers null when every active note is ineligible", async () => {
    await expectChoiceAgreesWithAdoption(
      [{ id: "a", xeroObjectId: "N1", active: true, createdAt: at(1), metadata: { status: "DELETED" } }],
      null,
    );
  });
});
